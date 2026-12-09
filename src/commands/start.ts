import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CatenextConfig,
  CONFIG_SCHEMA_VERSION,
  INIT_ANSWERS_SCHEMA_VERSION,
  type InitAnswers,
  type PlatformId,
} from "@catenext/shared";
import type { Command } from "commander";
import { parseDocument } from "yaml";
import { planSubagents } from "../agents/subagents.js";
import {
  CONFIG_PATH,
  ConfigError,
  parseConfig,
  readConfig,
  stateFilePath,
} from "../core/config.js";
import type { LocalTask } from "../core/state.js";
import { LocalStore } from "../db/store.js";
import { insertTaskEvents, type NewTaskEvent } from "../db/task-events.js";
import { type ProjectTarget, writeProjectRequirements } from "../init/answers.js";
import { buildBaselineScaffoldPlan } from "../init/clean-code-baseline.js";
import { updateConfig } from "../init/config-file.js";
import { applyInit, planInit, slugifyRepoName } from "../init/index.js";
import { runBootstrapInterview } from "../init/interview.js";
import {
  buildFirstTaskPrompt,
  extractStackTags,
  parseWorkflowPreset,
  recordStackChoiceAdr,
  resolveWorkflowPreset,
  WORKFLOW_PRESETS,
  type WorkflowPresetId,
} from "../init/interview-setup.js";
import { applyFileEdits } from "../init/maintenance.js";
import { generateStackPersonas } from "../init/seed.js";
import { planFeatureRoadmap } from "../service/epic.js";
import { LocalService } from "../service/index.js";
import { checkBadge, createStyler, type Styler } from "../ui/index.js";
import { buildRepoLayoutPlan } from "../workspace/layout.js";
import {
  confirm,
  defaultMcpCommand,
  friendly,
  PLATFORM_OPT,
  type PlatformOptions,
} from "./shared.js";

export type StartStepId = "init" | "sync" | "index" | "doctor" | "verify";

/** `apply` writes; `dry-run` only previews; `ask` previews then asks on a TTY. */
export type StartMode = "apply" | "dry-run" | "ask";

export interface StartStep {
  id: StartStepId;
  label: string;
  /** CLI argv after `catenext`; `null` means the step is skipped (see `skipReason`). */
  args: string[] | null;
  skipReason?: string;
  /** A failing critical step stops the chain; checks (doctor/verify) always run. */
  critical: boolean;
}

export interface StartStepResult {
  id: StartStepId;
  label: string;
  status: "ok" | "failed" | "skipped" | "not-run";
  exitCode?: number;
  reason?: string;
}

/** Beginner-safe default: write only with `--yes` or a TTY consent; never in non-TTY. */
export function resolveStartMode(opts: {
  dryRun?: boolean;
  yes?: boolean;
  isTTY?: boolean;
}): StartMode {
  if (opts.dryRun) return "dry-run";
  if (opts.yes) return "apply";
  return opts.isTTY ? "ask" : "dry-run";
}

const LABELS: Record<StartStepId, string> = {
  init: "Siapkan config, state, dan entri MCP",
  sync: "Selaraskan entri MCP, petunjuk agen, dan stub",
  index: "Bangun indeks graf kode lokal",
  doctor: "Diagnosa lingkungan lokal",
  verify: "Verifikasi setup",
};

