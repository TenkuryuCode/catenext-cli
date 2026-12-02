import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type CatenextConfig, INIT_ANSWERS_PATH } from "@catenext/shared";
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
import {
  RECONFIGURE_SLICES,
  type ReconfigureSlice,
  readInitAnswers,
  validateAnswersPersonas,
} from "../init/answers.js";
import { claudeTrustReminder, isClaudeSettingsPath } from "../init/claude-settings.js";
import { summarize } from "../init/maintenance.js";
import { parseMcpLauncher } from "../init/mcp-config.js";
import {
  formatInitDryRunPreview,
  formatSetupFileLine,
  planInitDryRunPreview,
  RECONFIGURE_EXAMPLE,
  setupFileSummary,
} from "../init/preview.js";
import { discoverSkillCatalog, formatSkillCatalogSummary } from "../skills/index.js";
import { checkBadge, createStyler, renderCatenextBanner } from "../ui/index.js";
import { FIX_TIPS_HEADING_ID, formatNextFixTips } from "../verify/format.js";
import { verifySetup } from "../verify/index.js";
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
    .option("--answers <file>", "Pakai file jawaban YAML berversi tanpa interview")
    .addOption(
      new Option("--reconfigure <slice>", "Perbarui satu bagian setup saja").choices(
        RECONFIGURE_SLICES,
      ),
    )
    .option("--dry-run", "Tampilkan daftar file dan estimasi token tanpa menulis ke disk")
    .option("-y, --yes", "Lewati interview TTY dan konfirmasi; pakai rekomendasi / flag")
    .option("--json", "Keluaran JSON (rencana dan hasil); tanpa teks lain")
    .option("--verbose", "Tampilkan detail tiap kolisi nama skill (default: ringkasan satu baris)")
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
          verbose?: boolean;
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
              subtitle: "Orkestrasi Agen AI Lokal",
              styler,
            }),
          );
          log("");

          if (opts.reconfigure && !opts.answers)
            throw new ConfigError(
              `--reconfigure butuh --answers <file>. Contoh: ${RECONFIGURE_EXAMPLE(opts.reconfigure)}`,
            );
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
            throw new ConfigError(
              `Jangan gabungkan --reconfigure dengan override setup (--project, --project-name, --repo, --platform, --mcp-command, --mcp-arg, --no-agents-md). Contoh: ${RECONFIGURE_EXAMPLE(opts.reconfigure)}`,
            );
          }
          const fileAnswers = opts.answers ? await readInitAnswers(opts.answers) : undefined;
          if (fileAnswers && !fileAnswers.confirmed && (!opts.dryRun || opts.reconfigure)) {
            throw new ConfigError("Menerapkan jawaban init butuh confirmed: true.");
          }
          if (fileAnswers && opts.platform?.length)
            throw new ConfigError(
              "Pilih platform di file jawaban saja, jangan sekaligus lewat --platform.",
            );
          const interview = fileAnswers
            ? undefined
            : await (await import("../init/interview.js")).runInitInterview(root, {
                yes: Boolean(opts.yes || opts.dryRun || opts.json),
                platforms: opts.platform,
                styler,
              });
          const ttyAnswers = interview?.kind === "versioned" ? interview.answers : undefined;
          const versioned = fileAnswers ?? ttyAnswers;
          if (versioned)
            await validateAnswersPersonas(
              root,
              await readConfig(root).catch(() => null),
              versioned,
              opts.reconfigure,
              { snapshotOnly: Boolean(opts.dryRun) },
            );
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
          if (!answers)
            throw new ConfigError("Tidak ada jawaban setup yang diterima. Tidak ada yang ditulis.");
          const previous = opts.reconfigure ? await readConfig(root).catch(() => null) : null;
          if (opts.reconfigure && !previous?.project_context)
            throw new ConfigError(
              `Reconfigure butuh konteks repo yang sudah ada; jalankan dulu \`catenext init --answers .catenext/init-answers.yaml --yes\`. Contoh: ${RECONFIGURE_EXAMPLE(opts.reconfigure)}`,
            );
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
            throw new ConfigError("Argumen peluncur MCP kustom tidak valid.");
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
            onWarning: () =>
              log("Satu entri setup dibiarkan tanpa perubahan; periksa secara lokal."),
          }).catch((error: unknown) => {
            if (!versioned && !opts.dryRun) throw error;
            // Setup parsers can quote input excerpts. Do not expose them in preview.
            if (
              error instanceof ConfigError &&
              /^Reconfigure (?:isolation )?butuh/.test(error.message)
            )
              throw error;
            throw new ConfigError(
              "Setup tidak bisa direncanakan; periksa konfigurasi repo dan izin filesystem.",
            );
          });
          if (ttyAnswers) {
            // Save the same versioned contract after consent, never overwrite a curated file.
            const path = join(root, INIT_ANSWERS_PATH);
            const exists = await lstat(path).then(
              () => true,
              (error: unknown) => {
                if (isMissingFile(error)) return false;
                throw new ConfigError(
                  "Path jawaban init tidak bisa diperiksa. Tidak ada yang ditulis.",
                );
              },
            );
            if (exists) {
              log(`${INIT_ANSWERS_PATH} yang ada dipertahankan; tidak akan ditimpa.`);
            } else {
              const configChange = changes.find((change) => change.path === CONFIG_PATH);
              const config = configChange
                ? parseConfig(configChange.after)
                : await readConfig(root);
              if (stateFilePath(root, config) === resolve(path)) {
                throw new ConfigError(
                  "Path jawaban init dipakai sebagai state_file. Tidak ada yang ditulis.",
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
          if (interactivePreview) log("Pratinjau setup (belum ada yang ditulis):");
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
            log(`Tidak dipilih lagi (file yang ada dipertahankan): ${removedPlatforms.join(", ")}`);
          if (opts.dryRun || changes.length || opts.reconfigure) {
            for (const file of report.files) log(formatSetupFileLine(file));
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
                    ...(opts.reconfigure === "personas" && previous
                      ? { existingPersonas: await readExistingPersonas(root, previous) }
                      : {}),
                  }).catch(() => {
                    throw new ConfigError("File setup yang dihasilkan tidak bisa dipratinjau.");
                  })
                : undefined;
            if (preview) {
              const stubs = setupFileSummary(preview.stubEdits);
              if (opts.dryRun) {
                report.files.push(...stubs);
                for (const line of formatInitDryRunPreview(preview, styler, {
                  verbose: Boolean(opts.verbose),
                }))
                  log(line);
              } else {
                for (const file of stubs) log(formatSetupFileLine(file));
                if (!createdConfig)
                  log("Persona yang ada dibaca saat diterapkan; pratinjau stub hanya perkiraan.");
                log(
                  "State SQLite lokal dan skill bawaan yang belum ada dapat ditulis. Perintah repo tidak dijalankan.",
                );
              }
            }
            if (opts.dryRun) {
              log(
                `(dry-run) ${report.files.length} perubahan file direncanakan. Tidak ada yang ditulis.`,
              );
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
                  ? "Tidak ada yang ditulis: tanpa terminal interaktif, pakai --yes untuk menerapkan (atau --dry-run)."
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
            const { reconfigurePersonaAdditions } = await import("../init/seed.js");
            await new LocalStore(stateFilePath(root, config)).transaction(
              config.project_id,
              config.repo_name,
              (project, dirty) => {
                if (opts.reconfigure === "personas") {
                  // Merge only: custom-persona projects get no catalog defaults (unless `all`).
                  const missing = reconfigurePersonaAdditions(
                    answers.personaSeed,
                    config.stack ?? [],
                    project.personas,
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
            log(styler.bold("Stub Agen"));
            for (const line of summarize(agentEdits)) {
              log(`  ${checkBadge(true, styler)} ${line}`);
            }
          }

          const skillCatalog = await discoverSkillCatalog(root, {
            platforms,
            includeUserGlobal: Boolean(opts.userSkills),
          });
          const skillLines = formatSkillCatalogSummary(skillCatalog, {
            verbose: Boolean(opts.verbose),
          });
          if (skillLines.length > 0) {
            log("");
            log(styler.bold("Skill"));
            for (const line of skillLines) log(`  ${line}`);
          }

          log("");
          log(styler.bold("Verifikasi"));
          const checks = await verifySetup(root, config, platforms);
          for (const check of checks) {
            const badge = checkBadge(check.ok, styler);
            const hint = check.hint && !check.ok ? `\n    ${styler.dim("→")} ${check.hint}` : "";
            log(`  ${badge} ${check.label}${hint}`);
          }
          const nextFixes = formatNextFixTips(checks, { heading: FIX_TIPS_HEADING_ID });
          if (nextFixes) {
            log("");
            log(nextFixes);
          }

          report.next_steps.push(
            'Mulai ulang klien MCP (sesi claude) agar server "catenext" dimuat dengan args baru.',
          );
          if (opts.json) {
            console.log(JSON.stringify(report, null, 2));
            return;
          }
          log("");
          log(styler.bold("Langkah Berikut"));
          log(`  1. Mulai ulang klien MCP agar server ${styler.cyan('"catenext"')} dimuat.`);
          log(
            `  2. Jalankan ${styler.cyan("catenext doctor")} untuk memeriksa lingkungan & kesehatan MCP.`,
          );
          log(
            `  3. Jalankan ${styler.cyan("catenext brief")} untuk melihat konteks proyek & mulai orkestrasi.`,
          );
          log(styler.dim("  (log server MCP: stderr `catenext mcp`)"));
        }),
    );
}

/** Read-only lookup of the project's current personas for the reconfigure preview. */
async function readExistingPersonas(
  root: string,
  config: CatenextConfig,
): Promise<{ alias: string }[] | undefined> {
  try {
    const { LocalStore } = await import("../db/store.js");
    return await new LocalStore(stateFilePath(root, config)).read(config.project_id, (project) =>
      project.personas.map((p) => ({ alias: p.alias })),
    );
  } catch {
    return undefined;
  }
}
