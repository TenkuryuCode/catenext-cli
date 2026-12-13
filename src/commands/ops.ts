import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type PlatformId, PlatformIdSchema, SUPPORTED_PLATFORMS } from "@catenext/shared";
import { type Command, InvalidArgumentError } from "commander";
import { planSubagents } from "../agents/subagents.js";
import { formatBenchmarkReport, runBenchmark } from "../benchmark/index.js";
import { cliService, requireRoot } from "../cli/handlers/planning-context.js";
import {
  ConfigError,
  configuredPlatforms,
  findProjectRoot,
  readConfig,
  stateFilePath,
} from "../core/config.js";
import { backupDatabase, restoreDatabase } from "../db/backup.js";
import { formatDoctorReport, runDoctor } from "../doctor/index.js";
import { extractAgentsBlock } from "../init/agents-md.js";
import { readGeneratedVersion } from "../init/drift.js";
import { BACKUP_ID_RE, BACKUPS_DIR, hasBackup } from "../init/file-backups.js";
import { applyFileEdits, planRemove, planSync, summarize } from "../init/maintenance.js";
import {
  formatSetupFileLine,
  NON_TTY_APPLY_HELP,
  nonTtyApplyWarning,
  setupFileSummary,
} from "../init/preview.js";
import { restoreRepoBackup } from "../init/repo-files.js";
import { MCP_ROLES, McpRoleSchema } from "../mcp/catalog.js";
import { discoverAntigravityGlobalAgents } from "../platforms/antigravity/index.js";
import { discoverClaudeGlobalConfig } from "../platforms/claude-code/index.js";
import { discoverOpenCodeGlobalConfig } from "../platforms/opencode/index.js";
import { discoverSkillCatalog, formatSkillCatalogSummary } from "../skills/index.js";
import { FIX_TIPS_HEADING_ID } from "../verify/format.js";
import { formatChecks, verifySetup } from "../verify/index.js";
import { decideApply } from "./apply-gate.js";
import {
  confirm,
  defaultMcpCommand,
  friendly,
  PLATFORM_OPT,
  type PlatformOptions,
  parseIntRange,
} from "./shared.js";

const backupNotice = (id: string) =>
  `Backup file lama: ${BACKUPS_DIR}/${id} (pulihkan: \`catenext restore ${id}\`).`;

export const SYNC_RESTART_HINT =
  "mulai ulang sesi claude (klien MCP) agar MCP memakai args baru, lalu jalankan `catenext doctor`.";