/** Plan the five steps in fixed order. Dry-run never writes files or SQLite state. */
export function planStartSteps(opts: {
  apply: boolean;
  configured: boolean;
  platforms?: readonly PlatformId[];
}): StartStep[] {
  const platform = opts.platforms?.length ? ["--platform", opts.platforms.join(",")] : [];
  const step = (
    id: StartStepId,
    args: string[] | null,
    critical: boolean,
    skipReason?: string,
  ): StartStep => ({
    id,
    label: LABELS[id],
    args,
    critical,
    ...(args === null && skipReason ? { skipReason } : {}),
  });
  if (opts.apply) {
    return [
      step("init", ["init", "--yes", ...platform], true),
      step("sync", ["sync", "--yes", ...platform], true),
      step("index", ["index"], true),
      step("doctor", ["doctor"], false),
      step("verify", ["verify", ...platform], false),
    ];
  }
  const needsInit = "butuh init yang sudah diterapkan";
  return [
    step("init", ["init", "--dry-run", ...platform], true),
    opts.configured
      ? step("sync", ["sync", "--dry-run", ...platform], false)
      : step("sync", null, false, needsInit),
    step("index", null, false, "menulis indeks SQLite; dilewati saat dry-run"),
    opts.configured ? step("doctor", ["doctor"], false) : step("doctor", null, false, needsInit),
    opts.configured
      ? step("verify", ["verify", ...platform], false)
      : step("verify", null, false, needsInit),
  ];
}

/** Run one `catenext <args>` step and resolve with its exit code. */
export type StepRunner = (args: string[]) => Promise<number>;

/**
 * Re-run this same CLI entry per step (no shell, so paths with spaces and Windows work).
 * Each step reuses the real command code path: init, sync, index, doctor, verify.
 */
export function defaultStepRunner(
  cwd: string,
  entry: string | undefined = process.argv[1],
): StepRunner {
  if (!entry) throw new ConfigError("Entri CLI tidak diketahui; jalankan lewat `catenext start`.");
  // Keep loaders (e.g. tsx) but never re-open a debugger port per child.
  const execArgv = process.execArgv.filter((arg) => !arg.startsWith("--inspect"));
  return (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [...execArgv, entry, ...args], {
        cwd,
        stdio: "inherit",
        env: process.env,
      });
      child.once("error", () => resolve(1));
      child.once("close", (code) => resolve(code ?? 1));
    });
}

/** Run steps in order; stop after a failing critical step, mark the rest `not-run`. */
export async function runStartSteps(
  steps: readonly StartStep[],
  run: StepRunner,
  log: (line?: string) => void,
  styler: Styler = createStyler(),
): Promise<StartStepResult[]> {
  const results: StartStepResult[] = [];
  let stopped = false;
  for (const [index, step] of steps.entries()) {
    const base = { id: step.id, label: step.label };
    if (stopped) {
      results.push({ ...base, status: "not-run", reason: "langkah sebelumnya gagal" });
      continue;
    }
    const head = `[${index + 1}/${steps.length}] ${step.label}`;
    if (!step.args) {
      log(styler.bold(head));
      log(`  ${styler.dim("·")} dilewati: ${step.skipReason ?? "tidak diperlukan"}`);
      log("");
      results.push({ ...base, status: "skipped", reason: step.skipReason });
      continue;
    }
    log(`${styler.bold(head)} ${styler.dim(`(catenext ${step.args.join(" ")})`)}`);
    const code = await run(step.args);
    log("");
    if (code === 0) {
      results.push({ ...base, status: "ok", exitCode: 0 });
      continue;
    }
    results.push({ ...base, status: "failed", exitCode: code });
    if (step.critical) stopped = true;
  }
  return results;
}

/**
 * Apply a workflow preset (`solo` | `team` | `strict`) to `.catenext/config.yaml` text,
 * preserving YAML comments and validating via `parseConfig` (`CatenextConfigSchema`).
 */
