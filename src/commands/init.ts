import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { INIT_ANSWERS_PATH } from "@catenext/shared";
import { type Command, Option } from "commander";
import { stringify } from "yaml";
import {
  CONFIG_PATH,
  ConfigError,
  configuredPlatforms,
  isMissingFile,
  parseConfig,
  readConfig,
  stateFilePath,
} from "../core/config.js";
import { RECONFIGURE_SLICES, type ReconfigureSlice, readInitAnswers } from "../init/answers.js";
import { claudeTrustReminder, isClaudeSettingsPath } from "../init/claude-settings.js";
import { summarize } from "../init/maintenance.js";
import { parseMcpLauncher } from "../init/mcp-config.js";
import {
  formatInitDryRunPreview,
  planInitDryRunPreview,
  setupFileSummary,
} from "../init/preview.js";
import { discoverSkillCatalog, formatSkillCatalogSummary } from "../skills/index.js";
import { checkBadge, createStyler, renderCatenextBanner } from "../ui/index.js";
import { formatNextFixTips, verifySetup } from "../verify/index.js";
import { decideApply } from "./apply-gate.js";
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
    .option("--answers <file>", "Use versioned YAML answers without an interview")
    .addOption(
      new Option("--reconfigure <slice>", "Update only one setup slice").choices(
        RECONFIGURE_SLICES,
      ),
    )
    .option("--dry-run", "Tampilkan daftar file dan estimasi token tanpa menulis ke disk")
    .option("-y, --yes", "Lewati interview TTY dan konfirmasi; pakai rekomendasi / flag")
    .option("--json", "Keluaran JSON (rencana dan hasil); tanpa teks lain")
    .addHelpText(
      "after",
      "\nUntuk layout monorepo atau state bersama lintas repo, atur layout dan state_file di .catenext/config.yaml. Path state_file relatif terhadap root repo. State default: .catenext/catenext.sqlite.\nInit baru memakai isolasi epic secara default; init ulang tidak mengubah isolasi yang ada.",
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
          answers?: string;
          reconfigure?: ReconfigureSlice;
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

          if (opts.reconfigure && !opts.answers)
            throw new ConfigError("--reconfigure requires --answers <file>.");
          if (
            opts.reconfigure &&
            (opts.project ||
              opts.projectName ||
              opts.repo ||
              opts.platform?.length ||
              opts.mcpCommand ||
              opts.mcpArg?.length ||
              opts.agentsMd === false)
          ) {
            throw new ConfigError("Do not combine --reconfigure with setup overrides.");
          }
          const fileAnswers = opts.answers ? await readInitAnswers(opts.answers) : undefined;
          if (fileAnswers && !fileAnswers.confirmed && (!opts.dryRun || opts.reconfigure)) {
            throw new ConfigError("Applying init answers requires confirmed: true.");
          }
          if (fileAnswers && opts.platform?.length)
            throw new ConfigError("Choose platforms in the answers file, not both inputs.");
          const interview = fileAnswers
            ? undefined
            : await (await import("../init/interview.js")).runInitInterview(root, {
                yes: Boolean(opts.yes || opts.dryRun || opts.json),
                platforms: opts.platform,
                styler,
              });
          const ttyAnswers = interview?.kind === "versioned" ? interview.answers : undefined;
          const versioned = fileAnswers ?? ttyAnswers;
          const answers = versioned
            ? {
                platforms: versioned.platforms,
                isolationMode: versioned.isolation?.mode,
                personaSeed: versioned.persona_seed,
                stack: versioned.stack,
                locale: versioned.locale,
              }
            : interview?.kind === "legacy"
              ? interview
              : undefined;
          if (!answers) throw new ConfigError("No setup answers received. Nothing written.");
          const previous = opts.reconfigure ? await readConfig(root).catch(() => null) : null;
          if (opts.reconfigure && !previous?.project_context)
            throw new ConfigError("Reconfigure requires existing repo context.");
          const platforms =
            opts.reconfigure && opts.reconfigure !== "platforms" && previous
              ? configuredPlatforms(previous)
              : answers.platforms;
          const removedPlatforms =
            opts.reconfigure === "platforms" && previous
              ? configuredPlatforms(previous).filter((id) => !platforms.includes(id))
              : [];
          let custom: ReturnType<typeof parseMcpLauncher>;
          try {
            custom = parseMcpLauncher(opts.mcpCommand, opts.mcpArg);
          } catch (error) {
            if (!opts.dryRun && !versioned && !opts.json) throw error;
            throw new ConfigError("Invalid custom MCP launcher arguments.");
          }
          const { applyInit, planInit } = await import("../init/index.js");
          const changes = await planInit({
            root,
            answers: versioned,
            reconfigure: opts.reconfigure,
            version,
            projectId: opts.project,
            projectName: opts.projectName,
            repoName: opts.repo,
            isolationMode: answers.isolationMode,
            platforms,
            mcpCommand: custom ?? defaultMcpCommand(),
            replaceMcpCommand: Boolean(custom),
            agentsMd: opts.agentsMd,
            onWarning: () => log("A setup entry was left unchanged; inspect it locally."),
          }).catch((error: unknown) => {
            if (!versioned && !opts.dryRun) throw error;
            // Setup parsers can quote input excerpts. Do not expose them in preview.
            if (
              error instanceof ConfigError &&
              /^(?:Reconfigure requires|Isolation answers)/.test(error.message)
            )
              throw error;
            throw new ConfigError(
              "Unable to plan setup; check repo configuration and filesystem permissions.",
            );
          });
          if (ttyAnswers) {
            // Save the same versioned contract after consent, never overwrite a curated file.
            const path = join(root, INIT_ANSWERS_PATH);
            const exists = await lstat(path).then(
              () => true,
              (error: unknown) => {
                if (isMissingFile(error)) return false;
                throw new ConfigError("Unable to inspect the init answers path. Nothing written.");
              },
            );
            if (exists) {
              log(`Keeping existing ${INIT_ANSWERS_PATH}; it will not be overwritten.`);
            } else {
              const configChange = changes.find((change) => change.path === CONFIG_PATH);
              const config = configChange
                ? parseConfig(configChange.after)
                : await readConfig(root);
              if (stateFilePath(root, config) === resolve(path)) {
                throw new ConfigError(
                  "Init answers path is reserved as state_file. Nothing written.",
                );
              }
              changes.push({
                path: INIT_ANSWERS_PATH,
                before: null,
                after: stringify(ttyAnswers, { aliasDuplicateObjects: false }),
              });
            }
          }
          const interactivePreview = Boolean(
            versioned && !opts.yes && !opts.json && process.stdin.isTTY,
          );
          if (interactivePreview) log("Setup preview (nothing written):");
          const report = {
            schema_version: 1,
            ok: true,
            applied: false,
            dry_run: Boolean(opts.dryRun),
            files: setupFileSummary(changes),
            ...(opts.reconfigure ? { reconfigure: opts.reconfigure } : {}),
            ...(removedPlatforms.length ? { removed_platform_selections: removedPlatforms } : {}),
            next_steps: [] as string[],
          };
          if (removedPlatforms.length)
            log(`Deselected (existing files kept): ${removedPlatforms.join(", ")}`);
          if (opts.dryRun || changes.length || opts.reconfigure) {
            for (const file of report.files)
              log(
                `${file.action} ${file.path} (${file.token_delta >= 0 ? "+" : ""}${file.token_delta} est. tokens)`,
              );
          }
          if (opts.dryRun || interactivePreview) {
            // Keep the legacy fresh-init isolation preview; print only the validated enum,
            // never the raw configuration diff.
            const createdConfig = changes.find(
              (change) => change.path === CONFIG_PATH && change.before === null,
            );
            if (!versioned && createdConfig) {
              const mode = parseConfig(createdConfig.after).isolation?.mode;
              if (mode) log(`+isolation:\n+  mode: ${mode}`);
            }
            const preview =
              !opts.reconfigure ||
              opts.reconfigure === "personas" ||
              opts.reconfigure === "platforms"
                ? await planInitDryRunPreview({
                    root,
                    changes,
                    platforms,
                    createOnly: Boolean(opts.reconfigure),
                    personaSeed: answers.personaSeed,
                    stack: previous?.stack ?? answers.stack,
                    includeUserGlobalSkills: Boolean(opts.userSkills),
                    useExistingConfig: true,
                  }).catch(() => {
                    throw new ConfigError("Unable to preview generated setup files.");
                  })
                : undefined;
            if (preview) {
              const stubs = setupFileSummary(preview.stubEdits);
              if (opts.dryRun) {
                report.files.push(...stubs);
                for (const line of formatInitDryRunPreview(preview, styler)) log(line);
              } else {
                for (const file of stubs) {
                  log(
                    `${file.action} ${file.path} (${file.token_delta >= 0 ? "+" : ""}${file.token_delta} est. tokens)`,
                  );
                }
                if (!createdConfig)
                  log("Existing personas are resolved at apply; stub preview is an estimate.");
                log(
                  "Local SQLite state and missing built-in skills may be written. Repo commands are not run.",
                );
              }
            }
            if (opts.dryRun) {
              log(`(dry-run) ${report.files.length} planned file changes. Nothing written.`);
              if (opts.json) console.log(JSON.stringify(report, null, 2));
              return;
            }
          }
          if (changes.length || opts.reconfigure || versioned) {
            const decision = await decideApply({
              yes: opts.yes,
              ask: () => confirm(`Terapkan perubahan setup? [y/N] `),
            });
            if (decision !== "apply") {
              process.exitCode = 1;
              report.ok = false;
              log(
                decision === "needs-yes"
                  ? "Nothing written; use --yes or --dry-run."
                  : "Dibatalkan. Tidak ada yang ditulis.",
              );
              if (opts.json) console.log(JSON.stringify(report, null, 2));
              return;
            }
            await applyInit(root, changes);
            report.applied = true;
            if (changes.some((c) => isClaudeSettingsPath(c.path)))
              log(`  ${styler.yellow("!")} ${claudeTrustReminder(root)}`);
          } else {
            log(
              `${checkBadge(true, styler)} Tidak ada perubahan: Catenext sudah terpasang di repo ini.`,
            );
          }

          const { LocalService } = await import("../service/index.js");
          const config = await readConfig(root);
          const service = new LocalService(root, config);
          if (
            opts.reconfigure === "personas" ||
            opts.reconfigure === "locale" ||
            opts.reconfigure === "platforms"
          ) {
            const { LocalStore } = await import("../db/store.js");
            const { personasForSeed } = await import("../init/seed.js");
            await new LocalStore(stateFilePath(root, config)).transaction(
              config.project_id,
              config.repo_name,
              (project, dirty) => {
                if (opts.reconfigure === "personas") {
                  const missing = personasForSeed(answers.personaSeed, config.stack).filter(
                    (p) => !project.personas.some((existing) => existing.alias === p.alias),
                  );
                  if (missing.length) {
                    project.personas.push(...missing);
                    dirty();
                  }
                } else if (
                  opts.reconfigure === "locale" &&
                  project.session_prefs?.locale !== answers.locale
                ) {
                  project.session_prefs = { ...project.session_prefs, locale: answers.locale };
                  dirty();
                } else if (
                  opts.reconfigure === "platforms" &&
                  JSON.stringify(project.platform_setup) !== JSON.stringify(platforms)
                ) {
                  project.platform_setup = platforms;
                  dirty();
                }
              },
            );
          } else if (!opts.reconfigure) {
            await service.ensureSeed({
              platforms,
              locale: answers.locale,
              personaSeed: answers.personaSeed,
              stack:
                versioned?.stack ?? (answers.stack.length ? answers.stack : (config.stack ?? [])),
            });
          }
          if (
            opts.reconfigure &&
            opts.reconfigure !== "platforms" &&
            opts.reconfigure !== "personas"
          ) {
            report.applied = report.applied || opts.reconfigure === "locale";
            if (opts.json) console.log(JSON.stringify(report, null, 2));
            return;
          }
          const { planSubagents } = await import("../agents/subagents.js");
          const personas = (await service.callTool("list_personas", {})).personas;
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
            { keepObsolete: Boolean(opts.reconfigure), createOnly: Boolean(opts.reconfigure) },
          );
          const agentEdits = sub.edits;
          if (agentEdits.length) {
            report.applied = true;
            const { applyFileEdits } = await import("../init/maintenance.js");
            await applyFileEdits(root, agentEdits);
            report.files.push(...setupFileSummary(agentEdits));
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
