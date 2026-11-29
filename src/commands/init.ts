import type { Command } from "commander";
import { readConfig } from "../core/config.js";
import { claudeTrustReminder, isClaudeSettingsPath } from "../init/claude-settings.js";
import { summarize } from "../init/maintenance.js";
import { parseMcpLauncher } from "../init/mcp-config.js";
import {
  formatInitDryRunPreview,
  planInitDryRunPreview,
  renderSetupDriftPlan,
} from "../init/preview.js";
import { discoverSkillCatalog, formatSkillCatalogSummary } from "../skills/index.js";
import { checkBadge, createStyler, renderCatenextBanner } from "../ui/index.js";
import { formatNextFixTips, verifySetup } from "../verify/index.js";
import { decideApply, editActions } from "./apply-gate.js";
import {
  confirm,
  defaultMcpCommand,
  friendly,
  PLATFORM_OPT,
  type PlatformOptions,
} from "./shared.js";

/** Register the `init` command. */
export function registerInitCommand(program: Command) {
  program
    .command("init")
    .description("Siapkan orkestrasi lokal dan pasang entri MCP untuk platform pilihan")
    .option(...PLATFORM_OPT)
    .option("--project <id>", "UUID proyek yang sudah ada (opsional; default: buat ID lokal baru)")
    .option("--project-name <name>", "Nama proyek untuk konteks/ringkasan lokal (opsional)")
    .option("--repo <name>", "repo_name untuk repo ini (default: nama folder)")
    .option(
      "--mcp-command <program>",
      'Satu program untuk menjalankan CLI ini, mis. "catenext"; dipakai apa adanya (spasi di path aman, tanpa shell)',
    )
    .option(
      "--mcp-arg <arg>",
      "Argumen untuk --mcp-command; ulangi per argumen (mis. path skrip dengan spasi)",
      (value: string, prev: string[] = []) => [...prev, value],
    )
    .option("--no-agents-md", "Jangan tulis blok Catenext di AGENTS.md")
    .option(
      "--user-skills",
      "Sertakan penemuan read-only skill global pengguna untuk platform pilihan",
    )
    .option("--dry-run", "Tampilkan diff tanpa menulis ke disk")
    .option("-y, --yes", "Lewati interview TTY dan konfirmasi; pakai rekomendasi / flag")
    .option("--json", "Keluaran JSON (rencana dan hasil); tanpa teks lain")
    .addHelpText(
      "after",
      "\nUntuk layout monorepo atau state bersama lintas repo, atur layout dan state_file di .catenext/config.yaml. Path state_file relatif terhadap root repo. State default: .catenext/catenext.sqlite.",
    )
    .action(
      (
        opts: {
          project?: string;
          projectName?: string;
          repo?: string;
          mcpCommand?: string;
          mcpArg?: string[];
          agentsMd?: boolean;
          userSkills?: boolean;
          dryRun?: boolean;
          yes?: boolean;
          json?: boolean;
        } & PlatformOptions,
      ) =>
        friendly(async () => {
          const root = process.cwd();
          const log = (line = "") => {
            if (!opts.json) console.log(line);
          };
          const styler = createStyler();
          const version = program.version() || process.env.CATENEXT_BUILD_VERSION;
          log(
            renderCatenextBanner({
              version,
              subtitle: "Local AI Agent Orchestration",
              styler,
            }),
          );
          log("");

          const { runInitInterview } = await import("../init/interview.js");
          const answers = await runInitInterview(root, {
            yes: Boolean(opts.yes || opts.dryRun || opts.json),
            platforms: opts.platform,
            styler,
          });
          const custom = parseMcpLauncher(opts.mcpCommand, opts.mcpArg);
          const mcpCommand = custom ?? defaultMcpCommand();
          const platforms = opts.platform?.length ? opts.platform : answers.platforms;
          const { applyInit, planInit } = await import("../init/index.js");
          const { computeSetupDrift } = await import("../init/drift.js");
          const changes = await planInit({
            root,
            projectId: opts.project,
            projectName: opts.projectName,
            repoName: opts.repo,
            platforms,
            mcpCommand,
            replaceMcpCommand: Boolean(custom),
            agentsMd: opts.agentsMd,
          });

          const report = {
            ok: true,
            applied: false,
            dry_run: Boolean(opts.dryRun),
            files: editActions(changes),
            next_steps: [] as string[],
          };
          if (changes.length === 0) {
            log(
              `${checkBadge(true, styler)} Tidak ada perubahan: Catenext sudah terpasang di repo ini.`,
            );
          } else if (opts.dryRun) {
            log(styler.bold("Dry-Run Diff"));
            for (const l of renderSetupDriftPlan(computeSetupDrift(changes), styler)) log(l);
            const preview = await planInitDryRunPreview({
              root,
              changes,
              platforms,
              personaSeed: answers.personaSeed,
              stack: answers.stack,
              includeUserGlobalSkills: Boolean(opts.userSkills),
            });
            for (const line of formatInitDryRunPreview(preview, styler)) log(line);
            if (changes.some((c) => isClaudeSettingsPath(c.path)))
              log(`\n${styler.yellow("!")} ${claudeTrustReminder(root)}`);
            log("");
            log(
              styler.dim(`(dry-run) ${changes.length} file akan berubah. Tidak ada yang ditulis.`),
            );
            if (opts.json) console.log(JSON.stringify(report, null, 2));
            return;
          } else {
            log(styler.bold("Perubahan yang direncanakan"));
            for (const l of renderSetupDriftPlan(computeSetupDrift(changes), styler)) log(l);
            const decision = await decideApply({
              yes: opts.yes,
              ask: () => confirm(`Terapkan ${changes.length} perubahan di ${root}? [y/N] `),
            });
            if (decision !== "apply") {
              process.exitCode = 1;
              report.ok = false;
              log(
                decision === "needs-yes"
                  ? "Tidak ada yang ditulis: tanpa terminal interaktif, pakai --yes untuk menerapkan (atau --dry-run)."
                  : "Dibatalkan. Tidak ada yang ditulis.",
              );
              if (opts.json) console.log(JSON.stringify(report, null, 2));
              return;
            }
            await applyInit(root, changes);
            report.applied = true;
            log("");
            log(styler.bold("Configuration & Files"));
            for (const c of changes) {
              const tag =
                c.before === null ? styler.green("+ dibuat ") : styler.yellow("~ diubah ");
              log(`  ${tag} ${c.path}`);
            }
            if (changes.some((c) => isClaudeSettingsPath(c.path)))
              log(`  ${styler.yellow("!")} ${claudeTrustReminder(root)}`);
          }
          if (opts.dryRun) return;

          const { LocalService } = await import("../service/index.js");
          const config = await readConfig(root);
          const service = new LocalService(root, config);
          await service.ensureSeed({
            platforms,
            locale: answers.locale,
            personaSeed: answers.personaSeed,
            stack: answers.stack.length ? answers.stack : (config.stack ?? []),
          });
          const { planSubagents } = await import("../agents/subagents.js");
          const personas = (await service.callTool("list_personas", {})).personas;
          const sub = await planSubagents(root, personas, platforms, {
            stack: config.stack ?? [],
            repoName: config.repo_name,
            layout: config.layout,
          });
          const agentEdits = sub.edits;
          if (agentEdits.length) {
            const { applyFileEdits } = await import("../init/maintenance.js");
            await applyFileEdits(root, agentEdits);
            log("");
            log(styler.bold("Agent Stubs"));
            for (const line of summarize(agentEdits)) {
              log(`  ${checkBadge(true, styler)} ${line}`);
            }
          }

          const skillCatalog = await discoverSkillCatalog(root, {
            platforms,
            includeUserGlobal: Boolean(opts.userSkills),
          });
          const skillLines = formatSkillCatalogSummary(skillCatalog);
          if (skillLines.length > 0) {
            log("");
            log(styler.bold("Skills"));
            for (const line of skillLines) log(`  ${line}`);
          }

          log("");
          log(styler.bold("Verification"));
          const checks = await verifySetup(root, config, platforms);
          for (const check of checks) {
            const badge = checkBadge(check.ok, styler);
            const hint = check.hint && !check.ok ? `\n    ${styler.dim("→")} ${check.hint}` : "";
            log(`  ${badge} ${check.label}${hint}`);
          }
          const nextFixes = formatNextFixTips(checks);
          if (nextFixes) {
            log("");
            log(nextFixes);
          }

          report.next_steps.push(
            'Restart your MCP client (mulai ulang sesi claude) so the "catenext" server is loaded with the new args.',
          );
          if (opts.json) {
            console.log(JSON.stringify(report, null, 2));
            return;
          }
          log("");
          log(styler.bold("Next Steps"));
          log(`  1. Restart your MCP client so the ${styler.cyan('"catenext"')} server is loaded.`);
          log(`  2. Run ${styler.cyan("catenext doctor")} to verify environment & MCP health.`);
          log(
            `  3. Run ${styler.cyan("catenext brief")} to inspect project context & start orchestrating.`,
          );
          log(styler.dim("  (MCP server logs: stderr `catenext mcp`)"));
        }),
    );
}