export function applyWorkflowPresetToConfigYaml(
  source: string,
  presetId: WorkflowPresetId,
): string {
  const preset = resolveWorkflowPreset(presetId);
  const parsed = parseConfig(source);
  const changes: Parameters<typeof updateConfig>[1] = {
    isolation: {
      mode: preset.isolation.mode,
      ...(preset.isolation.mode === "inplace"
        ? {
            max_parallel: preset.isolation.max_parallel,
            epic_branch: preset.isolation.epic_branch,
          }
        : {
            max_worktrees: preset.isolation.max_worktrees,
          }),
    },
    mcp: {
      ...parsed.mcp,
      profile: preset.mcp.profile,
      root_strategy: preset.mcp.root_strategy,
      compact: preset.mcp.compact,
    },
    ...(parsed.project_context
      ? {
          project_context: {
            ...parsed.project_context,
            persona_seed: preset.persona_seed,
            work_style: preset.work_style,
          },
        }
      : {}),
  };
  const updated = updateConfig(source, changes);
  const doc = parseDocument(updated);
  doc.setIn(["approval", "mode"], preset.approval.mode);
  const out = doc.toString();
  parseConfig(out);
  return source.includes("\r\n") ? out.replace(/\n/g, "\r\n") : out;
}

/** Apply a workflow preset to `.catenext/config.yaml` on disk if it exists. */
export async function applyWorkflowPresetToConfigFile(
  root: string,
  presetId: WorkflowPresetId,
): Promise<boolean> {
  const configPath = join(root, CONFIG_PATH);
  if (!existsSync(configPath)) return false;
  const before = await readFile(configPath, "utf8");
  const after = applyWorkflowPresetToConfigYaml(before, presetId);
  if (after !== before) {
    await writeFile(configPath, after, "utf8");
  }
  return true;
}

/** Indonesian summary lines, one per step, plus next steps and First Task Prompt. */
export function formatStartSummary(
  results: readonly StartStepResult[],
  mode: "apply" | "dry-run",
  styler: Styler = createStyler(),
  opts: { preset?: WorkflowPresetId; repoName?: string } = {},
): string[] {
  const lines = [styler.bold("Ringkasan catenext start")];
  if (opts.preset) {
    const p = resolveWorkflowPreset(opts.preset);
    lines.push(
      `  Preset: ${styler.cyan(p.label)} (isolation=${p.isolation.mode}, mcp.profile=${p.mcp.profile}, persona_seed=${p.persona_seed})`,
    );
  }
  for (const r of results) {
    const badge =
      r.status === "ok"
        ? checkBadge(true, styler)
        : r.status === "failed"
          ? checkBadge(false, styler)
          : styler.dim("·");
    const detail =
      r.status === "failed"
        ? `gagal (kode keluar ${r.exitCode})`
        : r.status === "ok"
          ? "selesai"
          : r.status === "skipped"
            ? `dilewati: ${r.reason}`
            : `tidak dijalankan: ${r.reason}`;
    lines.push(`  ${badge} ${r.id}: ${detail}`);
  }
  lines.push("");
  lines.push(styler.bold("Langkah Berikut"));
  const failed = results.find((r) => r.status === "failed");
  if (mode === "dry-run") {
    const presetFlag = opts.preset ? ` --preset ${opts.preset}` : "";
    lines.push("  (dry-run) Tidak ada yang ditulis.");
    lines.push(
      `  1. Jalankan ${styler.cyan(`catenext start${presetFlag} --yes`)} untuk menerapkan semua langkah.`,
    );
    lines.push(
      `  2. Atau jalankan per langkah: ${styler.cyan("catenext init --yes")}, lalu ${styler.cyan("catenext sync --yes")}.`,
    );
  } else if (failed) {
    lines.push(
      `  1. Perbaiki langkah ${styler.cyan(failed.id)} sesuai pesan di atas, lalu jalankan ${styler.cyan("catenext start --yes")} lagi (aman diulang).`,
    );
  } else {
    lines.push(`  1. Mulai ulang klien MCP agar server ${styler.cyan('"catenext"')} dimuat.`);
    lines.push(
      `  2. Jalankan ${styler.cyan("catenext brief")} atau buka dashboard lokal lewat ${styler.cyan("catenext ui")}.`,
    );
    lines.push("");
    lines.push(styler.bold("First Task Prompt (siap salin ke chat AI IDE/CLI)"));
    const prompt = buildFirstTaskPrompt({
      repoName: opts.repoName,
      preset: opts.preset,
    });
    for (const promptLine of prompt.split("\n")) {
      lines.push(`  ${promptLine}`);
    }
  }
  return lines;
}

