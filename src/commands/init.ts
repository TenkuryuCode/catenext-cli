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
import {
  applyAntigravityGlobalEdits,
  detectManagedAntigravityGlobal,
  detectVersionChange,
  hasContextOrDocsChanges,
  planAntigravityGlobalSync,
  SCRIBE_DOC_TIDY_HINT,
  summarize,
  summarizeAntigravityGlobalEdits,
} from "../init/maintenance.js";
import { parseMcpLauncher } from "../init/mcp-config.js";
import {
  formatInitDryRunPreview,
  formatSetupFileLine,
  planInitDryRunPreview,
  RECONFIGURE_EXAMPLE,
  setupFileSummary,
} from "../init/preview.js";
import { discoverAntigravityGlobalAgents } from "../platforms/antigravity/global-discovery.js";
import {
  discoverClaudeGlobalConfig,
  recommendClaudeGlobalAgents,
} from "../platforms/claude-code/global-discovery.js";
import {
  discoverOpenCodeGlobalConfig,
  recommendOpenCodeGlobalAgents,
} from "../platforms/opencode/global-discovery.js";
import { OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY } from "../platforms/opencode/paths.js";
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
    .description("Set up local orchestration and MCP entries for selected platforms")
    .option(...PLATFORM_OPT)
    .option("--project <id>", "Existing project UUID (default: generate new local ID)")
    .option("--project-name <name>", "Project name for local context/summary")
    .option("--repo <name>", "repo_name for this repo (default: folder name)")
    .option(
      "--mcp-command <program>",
      'Executable to launch this CLI (e.g. "catenext"); used verbatim without shell',
    )
    .option(
      "--mcp-arg <arg>",
      "Arg for --mcp-command (repeatable)",
      (value: string, prev: string[] = []) => [...prev, value],
    )
    .option("--no-agents-md", "Skip writing Catenext block in AGENTS.md")
    .option("--user-skills", "Include read-only discovery of user-global skills")
    .option(
      "--global",
      "Also install Antigravity global agents & skills to ~/.gemini/config/ (opt-in)",
    )
    .option(
      "--global-agents",
      "Also install Antigravity global agents to ~/.gemini/config/agents/ (opt-in)",
    )
    .option(
      "--global-skills",
      "Also install Antigravity global skills to ~/.gemini/config/skills/ (opt-in)",
    )
    .option("--answers <file>", "Use versioned YAML answers file (skip interview)")
    .addOption(
      new Option("--reconfigure <slice>", "Update a single setup slice").choices(
        RECONFIGURE_SLICES,
      ),
    )
    .option("--dry-run", "Preview files and token estimates without writing")
    .option("-y, --yes", "Skip TTY interview and prompts; apply defaults/flags")
    .option("--json", "Output JSON report only")
    .option("--verbose", "Show details for each skill name collision")
    .addHelpText(
      "after",
      "\nFor monorepo or shared multi-repo state, set layout and state_file in .catenext/config.yaml (relative to repo root; default: .catenext/catenext.sqlite).\nIsolation is host-managed (IDE worktree or current checkout); init writes no isolation block.",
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
          global?: boolean;
          globalAgents?: boolean;
          globalSkills?: boolean;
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
          const existingConfig = opts.reconfigure
            ? previous
            : await readConfig(root).catch(() => null);
          if (opts.reconfigure && !previous?.project_context)
            throw new ConfigError(
              `Reconfigure butuh konteks repo yang sudah ada; jalankan dulu \`catenext init --answers .catenext/init-answers.yaml --yes\`. Contoh: ${RECONFIGURE_EXAMPLE(opts.reconfigure)}`,
            );
          const platforms =
            opts.reconfigure && opts.reconfigure !== "platforms" && previous
              ? configuredPlatforms(previous)
              : answers.platforms;
          const versionInfo =
            !opts.reconfigure && existingConfig && version
              ? await detectVersionChange(root, version, platforms)
              : undefined;
          const versionChanged = Boolean(versionInfo?.changed);
          const removedPlatforms =
            opts.reconfigure === "platforms" && previous
              ? configuredPlatforms(previous).filter((id) => !platforms.includes(id))
              : [];
          const wantGlobalAgents = Boolean(opts.global || opts.globalAgents);
          const wantGlobalSkills = Boolean(opts.global || opts.globalSkills);
          const wantGlobalRequested = wantGlobalAgents || wantGlobalSkills;
          const wantAntigravityGlobal = wantGlobalRequested && platforms.includes("antigravity");
          const managedAntigravityGlobal =
            !wantAntigravityGlobal && versionChanged && platforms.includes("antigravity")
              ? await detectManagedAntigravityGlobal()
              : undefined;
          const autoGlobalAgents = Boolean(managedAntigravityGlobal?.hasAgents);
          const autoGlobalSkills = Boolean(managedAntigravityGlobal?.hasSkills);
          const autoAntigravityGlobal = autoGlobalAgents || autoGlobalSkills;
          const discoveredAntigravityGlobal = platforms.includes("antigravity")
            ? await discoverAntigravityGlobalAgents()
            : undefined;
          const discoveredClaudeGlobal = platforms.includes("claude-code")
            ? await discoverClaudeGlobalConfig()
            : undefined;
          const claudeGlobalRecommendation = discoveredClaudeGlobal
            ? recommendClaudeGlobalAgents(discoveredClaudeGlobal)
            : undefined;
          const discoveredOpenCodeGlobal = platforms.includes("opencode")
            ? await discoverOpenCodeGlobalConfig()
            : undefined;
          const opencodeGlobalRecommendation = discoveredOpenCodeGlobal
            ? recommendOpenCodeGlobalAgents(discoveredOpenCodeGlobal)
            : undefined;
          if (wantGlobalRequested && !platforms.includes("antigravity")) {
            log(
              "Catatan: opsi --global/--global-agents/--global-skills hanya berlaku untuk platform antigravity; dilewati.",
            );
          }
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
            platforms,
            mcpCommand: custom ?? defaultMcpCommand(),
            replaceMcpCommand: Boolean(custom),
            agentsMd: opts.agentsMd,
            onWarning: () =>
              log("Satu entri setup dibiarkan tanpa perubahan; periksa secara lokal."),
          }).catch((error: unknown) => {
            if (!versioned && !opts.dryRun) throw error;
            // Setup parsers can quote input excerpts. Do not expose them in preview.
            if (error instanceof ConfigError && /^Reconfigure butuh/.test(error.message))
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
          const globalRecommendations: Partial<
            Record<
              "claude-code" | "opencode",
              {
                action: "use_existing" | "create_new";
                reason: string;
                discovered_count: number;
                default_model?: string;
                agents: Array<{
                  alias: string;
                  path: string;
                  model?: string;
                  managed: boolean;
                }>;
              }
            >
          > = {};
          if (claudeGlobalRecommendation) {
            globalRecommendations["claude-code"] = {
              action: claudeGlobalRecommendation.action,
              reason: claudeGlobalRecommendation.reason,
              discovered_count: claudeGlobalRecommendation.discoveredCount,
              ...(claudeGlobalRecommendation.defaultModel
                ? { default_model: claudeGlobalRecommendation.defaultModel }
                : {}),
              agents: claudeGlobalRecommendation.agents.map((agent) => ({
                alias: agent.alias,
                path: agent.displayPath,
                ...(agent.frontmatter.model ? { model: agent.frontmatter.model } : {}),
                managed: agent.managed,
              })),
            };
          }
          if (opencodeGlobalRecommendation) {
            globalRecommendations.opencode = {
              action: opencodeGlobalRecommendation.action,
              reason: opencodeGlobalRecommendation.reason,
              discovered_count: opencodeGlobalRecommendation.discoveredCount,
              ...(opencodeGlobalRecommendation.defaultModel
                ? { default_model: opencodeGlobalRecommendation.defaultModel }
                : {}),
              agents: opencodeGlobalRecommendation.agents.map((agent) => ({
                alias: agent.alias,
                path: agent.displayPath,
                ...(agent.frontmatter.model ? { model: agent.frontmatter.model } : {}),
                managed: agent.managed,
              })),
            };
          }
          const report: {
            schema_version: number;
            ok: boolean;
            applied: boolean;
            dry_run: boolean;
            files: ReturnType<typeof setupFileSummary>;
            global_discovered?: Array<{
              alias: string;
              path: string;
              model?: string;
              managed: boolean;
            }>;
            global_recommendations?: typeof globalRecommendations;
            global_files?: Array<{ path: string; action: "create" | "update" | "delete" }>;
            global_skipped?: string[];
            version_upgrade?: { from: string[]; to: string };
            reconfigure?: ReconfigureSlice;
            removed_platform_selections?: typeof removedPlatforms;
            next_steps: string[];
          } = {
            schema_version: 1,
            ok: true,
            applied: false,
            dry_run: Boolean(opts.dryRun),
            files: setupFileSummary(changes),
            ...(discoveredAntigravityGlobal?.agents.length
              ? {
                  global_discovered: discoveredAntigravityGlobal.agents.map((agent) => ({
                    alias: agent.alias,
                    path: agent.displayPath,
                    ...(agent.frontmatter.model ? { model: agent.frontmatter.model } : {}),
                    managed: agent.managed,
                  })),
                }
              : {}),
            ...(Object.keys(globalRecommendations).length
              ? { global_recommendations: globalRecommendations }
              : {}),
            ...(versionChanged && versionInfo && version
              ? { version_upgrade: { from: versionInfo.previousVersions, to: version } }
              : {}),
            ...(opts.reconfigure ? { reconfigure: opts.reconfigure } : {}),
            ...(removedPlatforms.length ? { removed_platform_selections: removedPlatforms } : {}),
            next_steps: [],
          };
          if (versionChanged && versionInfo && version && (changes.length || autoAntigravityGlobal))
            log(
              `Pembaruan versi Catenext terdeteksi (${versionInfo.previousVersions.join(", ")} → ${version}): semua artefak terkelola akan disegarkan (file pengguna tetap dipertahankan).`,
            );
          if (removedPlatforms.length)
            log(`Tidak dipilih lagi (file yang ada dipertahankan): ${removedPlatforms.join(", ")}`);
          if (opts.dryRun || changes.length || opts.reconfigure) {
            for (const file of report.files) log(formatSetupFileLine(file));
          }
          if (opts.dryRun || interactivePreview) {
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
                if (changes.some((change) => change.path === CONFIG_PATH && change.before !== null))
                  log("Persona yang ada dibaca saat diterapkan; pratinjau stub hanya perkiraan.");
                log(
                  "State SQLite lokal dan skill bawaan yang belum ada dapat ditulis. Perintah repo tidak dijalankan.",
                );
              }
            }
            if (discoveredAntigravityGlobal?.agents.length) {
              const aliases = discoveredAntigravityGlobal.agents.map((a) => a.alias).join(", ");
              const dirs = [
                ...new Set(discoveredAntigravityGlobal.agents.map((a) => a.sourceDisplayDir)),
              ].join(", ");
              log("");
              log(
                `Antigravity/Gemini global agents terdeteksi (${discoveredAntigravityGlobal.agents.length}): ${aliases} [${dirs}] — dipakai sebagai default; workspace .agents/agents/ tetap menjadi override per-repo.`,
              );
            }
            if (discoveredClaudeGlobal && claudeGlobalRecommendation) {
              log("");
              if (claudeGlobalRecommendation.action === "use_existing") {
                const aliases = claudeGlobalRecommendation.agents.map((a) => a.alias).join(", ");
                log(
                  `Claude Code global agents terdeteksi (${claudeGlobalRecommendation.discoveredCount}): ${aliases} [${discoveredClaudeGlobal.agentsDisplayDir}] — rekomendasi: use_existing (gunakan agents global yang sudah ada; model global dipakai sebagai default kecuali di-override per repo).`,
                );
              } else {
                const modelInfo = claudeGlobalRecommendation.defaultModel
                  ? ` (default model: ${claudeGlobalRecommendation.defaultModel})`
                  : "";
                log(
                  `Claude Code global agents: belum ditemukan di ${discoveredClaudeGlobal.agentsDisplayDir}${modelInfo} — rekomendasi: create_new (buat stub agents baru di workspace .claude/agents/).`,
                );
              }
            }
            if (discoveredOpenCodeGlobal && opencodeGlobalRecommendation) {
              log("");
              if (opencodeGlobalRecommendation.action === "use_existing") {
                const aliases = opencodeGlobalRecommendation.agents.map((a) => a.alias).join(", ");
                const dirs = [
                  ...new Set(opencodeGlobalRecommendation.agents.map((a) => a.sourceDisplayDir)),
                ].join(", ");
                log(
                  `OpenCode global agents terdeteksi (${opencodeGlobalRecommendation.discoveredCount}): ${aliases} [${dirs}] — rekomendasi: use_existing (gunakan agents global yang sudah ada; model global dipakai sebagai default kecuali di-override per repo).`,
                );
              } else {
                const modelInfo = opencodeGlobalRecommendation.defaultModel
                  ? ` (default model: ${opencodeGlobalRecommendation.defaultModel})`
                  : "";
                log(
                  `OpenCode global agents: belum ditemukan di ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}${modelInfo} — rekomendasi: create_new (buat stub agents baru di workspace .opencode/agents/).`,
                );
              }
            }
            if (wantAntigravityGlobal || autoAntigravityGlobal) {
              const globalPreview = await planAntigravityGlobalSync({
                agents: wantAntigravityGlobal ? wantGlobalAgents : autoGlobalAgents,
                skills: wantAntigravityGlobal ? wantGlobalSkills : autoGlobalSkills,
                ...(autoAntigravityGlobal ? { existingOnly: true } : {}),
              });
              report.global_files = globalPreview.edits.map((edit) => ({
                path: edit.displayPath,
                action: edit.after === null ? "delete" : edit.before === null ? "create" : "update",
              }));
              if (globalPreview.skipped.length) {
                report.global_skipped = globalPreview.skipped.map((s) => s.displayPath);
              }
              if (globalPreview.edits.length || globalPreview.skipped.length) {
                log("");
                log(
                  styler.bold(
                    autoAntigravityGlobal
                      ? "Antigravity Global (pembaruan versi)"
                      : "Antigravity Global (opt-in)",
                  ),
                );
                for (const line of summarizeAntigravityGlobalEdits(globalPreview.edits)) {
                  log(`  ${line}`);
                }
                for (const skipped of globalPreview.skipped) {
                  log(`  ! ${skipped.displayPath} bukan file Catenext; dilewati.`);
                }
              }
            }
            if (opts.dryRun) {
              const totalPlanned = report.files.length + (report.global_files?.length ?? 0);
              log(`(dry-run) ${totalPlanned} perubahan file direncanakan. Tidak ada yang ditulis.`);
              if (opts.json) console.log(JSON.stringify(report, null, 2));
              return;
            }
          }
          let confirmedApply = false;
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
            confirmedApply = true;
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
          let scribeAdded = false;
          if (opts.reconfigure) {
            const { LocalStore } = await import("../db/store.js");
            const { customPersonaAliases, ensureScribePersona, reconfigurePersonaAdditions } =
              await import("../init/seed.js");
            const allowScribe =
              answers.personaSeed !== "none" && previous?.project_context?.persona_seed !== "none";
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
                    if (missing.some((persona) => persona.alias === "scribe")) scribeAdded = true;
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
                const preserveCustomOnly =
                  answers.personaSeed !== "all" &&
                  customPersonaAliases(project.personas).length > 0;
                if (allowScribe && !preserveCustomOnly && ensureScribePersona(project.personas)) {
                  scribeAdded = true;
                  dirty();
                }
              },
            );
          } else {
            await service.ensureSeed({
              platforms,
              locale: answers.locale,
              personaSeed: answers.personaSeed,
              stack:
                versioned?.stack ?? (answers.stack.length ? answers.stack : (config.stack ?? [])),
            });
          }
          const contextOrDocsChanged =
            versionChanged ||
            scribeAdded ||
            hasContextOrDocsChanges(changes.map((change) => change.path));
          if (
            opts.reconfigure &&
            opts.reconfigure !== "platforms" &&
            opts.reconfigure !== "personas"
          ) {
            report.applied = report.applied || opts.reconfigure === "locale" || scribeAdded;
            if (contextOrDocsChanged) {
              report.next_steps.push(SCRIBE_DOC_TIDY_HINT);
              log(`Saran dokumentasi: ${SCRIBE_DOC_TIDY_HINT}`);
            }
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
            {
              keepObsolete: Boolean(opts.reconfigure),
              createOnly: Boolean(opts.reconfigure),
              ...(version ? { version } : {}),
              ...(discoveredAntigravityGlobal?.agents.length
                ? { antigravityGlobalAgents: discoveredAntigravityGlobal }
                : {}),
              ...(discoveredClaudeGlobal?.hasGlobalConfig
                ? { claudeGlobalAgents: discoveredClaudeGlobal }
                : {}),
              ...(discoveredOpenCodeGlobal?.hasGlobalConfig
                ? { opencodeGlobalAgents: discoveredOpenCodeGlobal }
                : {}),
              detectOpenCodeVersion: true,
            },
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
            if (discoveredAntigravityGlobal?.agents.length) {
              const aliases = discoveredAntigravityGlobal.agents.map((a) => a.alias).join(", ");
              log(
                `  ${styler.dim("i")} Konfigurasi global Antigravity/Gemini dipakai sebagai default untuk: ${aliases}`,
              );
            }
            if (discoveredClaudeGlobal && claudeGlobalRecommendation) {
              const aliases = claudeGlobalRecommendation.agents.map((a) => a.alias).join(", ");
              log(
                `  ${styler.dim("i")} Claude Code global (${claudeGlobalRecommendation.action}): ${aliases || "belum ada agent global"}`,
              );
            }
            if (discoveredOpenCodeGlobal && opencodeGlobalRecommendation) {
              const aliases = opencodeGlobalRecommendation.agents.map((a) => a.alias).join(", ");
              log(
                `  ${styler.dim("i")} OpenCode global (${opencodeGlobalRecommendation.action}): ${aliases || "belum ada agent global"}`,
              );
            }
          }

          if (wantAntigravityGlobal || autoAntigravityGlobal) {
            const globalPlan = await planAntigravityGlobalSync({
              agents: wantAntigravityGlobal ? wantGlobalAgents : autoGlobalAgents,
              skills: wantAntigravityGlobal ? wantGlobalSkills : autoGlobalSkills,
              personas,
              ...(autoAntigravityGlobal ? { existingOnly: true } : {}),
            });
            report.global_files = globalPlan.edits.map((edit) => ({
              path: edit.displayPath,
              action: edit.after === null ? "delete" : edit.before === null ? "create" : "update",
            }));
            if (globalPlan.skipped.length) {
              report.global_skipped = globalPlan.skipped.map((s) => s.displayPath);
            }
            if (globalPlan.edits.length) {
              if (!confirmedApply) {
                const decision = await decideApply({
                  yes: opts.yes,
                  ask: () =>
                    confirm("Terapkan perubahan global Antigravity ke ~/.gemini/config/? [y/N] "),
                });
                if (decision !== "apply") {
                  process.exitCode = 1;
                  report.ok = false;
                  log(
                    decision === "needs-yes"
                      ? "Global Antigravity tidak ditulis: tanpa terminal interaktif, pakai --yes untuk menerapkan (atau --dry-run)."
                      : "Global Antigravity dibatalkan. File workspace tetap dipertahankan.",
                  );
                  if (opts.json) console.log(JSON.stringify(report, null, 2));
                  return;
                }
              }
              await applyAntigravityGlobalEdits(globalPlan.edits);
              report.applied = true;
              log("");
              log(
                styler.bold(
                  autoAntigravityGlobal
                    ? "Antigravity Global (pembaruan versi)"
                    : "Antigravity Global (opt-in)",
                ),
              );
              for (const line of summarizeAntigravityGlobalEdits(globalPlan.edits)) {
                log(`  ${checkBadge(true, styler)} ${line}`);
              }
            }
            for (const skipped of globalPlan.skipped) {
              log(`  ${styler.yellow("!")} ${skipped.displayPath} bukan file Catenext; dilewati.`);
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
          if (contextOrDocsChanged) {
            report.next_steps.push(SCRIBE_DOC_TIDY_HINT);
          }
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
          if (contextOrDocsChanged) {
            log(`  4. ${SCRIBE_DOC_TIDY_HINT}`);
          }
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