/** Register `verify`, `sync`, `remove`, `doctor`, `backup`, `restore`, `mcp`, and `config` commands. */
export function registerOpsCommands(program: Command, version: string) {
  program
    .command("verify")
    .description("Verify config, state, approval gate, local skills, and MCP entries")
    .option(...PLATFORM_OPT)
    .action((opts: PlatformOptions) =>
      friendly(async () => {
        const root = await requireRoot();
        const checks = await verifySetup(root, await readConfig(root), opts.platform);
        console.log(formatChecks(checks));
        if (checks.some((check) => !check.ok)) process.exitCode = 1;
      }),
    );

  program
    .command("sync")
    .description("Sync MCP entries, .gitignore, agent instructions, and check local skills")
    .option(...PLATFORM_OPT)
    .option("--user-skills", "Include read-only discovery of user-global skills")
    .option("--dry-run", "Preview changes without writing")
    .option("--fix", "Fix duplicate/stale MCP entries or broken files")
    .option("--force", "Force-update MCP entries, CATENEXT.md, platform pointers, and agent stubs")
    .option("-y, --yes", "Apply without confirmation (required in non-TTY)")
    .option("--json", "Output JSON report only")
    .option("--verbose", "Show details for each skill name collision")
    .addHelpText("after", NON_TTY_APPLY_HELP)
    .action(
      (
        opts: {
          dryRun?: boolean;
          fix?: boolean;
          force?: boolean;
          yes?: boolean;
          json?: boolean;
          userSkills?: boolean;
          verbose?: boolean;
        } & PlatformOptions,
      ) =>
        friendly(async () => {
          const root = await requireRoot();
          const config = await readConfig(root);
          const platforms = opts.platform?.length ? opts.platform : configuredPlatforms(config);
          const out = (line: string) => {
            if (!opts.json) console.log(line);
          };
          const plan = await planSync({
            root,
            version,
            platforms: opts.platform,
            fix: Boolean(opts.fix),
            force: Boolean(opts.force),
            defaultCommand: defaultMcpCommand,
          });
          // A preview must leave the database as it is, including its schema version.
          const service = await cliService(root, { readOnly: Boolean(opts.dryRun) });
          const { personas } = await service.callTool("list_personas", {});
          const discoveredAntigravityGlobal = platforms.includes("antigravity")
            ? await discoverAntigravityGlobalAgents()
            : undefined;
          const discoveredClaudeGlobal = platforms.includes("claude-code")
            ? await discoverClaudeGlobalConfig()
            : undefined;
          const discoveredOpenCodeGlobal = platforms.includes("opencode")
            ? await discoverOpenCodeGlobalConfig()
            : undefined;
          const sub = await planSubagents(
            root,
            personas,
            platforms,
            {
              stack: config.stack ?? [],
              repoName: config.repo_name,
              layout: config.layout,
              projectContext: config.project_context,
            },
            {
              force: Boolean(opts.force),
              ...(discoveredAntigravityGlobal?.agents.length
                ? { antigravityGlobalAgents: discoveredAntigravityGlobal }
                : {}),
              ...(discoveredClaudeGlobal?.hasGlobalConfig
                ? { claudeGlobalAgents: discoveredClaudeGlobal }
                : {}),
              ...(discoveredOpenCodeGlobal?.hasGlobalConfig
                ? { opencodeGlobalAgents: discoveredOpenCodeGlobal }
                : {}),
            },
          );
          const { planEntryPointers } = await import("../agents/entry-pointers.js");
          const pointers = await planEntryPointers(root, platforms, {
            force: Boolean(opts.force),
            planned: new Set(plan.edits.map((edit) => edit.path)),
            onWarning: (message) => plan.findings.push({ level: "warn", message }),
          });
          const allEdits = [...plan.edits, ...sub.edits, ...pointers];
          const fixable = plan.findings.some((f) => f.level === "fixable");
          // Non-TTY without --yes never writes: say so first (stderr keeps --json stdout pure).
          const needsYes = !opts.dryRun && !opts.yes && allEdits.length > 0 && !process.stdin.isTTY;
          if (needsYes) console.error(nonTtyApplyWarning(allEdits.length));
          for (const f of plan.findings) out(`${f.level === "ok" ? "•" : "!"} ${f.message}`);

          const skillCatalog = await discoverSkillCatalog(root, {
            platforms,
            includeUserGlobal: Boolean(opts.userSkills),
          });
          for (const line of formatSkillCatalogSummary(skillCatalog, {
            verbose: Boolean(opts.verbose),
          }))
            out(line);

          const files = setupFileSummary(allEdits);
          const promptBefore = allEdits.find((edit) => edit.path === "AGENTS.md")?.before;
          const promptBlock = promptBefore ? extractAgentsBlock(promptBefore) : undefined;
          const promptMigration = Boolean(
            promptBlock && readGeneratedVersion(promptBlock) !== version,
          );
          if (promptMigration)
            out(
              "Blok AGENTS.md yang dihasilkan akan diperbarui. Teks di luar blok terkelola dipertahankan.",
            );
          for (const file of files) out(formatSetupFileLine(file));
          for (const path of sub.skipped)
            out(`! ${path} sudah ada dan bukan milik Catenext; dilewati.`);
          if (fixable && !opts.fix && !opts.force) {
            // Blocked MCP/settings changes are previewed too: what `--fix` would write.
            const fixPlan = await planSync({
              root,
              version,
              platforms: opts.platform,
              fix: true,
              force: false,
              defaultCommand: defaultMcpCommand,
            });
            const planned = new Set(plan.edits.map((e) => e.path));
            const blocked = fixPlan.edits.filter((e) => !planned.has(e.path));
            if (blocked.length) {
              out("Akan berubah hanya dengan `catenext sync --fix`:");
              for (const file of setupFileSummary(blocked)) out(`${file.action} ${file.path}`);
            }
          }

          const report = {
            ok: true,
            applied: false,
            dry_run: Boolean(opts.dryRun),
            files,
            ...(promptMigration ? { prompt_migration: true } : {}),
            findings: plan.findings,
            skipped: sub.skipped,
            next_steps: [] as string[],
          };
          const finish = () => {
            if (opts.json) console.log(JSON.stringify(report, null, 2));
          };

          if (opts.dryRun) {
            out(`(dry-run) ${allEdits.length} file akan berubah. Tidak ada yang ditulis.`);
            if (fixable) report.ok = false;
            finish();
            return;
          }
          if (allEdits.length > 0) {
            const decision = await decideApply({
              yes: opts.yes,
              ask: () => confirm(`Terapkan ${allEdits.length} perubahan di ${root}? [y/N] `),
            });
            if (decision !== "apply") {
              report.ok = false;
              if (decision === "needs-yes") Object.assign(report, { needs_yes: true });
              process.exitCode = 1;
              out(
                decision === "needs-yes"
                  ? "Tidak ada yang ditulis: tanpa terminal interaktif, pakai --yes untuk menerapkan (atau --dry-run)."
                  : "Dibatalkan. Tidak ada yang ditulis.",
              );
              finish();
              return;
            }
          }
          // Whole plan or nothing: a single transaction covers every planned file.
          const { ensureDefaultSkills } = await import("../skills/seed-skills.js");
          const backup = await applyFileEdits(root, allEdits);
          await ensureDefaultSkills(root);
          report.applied = allEdits.length > 0;
          for (const l of summarize(allEdits)) out(l);
          if (backup) {
            Object.assign(report, { backup });
            out(backupNotice(backup));
          }
          if (allEdits.length === 0 && !fixable) out("✓ File lokal sudah selaras.");
          out(
            `✓ Stub ${personas.length} persona + orchestrator untuk: ${platforms.join(", ") || "(tidak ada)"}. Sesi baru → CATENEXT.md lalu AGENTS.md.`,
          );
          const checks = await verifySetup(root, await readConfig(root), opts.platform);
          out(`\n${formatChecks(checks, { heading: FIX_TIPS_HEADING_ID })}`);
          if (allEdits.length > 0) {
            report.next_steps.push(SYNC_RESTART_HINT);
            out(`\nLangkah berikut: ${SYNC_RESTART_HINT}`);
          }
          if (fixable || checks.some((check) => !check.ok)) {
            report.ok = false;
            process.exitCode = 1;
          }
          finish();
        }),
    );

  program
    .command("remove")
    .description("Remove Catenext setup from this repo, or selected platform MCP entries")
    .option(...PLATFORM_OPT)
    .option("--dry-run", "Preview removals without writing")
    .option("-y, --yes", "Skip confirmation")
    .action((opts: { dryRun?: boolean; yes?: boolean } & PlatformOptions) =>
      friendly(async () => {
        const root = (await findProjectRoot()) ?? process.cwd();
        const edits = await planRemove({ root, platforms: opts.platform });
        if (edits.length === 0) {
          console.log("✓ No Catenext setup found in this repo.");
          return;
        }
        for (const l of summarize(edits)) console.log(l);
        console.log("  Repo skills and state file are preserved.");
        if (opts.dryRun) {
          console.log(`(dry-run) ${edits.length} file(s) would change. Nothing written.`);
          return;
        }
        if (!opts.yes && !(await confirm(`Proceed in ${root}? [y/N] `))) {
          console.log("Cancelled. (Use --yes in non-TTY.)");
          process.exitCode = 1;
          return;
        }
        const backup = await applyFileEdits(root, edits);
        if (backup) console.log(backupNotice(backup));
        console.log("✓ Removal applied. Restart your MCP client to reload config.");
      }),
    );

  program
    .command("doctor")
    .description("Diagnose local Catenext setup (read-only)")
    .option("--json", "Output JSON report")
    .option("--fix", "Fix permissions on SQLite state file and print fix commands")
    .option("--deep", "Also ping third-party MCP servers in .mcp.json and check hooks/AGENTS.md")
    .action(async (opts: { json?: boolean; fix?: boolean; deep?: boolean }) => {
      const report = await runDoctor({ ...opts, version });
      console.log(opts.json ? JSON.stringify(report) : formatDoctorReport(report));
      if (!report.ok) process.exitCode = 1;
    });

  program
    .command("benchmark")
    .description("Benchmark MCP tools")
    .option("--iterations <n>", "Iterations (1..100)", parseIntRange("--iterations", 1, 100))
    .option("--root <path>", "Project root")
    .option("--json", "JSON output")
    .option("--pretty", "Pretty JSON")
    .option("--save [path]", "Save report")
    .action(
      (opts: {
        iterations?: number;
        root?: string;
        json?: boolean;
        pretty?: boolean;
        save?: boolean | string;
      }) =>
        friendly(async () => {
          const report = await runBenchmark({ root: opts.root, iterations: opts.iterations });
          if (opts.save) {
            const out =
              typeof opts.save === "string"
                ? resolve(opts.save)
                : join(report.root, ".catenext", "benchmarks", "latest.json");
            await mkdir(dirname(out), { recursive: true });
            await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
            if (!opts.json) console.log(`Saved ${out}`);
          }
          console.log(
            opts.json
              ? JSON.stringify(report, null, opts.pretty ? 2 : undefined)
              : formatBenchmarkReport(report),
          );
        }),
    );

  program
    .command("backup")
    .description("Create consistent SQLite backup of local state (0600)")
    .argument("<out>", "Output backup file path")
    .option("--force", "Overwrite existing non-empty target file")
    .option("--json", "Output JSON")
    .action((out: string, opts: { force?: boolean; json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot(true);
        const config = await readConfig(root);
        const result = await backupDatabase({
          stateFile: stateFilePath(root, config),
          outPath: out,
          force: Boolean(opts.force),
        });
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`✓ Backup written to ${result.out} (${result.bytes} bytes)`);
      }),
    );

  program
    .command("restore")
    .description(
      `Restore files from sync/init backup id (${BACKUPS_DIR}/<id>) or SQLite state from backup file`,
    )
    .argument("<file>", "Backup id from sync/init, or SQLite backup file path")
    .option("--force", "Replace existing SQLite state (saves timestamped safety copy)")
    .option("--json", "Output JSON")
    .action((file: string, opts: { force?: boolean; json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot(true);
        // A backup id wins unless a file of that exact name exists (then it is a SQLite backup).
        if (BACKUP_ID_RE.test(file) && ((await hasBackup(root, file)) || !existsSync(file))) {
          const result = await restoreRepoBackup(root, file);
          if (opts.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          for (const path of result.restored) console.log(`~ restored ${path}`);
          console.log(
            `✓ Backup ${result.id}: ${result.restored.length} restored, ${result.unchanged.length} unchanged.`,
          );
          if (result.kept_created.length)
            console.log(
              `  Files created by that change were kept: ${result.kept_created.join(", ")}`,
            );
          if (result.backup) console.log(`  ${backupNotice(result.backup)}`);
          return;
        }
        const config = await readConfig(root);
        const result = await restoreDatabase({
          stateFile: stateFilePath(root, config),
          fromPath: file,
          force: Boolean(opts.force),
        });
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`✓ State restored to ${result.stateFile} (schema v${result.schemaVersion})`);
        if (result.safetyBackup) {
          console.log(`  Safety backup saved: ${result.safetyBackup}`);
        }
      }),
    );

  program
    .command("mcp")
    .description("Run local MCP server (stdio)")
    .option(
      "--allow-crud",
      "Allow MCP clients to edit/cancel tasks and edit epics (not for workers)",
    )
    .option("--root <path>", "Project root (default: auto-detect .catenext/config.yaml)")
    .option("--role <role>", `Filter MCP tools by role (${MCP_ROLES.join(" | ")})`, (v: string) => {
      const parsed = McpRoleSchema.safeParse(v.trim());
      if (!parsed.success) {
        throw new InvalidArgumentError(
          `Invalid role: ${JSON.stringify(v)}. Choose: ${MCP_ROLES.join(", ")}.`,
        );
      }
      return parsed.data;
    })
    .option(
      "--platform <id>",
      `Host IDE/CLI platform (${SUPPORTED_PLATFORMS.join(" | ")})`,
      (v: string) => {
        const parsed = PlatformIdSchema.safeParse(v.trim());
        if (!parsed.success) {
          throw new InvalidArgumentError(
            `Invalid platform: ${JSON.stringify(v)}. Choose: ${SUPPORTED_PLATFORMS.join(", ")}.`,
          );
        }
        return parsed.data;
      },
    )
    .action(
      async (opts: {
        root?: string;
        role?: "orchestrator" | "worker" | "reviewer";
        platform?: PlatformId;
        allowCrud?: boolean;
      }) => {
        const { runMcpServer } = await import("../mcp/run.js");
        return runMcpServer({
          root: opts.root,
          role: opts.role,
          platform: opts.platform,
          allowCrud: opts.allowCrud,
          version,
        });
      },
    );

  program
    .command("gc")
    .description(
      "Clean old `catenext run` logs, compact archived DONE task history, purge orphan embeddings, and VACUUM",
    )
    .option("--dry-run", "Preview changes without modifying DB")
    .option(
      "--compact-history",
      "Clear instruction/handoff/review blobs and non-milestone events on archived DONE tasks",
    )
    .option("--json", "Output JSON")
    .option("--pretty", "Pretty-print JSON")
    .action(
      (opts: { dryRun?: boolean; compactHistory?: boolean; json?: boolean; pretty?: boolean }) =>
        friendly(async () => {
          const res = await (await cliService(undefined, { readOnly: Boolean(opts.dryRun) })).gc({
            dry_run: Boolean(opts.dryRun),
            compact_history: Boolean(opts.compactHistory),
          });
          if (opts.json) {
            console.log(opts.pretty ? JSON.stringify(res, null, 2) : JSON.stringify(res));
            return;
          }
          if (res.dry_run) {
            console.log(
              `[dry-run] GC preview — would compact history (compact_history=${res.compact_history}); nothing was changed`,
            );
            console.log(
              `  would compact_tasks=${res.compacted_task_count}, delete_events=${res.deleted_task_events_count}, purge_embeddings=${res.purged_embedding_chunks_count}`,
            );
            console.log(
              `  would delete_task_runs=${res.deleted_task_runs_count} (${res.deleted_run_log_bytes} bytes of logs)`,
            );
            if (res.before_bytes !== null) {
              console.log(
                `  size: ${res.before_bytes} bytes; estimated reclaim ~${res.estimated_reclaimed_bytes ?? 0} bytes`,
              );
            }
            console.log("  run without --dry-run to apply");
            return;
          }
          console.log(
            `✓ GC complete (compact_history=${res.compact_history}, vacuumed=${res.vacuumed})`,
          );
          console.log(
            `  compacted_tasks=${res.compacted_task_count}, deleted_events=${res.deleted_task_events_count}, purged_embeddings=${res.purged_embedding_chunks_count}`,
          );
          console.log(
            `  deleted_task_runs=${res.deleted_task_runs_count} (${res.deleted_run_log_bytes} bytes of logs), failed=${res.failed_run_cleanup_count}`,
          );
          if (res.before_bytes !== null && res.after_bytes !== null) {
            console.log(
              `  size: ${res.before_bytes} -> ${res.after_bytes} bytes (reclaimed ${res.reclaimed_bytes ?? 0} bytes)`,
            );
          }
        }),
    );

  program
    .command("config")
    .description("Validate .catenext/config.yaml in current directory")
    .action(async () => {
      try {
        const cfg = await readConfig();
        console.log(`✓ Config valid: repo "${cfg.repo_name}" (project ${cfg.project_id})`);
      } catch (err) {
        if (err instanceof ConfigError) {
          console.error(`✗ ${err.message}`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
    });
}