export type StartDeps = {
  runner?: StepRunner;
  isTTY?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  confirm?: (question: string) => Promise<boolean>;
};

function resolveBaselinePersona(
  target: ProjectTarget | "repo",
  role: "backend" | "frontend" | "dx",
  personas: ReadonlyArray<{ alias: string; role?: string }>,
): string | null {
  if (target === "apk") {
    return personas.find((p) => p.alias === "mobile-dev" || p.role === "android")?.alias ?? null;
  }
  if (role === "backend") {
    return personas.find((p) => p.alias === "backend-dev" || p.role === "backend")?.alias ?? null;
  }
  if (role === "frontend") {
    return personas.find((p) => p.alias === "frontend-dev" || p.role === "frontend")?.alias ?? null;
  }
  return personas.find((p) => p.alias === "dx" || p.role === "dx")?.alias ?? null;
}

function buildFolderMapRecord(
  layout: "monorepo" | "polyrepo",
  repoPaths: Partial<Record<ProjectTarget, string>>,
): Partial<Record<ProjectTarget, string>> | undefined {
  if (layout === "monorepo") return undefined;
  return repoPaths;
}

function formatBootstrapSummary(
  report: {
    mode: "apply" | "dry-run";
    replayed: boolean;
    preset?: WorkflowPresetId;
    first_task_prompt?: string;
    requirements: { targets: readonly string[]; experience: string; team_size: string };
    stack_choices: ReadonlyArray<{ target: string; stack: string; source: string }>;
    layout_plan: { layout: string; folder_map: ReadonlyArray<{ glob: string; persona: string }> };
    personas: ReadonlyArray<{ alias: string; role?: string }>;
    baseline_draft_tasks: ReadonlyArray<{ title: string; status: string }>;
    roadmap: { epic_title: string; tasks: ReadonlyArray<{ title: string }> } | null;
    adr_path?: string;
  },
  styler: Styler,
): string[] {
  const badge = checkBadge(true, styler);
  const presetLine = report.preset
    ? (() => {
        const p = resolveWorkflowPreset(report.preset);
        return `  ${badge} Preset: ${p.label} (isolation=${p.isolation.mode}, mcp.profile=${p.mcp.profile}, persona_seed=${p.persona_seed})`;
      })()
    : null;
  const lines = [
    styler.bold(
      `Ringkasan catenext start --bootstrap (${report.mode}${report.replayed ? ", replay" : ""})`,
    ),
    ...(presetLine ? [presetLine] : []),
    `  ${badge} [1/6] Kebutuhan: targets=[${report.requirements.targets.join(", ")}], experience=${report.requirements.experience}, team=${report.requirements.team_size}`,
    `  ${badge} [2/6] Stack ADR: ${report.stack_choices.map((c) => `${c.target}=${c.stack} (${c.source})`).join("; ")}${report.adr_path ? ` -> ${report.adr_path}` : ""}`,
    `  ${badge} [3/6] Layout: ${report.layout_plan.layout} (folder_map=${report.layout_plan.folder_map.length})`,
    `  ${badge} [4/6] Persona: ${report.personas.map((p) => p.alias).join(", ")}`,
    `  ${badge} [5/6] Baseline clean-code: ${report.baseline_draft_tasks.length} task DRAFT (tanpa menulis file scaffold proyek)`,
    report.roadmap
      ? `  ${badge} [6/6] Roadmap DRAFT: "${report.roadmap.epic_title}" (${report.roadmap.tasks.length} task DRAFT)`
      : `  ${styler.dim("·")} [6/6] Roadmap DRAFT: dilewati (tidak ada ide fitur)`,
    "",
    styler.bold("Langkah Berikut"),
  ];
  if (report.mode === "dry-run") {
    lines.push("  (dry-run) Tidak ada yang ditulis.");
    lines.push(
      `  1. Jalankan ${styler.cyan("catenext start --bootstrap --yes")} untuk menerapkan setup Catenext (task scaffold tetap DRAFT).`,
    );
  } else {
    lines.push(
      `  1. Tinjau dan setujui task DRAFT via ${styler.cyan("catenext brief")} dan ${styler.cyan("catenext task approve <id>")}.`,
    );
    lines.push("  2. Belum ada file scaffold proyek yang ditulis sebelum approval manusia.");
    if (report.first_task_prompt) {
      lines.push("");
      lines.push(styler.bold("First Task Prompt (siap salin ke chat AI IDE/CLI)"));
      for (const promptLine of report.first_task_prompt.split("\n")) {
        lines.push(`  ${promptLine}`);
      }
    }
  }
  return lines;
}

async function runBootstrapStart(
  root: string,
  opts: {
    dryRun?: boolean;
    yes?: boolean;
    answers?: string;
    idea?: string;
    preset?: WorkflowPresetId;
    json?: boolean;
  } & PlatformOptions,
  deps: StartDeps,
  styler: Styler,
): Promise<void> {
  const log = (line = "") => {
    if (!opts.json) console.log(line);
  };
  const presetDef = opts.preset ? resolveWorkflowPreset(opts.preset) : undefined;
  const mode = resolveStartMode({
    dryRun: opts.dryRun,
    yes: opts.yes,
    isTTY: deps.isTTY ?? Boolean(process.stdin.isTTY),
  });
  if (mode === "dry-run" && !opts.dryRun) {
    log(
      styler.yellow(
        "! Tanpa terminal interaktif dan tanpa --yes: hanya dry-run. Pakai --yes untuk menerapkan.",
      ),
    );
  }

  const interview = await runBootstrapInterview(root, {
    yes: opts.yes,
    isTTY: mode === "ask",
    answersFile: opts.answers,
    platforms: opts.platform,
    featureIdea: opts.idea,
    styler,
    input: deps.input,
    output: deps.output,
  });

  const stackTags = extractStackTags(interview.stackDecision.choices);
  const personas = generateStackPersonas({
    stack: stackTags,
    targets: interview.requirements.targets,
    layout: interview.layout,
  });
  const layoutPlan = buildRepoLayoutPlan({
    layout: interview.layout,
    targets: interview.requirements.targets,
    knownPersonas: personas,
    workspaceTool: interview.workspaceTool,
    repoPaths: interview.repoPaths,
  });

  const existingGitignore = await readFile(join(root, ".gitignore"), "utf8").catch(() => null);
  const baselinePlan = buildBaselineScaffoldPlan({
    choices: interview.stackDecision.choices,
    layout: interview.layout,
    folderMap: buildFolderMapRecord(interview.layout, interview.repoPaths),
    existingGitignore,
  });

  const repoName = slugifyRepoName(root.split(/[/\\]/).pop() || "repo");
  const firstTaskPrompt = buildFirstTaskPrompt({
    repoName,
    preset: opts.preset,
    idea: interview.featureIdea,
  });
  const previewConfig: CatenextConfig = {
    schema_version: CONFIG_SCHEMA_VERSION,
    project_id: randomUUID(),
    repo_name: repoName,
    layout: interview.layout,
    stack: stackTags,
    platforms: interview.platforms,
    ...(presetDef
      ? {
          isolation: presetDef.isolation,
          mcp: presetDef.mcp,
          approval: presetDef.approval,
        }
      : {}),
    project_context: {
      schema_version: INIT_ANSWERS_SCHEMA_VERSION,
      work_style: presetDef?.work_style ?? "balanced",
      platforms: interview.platforms,
      persona_seed: presetDef?.persona_seed ?? "matched",
      stack: stackTags,
      commands: {},
      folder_map: layoutPlan.layout === "monorepo" ? layoutPlan.folder_map : [],
      conventions: { commit: "conventional" },
      docs_index: [],
      fingerprint: "preview",
      detected_at: new Date().toISOString(),
      confirmed: true,
    },
  };
  const roadmapPreview = interview.featureIdea
    ? planFeatureRoadmap({ idea: interview.featureIdea }, { personas }, previewConfig)
    : null;

  const baseReport = {
    schema_version: 1 as const,
    ok: true as const,
    mode: mode === "dry-run" ? ("dry-run" as const) : ("apply" as const),
    applied: false,
    replayed: interview.replayed,
    ...(opts.preset ? { preset: opts.preset } : {}),
    first_task_prompt: firstTaskPrompt,
    scaffolds_written: false as const,
    requirements: interview.requirements,
    stack_choices: interview.stackDecision.choices,
    layout_plan: layoutPlan,
    personas: personas.map((p) => ({ alias: p.alias, role: p.role })),
    baseline_draft_tasks: baselinePlan.draft_tasks.map((t) => ({
      title: t.title,
      status: t.status,
      target: t.target,
      role: t.role,
      scope_files: [...t.scope_files],
    })),
    roadmap: roadmapPreview
      ? {
          epic_title: roadmapPreview.epic_title,
          tasks: roadmapPreview.tasks.map((t) => ({
            title: t.title,
            status: "DRAFT" as const,
            role: t.role,
            persona: t.persona,
          })),
        }
      : null,
  };

  if (mode === "dry-run") {
    if (opts.json) {
      console.log(JSON.stringify(baseReport, null, 2));
      return;
    }
    for (const line of formatBootstrapSummary(baseReport, styler)) log(line);
    return;
  }

  if (mode === "ask") {
    for (const line of formatBootstrapSummary({ ...baseReport, mode: "dry-run" }, styler))
      log(line);
    log("");
    const askConfirm = deps.confirm ?? confirm;
    if (
      !(await askConfirm(
        "Terapkan setup Catenext (config, ADR, persona, task DRAFT; tanpa menulis file scaffold proyek)? [y/N] ",
      ))
    ) {
      process.exitCode = 1;
      log("Dibatalkan. Tidak ada yang ditulis.");
      return;
    }
  }

  const reqPath = await writeProjectRequirements(root, interview.requirements);
  const initAnswers: InitAnswers = {
    schema_version: INIT_ANSWERS_SCHEMA_VERSION,
    locale: "follow_user",
    work_style: presetDef?.work_style ?? "balanced",
    platforms: interview.platforms,
    persona_seed: presetDef?.persona_seed ?? "matched",
    stack: stackTags,
    commands: {},
    folder_map: layoutPlan.layout === "monorepo" ? layoutPlan.folder_map : [],
    conventions: { commit: "conventional" },
    docs_index: [],
    confirmed: true,
  };
  const initChanges = await planInit({
    root,
    answers: initAnswers,
    isolationMode: presetDef?.isolation.mode,
    platforms: interview.platforms,
    stack: stackTags,
    mcpCommand: defaultMcpCommand(),
  });
  await applyInit(root, initChanges);

  const configPath = join(root, CONFIG_PATH);
  const configYaml = await readFile(configPath, "utf8");
  let updatedYaml = updateConfig(configYaml, { layout: layoutPlan.layout });
  if (opts.preset) {
    updatedYaml = applyWorkflowPresetToConfigYaml(updatedYaml, opts.preset);
  }
  if (updatedYaml !== configYaml) {
    await writeFile(configPath, updatedYaml, "utf8");
  }

  const config = await readConfig(root);
  const service = new LocalService(root, config);
  await service.ensureSeed({
    platforms: interview.platforms,
    locale: "follow_user",
    personaSeed: presetDef?.persona_seed ?? "matched",
    stack: stackTags,
  });

  const baselineEpicId = randomUUID();
  const baselineTaskIds: string[] = [];
  await new LocalStore(stateFilePath(root, config)).transaction(
    config.project_id,
    config.repo_name,
    (project, dirty, _db, afterSave) => {
      project.personas = personas;
      project.epics.push({
        id: baselineEpicId,
        title: "Bootstrap: Clean-Code & Target Baseline",
        description: `Baseline clean-code scaffold tasks (${layoutPlan.layout}); requires human approval before writing scaffold files.`,
      });
      let position = (project.tasks.at(-1)?.position ?? -1) + 1;
      const nowIso = new Date().toISOString();
      const events: NewTaskEvent[] = [];
      for (const draft of baselinePlan.draft_tasks) {
        const taskId = randomUUID();
        baselineTaskIds.push(taskId);
        const task: LocalTask = {
          id: taskId,
          epicId: baselineEpicId,
          title: draft.title,
          instruction: draft.prompt_instruction,
          status: "DRAFT",
          dependencies: [],
          target: config.repo_name,
          role: draft.role,
          persona: resolveBaselinePersona(draft.target, draft.role, project.personas),
          position: position++,
          requiresApproval: true,
          stale: false,
          revision: 0,
          doc_refs: ["architecture"],
          scope_files: [...draft.scope_files],
          verify_command: draft.verify_command,
        };
        project.tasks.push(task);
        events.push({
          task_id: taskId,
          event: "create",
          actor: "human",
          note: "bootstrap:baseline",
          detail: { epic_id: baselineEpicId, status: "DRAFT" },
          created_at: nowIso,
        });
      }
      dirty();
      afterSave((txDb) => {
        insertTaskEvents(txDb, config.project_id, events);
      });
    },
  );

  const adrResult = await recordStackChoiceAdr(root, interview.stackDecision);
  const listedPersonas = (await service.callTool("list_personas", {})).personas;
  const sub = await planSubagents(root, listedPersonas, interview.platforms, {
    stack: config.stack ?? [],
    repoName: config.repo_name,
    layout: config.layout,
    projectContext: config.project_context,
  });
  if (sub.edits.length) {
    await applyFileEdits(root, sub.edits);
  }

  const roadmapResult = interview.featureIdea
    ? await service.createRoadmapFromIdea({ idea: interview.featureIdea })
    : null;

  const appliedReport = {
    ...baseReport,
    applied: true,
    requirements_path: reqPath,
    adr_path: adrResult.path,
    baseline_epic_id: baselineEpicId,
    baseline_draft_task_ids: baselineTaskIds,
    roadmap_epic_id: roadmapResult?.epic.id ?? null,
  };
  if (opts.json) {
    console.log(JSON.stringify(appliedReport, null, 2));
    return;
  }
  for (const line of formatBootstrapSummary(appliedReport, styler)) log(line);
}

/** Register `catenext start`: init, sync, index, doctor, verify in one beginner-safe command. */
export function registerStartCommand(program: Command, deps: StartDeps = {}) {
  program
    .command("start")
    .description(
      "Satu perintah untuk pemula: init, sync, index, doctor, verify berurutan (dry-run tanpa terminal interaktif)",
    )
    .option(...PLATFORM_OPT)
    .option(
      "--preset <preset>",
      `Preset alur kerja pemula (${WORKFLOW_PRESETS.join(" | ")}): memetakan isolation, mcp.profile, dan persona_seed`,
    )
    .option(
      "--bootstrap",
      "Alur setup proyek dari nol: interview -> stack ADR -> layout -> persona -> baseline DRAFT -> roadmap DRAFT",
    )
    .option("--answers <file>", "File YAML jawaban bootstrap/kebutuhan proyek untuk replay")
    .option(
      "--idea <text>",
      "Ide fitur awal opsional untuk membuat roadmap DRAFT (dengan --bootstrap)",
    )
    .option("--dry-run", "Pratinjau saja; tidak menulis file maupun state SQLite")
    .option(
      "-y, --yes",
      "Terapkan semua langkah tanpa konfirmasi (wajib tanpa terminal interaktif)",
    )
    .option("--json", "Keluaran JSON terstruktur (khusus --bootstrap)")
    .addHelpText(
      "after",
      "\nPreset pemula: --preset solo (Solo/Beginner), --preset team (Team/Balanced), --preset strict (Strict).\nTanpa --yes: di terminal interaktif tampil pratinjau lalu konfirmasi [y/N]; tanpa terminal interaktif hanya dry-run (tidak ada yang ditulis).\nDengan --bootstrap: orkestrasi penuh dari nol tanpa menulis file scaffold proyek sebelum approval.\nAman diulang: langkah yang sudah selaras tidak mengubah apa pun.",
    )
    .action(
      (
        opts: {
          preset?: string;
          bootstrap?: boolean;
          answers?: string;
          idea?: string;
          dryRun?: boolean;
          yes?: boolean;
          json?: boolean;
        } & PlatformOptions,
      ) =>
        friendly(async () => {
          const root = process.cwd();
          const styler = createStyler();
          let preset: WorkflowPresetId | undefined;
          if (opts.preset !== undefined) {
            preset = parseWorkflowPreset(opts.preset);
            if (!preset) {
              throw new ConfigError(
                `Preset tidak dikenal: "${opts.preset}". Pilih salah satu: solo (Solo/Beginner), team (Team/Balanced), atau strict (Strict).`,
              );
            }
          }
          if (opts.bootstrap) {
            await runBootstrapStart(root, { ...opts, preset }, deps, styler);
            return;
          }
          if (opts.answers || opts.idea) {
            throw new ConfigError(
              "--answers dan --idea pada `catenext start` butuh flag --bootstrap.",
            );
          }
          const log = (line = "") => console.log(line);
          const baseRun = deps.runner ?? defaultStepRunner(root);
          const configured = () => existsSync(join(root, CONFIG_PATH));
          const repoName = slugifyRepoName(root.split(/[/\\]/).pop() || "repo");
          const mode = resolveStartMode({
            dryRun: opts.dryRun,
            yes: opts.yes,
            isTTY: deps.isTTY ?? Boolean(process.stdin.isTTY),
          });
          if (mode === "dry-run" && !opts.dryRun)
            log(
              styler.yellow(
                "! Tanpa terminal interaktif dan tanpa --yes: hanya dry-run. Pakai --yes untuk menerapkan.",
              ),
            );
          if (mode !== "apply") {
            const preview = planStartSteps({
              apply: false,
              configured: configured(),
              platforms: opts.platform,
            });
            const results = await runStartSteps(preview, baseRun, log, styler);
            if (mode === "dry-run") {
              for (const line of formatStartSummary(results, "dry-run", styler, {
                preset,
                repoName,
              }))
                log(line);
              if (results.some((r) => r.status === "failed")) process.exitCode = 1;
              return;
            }
            const askConfirm = deps.confirm ?? confirm;
            if (
              !(await askConfirm("Jalankan init, sync, index, doctor, verify sekarang? [y/N] "))
            ) {
              process.exitCode = 1;
              log("Dibatalkan. Tidak ada yang ditulis.");
              return;
            }
          }
          const applyRun: StepRunner = async (args) => {
            const code = await baseRun(args);
            if (code === 0 && args[0] === "init" && preset) {
              await applyWorkflowPresetToConfigFile(root, preset);
            }
            return code;
          };
          const steps = planStartSteps({
            apply: true,
            configured: configured(),
            platforms: opts.platform,
          });
          const results = await runStartSteps(steps, applyRun, log, styler);
          for (const line of formatStartSummary(results, "apply", styler, { preset, repoName }))
            log(line);
          if (results.some((r) => r.status === "failed")) process.exitCode = 1;
        }),
    );
}
