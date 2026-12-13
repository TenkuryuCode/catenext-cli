import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { posix } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CatenextConfig } from "@catenext/shared";
import { LocalServiceError } from "../core/errors.js";
import { truncateVerifyOutput } from "../core/log-truncator.js";
import { isWithin, posixRelative } from "../core/paths.js";
import { scrubDeep } from "../core/scrubber.js";
import type { LocalStore } from "../db/store.js";
import { insertTaskEvents } from "../db/task-events.js";
import {
  atomic,
  createTaskRun,
  findLatestPassingTaskRun,
  getTaskRun,
  getTaskRunTotals,
  isTaskRunStepReusable,
  listTaskRunFailures,
  listTaskRuns,
  recordTaskRunStep,
  resumeTaskRun,
  type TaskRunStep,
  type TaskRunStepInput,
  type TaskRunStepResult,
  type TaskRunTotals,
} from "../db/task-run-store.js";
import { setupEnv } from "../worktrees/setup.js";
import {
  type AgentStep,
  type AgentStepChanges,
  agentStepSpec,
  placeAgentSteps,
  type RemovedAgentStep,
  removedStepsWarning,
  resolveAgentSteps,
} from "./agent-steps.js";
import {
  baseBeforeClaim,
  type CommandSpec,
  checkFileExists,
  checkGitScope,
  collectChanges,
  type GitScopeSpec,
  runCommand,
  type TaskRunWarning,
  testChangeWarnings,
} from "./checks.js";
import { computeCodeFingerprint, runGit, runtimeExclusions } from "./fingerprint.js";
import {
  assertStepId,
  ensureRunDir,
  ensureRunsDir,
  RUNS_DIR_ENV,
  StepLog,
  writeRunMeta,
} from "./log-store.js";

export const STEP_TIMEOUT_S = 600;
const EXCERPT_MAX_BYTES = 2048;

// --- plan -----------------------------------------------------------------------------------

/** One planned step. `spec` depends on `kind`; build steps with the helpers below. */
export type PlannedStep = TaskRunStepInput & {
  /** Set for steps added with --add-step; stored instead of the argv it resolves to. */
  agent?: AgentStep;
} & (
    | { kind: "command"; spec: CommandSpec }
    | { kind: "git_scope"; spec: GitScopeSpec }
    | { kind: "file_exists"; spec: { path: string } }
  );
type StepOrigin = TaskRunStepInput["origin"];

const hashSpec = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Step that passes when the command exits with 0. */
export function commandStep(
  step_id: string,
  argv: readonly string[],
  options: { cwd?: string; timeoutS?: number; origin?: StepOrigin } = {},
): PlannedStep {
  const spec: CommandSpec = {
    argv: [...argv],
    ...(options.cwd ? { cwd: options.cwd } : {}),
    timeout_s: options.timeoutS ?? STEP_TIMEOUT_S,
  };
  const check_spec = { type: "exit_code", equals: 0 };
  const spec_hash = hashSpec("command", spec.argv, spec.cwd ?? "", spec.timeout_s, check_spec);
  return { step_id, kind: "command", spec, check_spec, spec_hash, origin: options.origin };
}

/**
 * Step that passes when a file exists in the project. It is never reused: the file may be ignored
 * by Git, and then the code fingerprint does not notice when it disappears.
 */
export function fileExistsStep(step_id: string, path: string, origin?: StepOrigin): PlannedStep {
  const check_spec = { type: "file_exists" };
  return { step_id, kind: "file_exists", spec: { path }, check_spec, spec_hash: null, origin };
}

function gitScopeStep(spec: GitScopeSpec): PlannedStep {
  const check_spec = { type: "git_scope" };
  // Without a base nothing was checked, so there is nothing to reuse either.
  const spec_hash = spec.base && hashSpec("git_scope", spec, check_spec);
  return { step_id: "git_scope", kind: "git_scope", spec, check_spec, spec_hash };
}

export interface ParsedCommand {
  argv: string[];
  cwd?: string;
}

const SHELL_ONLY = new Set(["export", "source", ".", "eval", "set", "unset", "alias", "exec"]);

function syntaxError(detail: string): LocalServiceError {
  return new LocalServiceError(
    "verify_command_unsupported",
    `verify_command is run without a shell and only supports commands joined by "&&": ${detail}`,
  );
}

/**
 * Split `a && b` into commands. Quotes work as in a POSIX shell, and `cd <dir>` applies to the
 * commands after it. Every other shell feature is an error instead of being passed on literally.
 */
export function parseVerifyCommand(raw: string): ParsedCommand[] {
  const segments: string[][] = [[]];
  let token: string | null = null;
  const endToken = () => {
    if (token !== null) segments.at(-1)?.push(token);
    token = null;
  };
  const text = raw.trim();
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (ch === "'" || ch === '"') {
      token ??= "";
      for (i += 1; text[i] !== ch; i += 1) {
        if (i >= text.length) throw syntaxError("a quote is not closed.");
        if (ch === '"' && /[$`]/.test(text[i] as string)) {
          throw syntaxError(`"${text[i]}" inside double quotes is not supported.`);
        }
        if (ch === '"' && text[i] === "\\" && /["\\$`]/.test(text[i + 1] ?? "")) i += 1;
        token += text[i];
      }
    } else if (/[\r\n]/.test(ch)) {
      throw syntaxError("line breaks are not supported.");
    } else if (/\s/.test(ch)) {
      endToken();
    } else if (ch === "&" && text[i + 1] === "&") {
      endToken();
      segments.push([]);
      i += 1;
    } else if (/[|;<>&()$`]/.test(ch)) {
      throw syntaxError(`"${ch}" is not supported.`);
    } else if (/[*?[\]{}]/.test(ch) || (token === null && /[~#!]/.test(ch))) {
      throw syntaxError(`unquoted "${ch}" is not expanded; quote it to pass it literally.`);
    } else if (ch === "\\" && /[\s'"\\]/.test(text[i + 1] ?? " ")) {
      throw syntaxError("backslash escapes are not supported; use quotes.");
    } else {
      token = (token ?? "") + ch;
    }
  }
  endToken();

  const commands: ParsedCommand[] = [];
  let cwd = "";
  for (const argv of segments) {
    const [program] = argv;
    if (!program) throw syntaxError("a command is empty.");
    if (/^[A-Za-z_]\w*=/.test(program) || SHELL_ONLY.has(program)) {
      throw syntaxError(`"${program}" needs a shell.`);
    }
    if (program !== "cd") {
      commands.push({ argv, ...(cwd ? { cwd } : {}) });
      continue;
    }
    const target = argv[1] ?? "";
    const next = posix.join(cwd || ".", target.replaceAll("\\", "/"));
    const leaves = next === ".." || next.startsWith("../") || /^(?:[\\/]|[A-Za-z]:)/.test(target);
    if (argv.length !== 2 || !target || target.startsWith("-") || leaves) {
      throw syntaxError('"cd" needs one relative directory inside the project.');
    }
    cwd = next.replace(/\/$/, "").replace(/^\.$/, "");
  }
  if (!commands.length) throw syntaxError("there is no command to run.");
  return commands;
}

// --- task state ------------------------------------------------------------------------------

interface TaskFacts {
  scope_files: string[];
  verify_command: string | null;
  verify_command_approved: boolean;
  /** Branch a separate worktree was cut from; null when the task works in a shared checkout. */
  base_branch: string | null;
  claimed_at: string | null;
  shared_scopes: string[];
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    throw new LocalServiceError("corrupt_state", "Invalid task data; restore from backup.");
  }
}

function readTaskFacts(db: DatabaseSync, projectId: string, taskId: string): TaskFacts {
  const task = db
    .prepare(
      `SELECT status, target, requires_approval, scope_files_json, verify_command, branch_json
       FROM tasks WHERE project_id = ? AND id = ?`,
    )
    .get(projectId, taskId);
  if (!task) throw new LocalServiceError("not_found", "Task not found in this project.");

  const events = db
    .prepare(
      `SELECT id, event, detail_json, created_at FROM task_events
       WHERE project_id = ? AND task_id = ? AND event IN ('approve_plan', 'update', 'claim')
       ORDER BY id`,
    )
    .all(projectId, taskId);
  const approval = events.findLast((row) => row.event === "approve_plan");
  const approved = approval
    ? !events.some(
        (row) =>
          row.event === "update" &&
          Number(row.id) > Number(approval.id) &&
          parseJson<{ fields?: string[] }>(row.detail_json, {}).fields?.includes("verify_command"),
      )
    : task.requires_approval === 0;

  // The first claim, so a revision still covers everything the task committed before it.
  const claim = events.find((row) => row.event === "claim");
  // Tasks working in the checkout now, or at any time since this task started: their commits sit
  // on the same branch even after they were handed off.
  const others = claim
    ? db
        .prepare(
          `SELECT t.scope_files_json FROM tasks t
           WHERE t.project_id = ? AND t.id <> ? AND t.scope_files_json IS NOT NULL
             AND (t.target IS NULL OR ? IS NULL OR t.target = ?)
             AND (t.status = 'IN_PROGRESS' OR EXISTS (
               SELECT 1 FROM task_events e
               WHERE e.project_id = t.project_id AND e.task_id = t.id AND e.id > ?
                 AND e.event IN
                   ('claim', 'handoff', 'blocker', 'release', 'lease_expired', 'force_release')))`,
        )
        .all(projectId, taskId, task.target ?? null, task.target ?? null, claim.id ?? null)
    : [];
  const scopes = others.flatMap((row) => parseJson<string[]>(row.scope_files_json, []));
  const branch = parseJson<{ base_branch?: string }>(task.branch_json, {});
  return {
    scope_files: parseJson<string[]>(task.scope_files_json, []),
    verify_command: (task.verify_command as string | null) || null,
    verify_command_approved: approved && task.status !== "DRAFT",
    base_branch: branch.base_branch ?? null,
    claimed_at: claim ? String(claim.created_at) : null,
    shared_scopes: branch.base_branch ? [] : [...new Set(scopes)].sort(),
  };
}

async function resolveBase(
  root: string,
  facts: TaskFacts,
  override: string | undefined,
): Promise<string | null> {
  try {
    const ref = override ?? facts.base_branch;
    if (ref) {
      return (await runGit(root, ["merge-base", "--end-of-options", ref, "HEAD"])).trim() || null;
    }
    return facts.claimed_at ? await baseBeforeClaim(root, facts.claimed_at) : null;
  } catch {
    return null;
  }
}

// --- run -------------------------------------------------------------------------------------

export interface TaskRunOptions {
  store: Pick<LocalStore, "query" | "writeRaw">;
  projectId: string;
  taskId: string;
  /** Project root in the checkout where the task is worked on. */
  root: string;
  config: Pick<CatenextConfig, "project_context" | "cache" | "verify">;
  /** Also run the full `test` command when the task has its own verify_command. */
  full?: boolean;
  /** Continue the latest run of the task, skipping steps that passed on identical code. */
  resume?: boolean;
  timeoutS?: number;
  /** Commit or branch to compare with in git_scope; overrides the recorded claim. */
  base?: string;
  /** Agent steps to add or remove; the task keeps them for later runs. */
  agentSteps?: AgentStepChanges;
  /** Checked again in the transaction that stores the plan; throws when changes are not allowed. */
  authorize?: (db: DatabaseSync) => void;
  /** Internal: trusted steps appended after the default ones. Nothing in the CLI sets this. */
  extraSteps?: readonly PlannedStep[];
  /** Source environment; filtered by `setupEnv` before any step sees it. */
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the running step and rejects with code `aborted`; the run can be resumed. */
  signal?: AbortSignal;
}

export interface TaskRunPlan {
  steps: PlannedStep[];
  warnings: TaskRunWarning[];
  /** Null when it could not be computed; then nothing is reused. */
  code_fingerprint: string | null;
}

export type RerunReason = "code_changed" | "spec_changed" | "fingerprint_unavailable";

export interface TaskRunReport {
  status: "PASS" | "FAIL";
  run_id: string;
  task_id: string;
  /** Steps executed successfully in this call. */
  passed: string[];
  /** Steps of the plan that the agent added. */
  agent_steps: string[];
  /** Steps not executed because an earlier PASS is still valid. */
  skipped: string[];
  /** Steps that had passed before but had to run again. */
  rerun: { step_id: string; reason: RerunReason }[];
  /** Steps not reached because an earlier one failed. */
  pending: string[];
  failed_step: string | null;
  exit_code: number | null;
  timed_out: boolean;
  error_excerpt: string | null;
  /** Log of the failed step. */
  log_path: string | null;
  resume_cmd: string | null;
  warnings: TaskRunWarning[];
  metrics: TaskRunTotals;
  /** Fingerprint of the checkout at the end of the run. */
  code_fingerprint: string | null;
  code_changed_during_run: boolean;
  /** True when `findLatestPassingTaskRun` returns this run for the current code. */
  reusable_as_evidence: boolean;
}

/** Paths, relative to the Git top level, that hold run data instead of code. */
async function runExclusions(root: string, runsDir: string): Promise<string[]> {
  let top: string;
  try {
    top = realpathSync.native(
      (await runGit(root, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""),
    );
  } catch {
    return runtimeExclusions(); // Not a Git checkout: no scope check and no fingerprint.
  }
  const project = posixRelative(top, realpathSync.native(root));
  const defaults = runtimeExclusions().map((path) => posix.join(project, path));
  if (!isWithin(runsDir, top)) return defaults;
  const custom = posixRelative(top, realpathSync.native(runsDir));
  if (defaults.includes(custom)) return defaults;
  if (await runGit(top, ["ls-files", "-z", "--", `:(literal)${custom}`])) {
    throw new LocalServiceError(
      "invalid_input",
      "CATENEXT_RUNS_DIR contains tracked files; use a directory that only holds run logs.",
    );
  }
  return [...defaults, custom];
}

const AGENT_STEP_REMOVED = "run_step_removed";

function readAgentState(db: DatabaseSync, projectId: string, taskId: string) {
  const latest = listTaskRuns(db, projectId, taskId, { limit: 1 })[0];
  const removed = db
    .prepare(
      `SELECT detail_json FROM task_events
       WHERE project_id = ? AND task_id = ? AND event = ? ORDER BY id`,
    )
    .all(projectId, taskId, AGENT_STEP_REMOVED)
    .map((row) => parseJson<RemovedAgentStep | null>(row.detail_json, null))
    .filter((step) => typeof step?.step_id === "string");
  return {
    stored: latest?.steps.filter(({ origin }) => origin === "agent") ?? [],
    removed: removed as RemovedAgentStep[],
  };
}

const definitionsOf = (steps: readonly TaskRunStep[]) =>
  JSON.stringify(steps.map(({ step_id, kind, spec }) => [step_id, kind, spec]));

interface FullPlan extends TaskRunPlan {
  /** Agent steps the plan is based on, to notice a concurrent change. */
  agentBase: string;
  /** Agent steps removed by this call. */
  removed: RemovedAgentStep[];
}

async function planWith(options: TaskRunOptions, exclude: string[]): Promise<FullPlan> {
  const { root, timeoutS } = options;
  if (timeoutS !== undefined && !(timeoutS > 0 && timeoutS <= 86_400)) {
    throw new LocalServiceError("invalid_input", "The step timeout must be 1 to 86400 seconds.");
  }
  const facts = await options.store.query((db) =>
    readTaskFacts(db, options.projectId, options.taskId),
  );
  if (facts.verify_command && !facts.verify_command_approved) {
    throw new LocalServiceError(
      "verify_command_unapproved",
      "verify_command has no human approval in its current form. Return the task to DRAFT and ask a human to approve the plan again.",
    );
  }
  const verify = facts.verify_command ? parseVerifyCommand(facts.verify_command) : [];
  const steps: PlannedStep[] = [];
  const warnings: TaskRunWarning[] = [];

  const base = await resolveBase(root, facts, options.base);
  if (facts.scope_files.length) {
    steps.push(
      gitScopeStep({ base, scope_files: facts.scope_files, ignored_scopes: facts.shared_scopes }),
    );
  } else {
    warnings.push({ kind: "scope_not_set", message: "The task has no scope_files to check." });
  }
  if (base) {
    const changes = await collectChanges(root, base, exclude);
    warnings.push(...(await testChangeWarnings(root, base, changes)));
  }

  const seen = new Set<string>();
  const addCommand = (id: string, argv: readonly string[] | undefined, cwd?: string) => {
    const key = JSON.stringify([argv, cwd ?? ""]);
    if (!argv?.length || seen.has(key)) return; // Not configured, or already in the plan.
    seen.add(key);
    steps.push(commandStep(id, argv, { cwd, timeoutS }));
  };
  const commands = options.config.project_context?.commands;
  addCommand("lint", commands?.lint);
  addCommand("build", commands?.build);
  verify.forEach(({ argv, cwd }, i) => {
    addCommand(verify.length > 1 ? `verify-${i + 1}` : "verify", argv, cwd);
  });
  if (!verify.length || options.full) addCommand("test", commands?.test);
  steps.push(...(options.extraSteps ?? []));

  const ids = steps.map((step) => step.step_id);
  ids.forEach(assertStepId);
  if (new Set(ids).size !== ids.length) {
    throw new LocalServiceError("invalid_input", "Step ids must be unique within a run.");
  }

  // Not part of the duplicate check above: an agent step never replaces a default one.
  const state = await options.store.query((db) =>
    readAgentState(db, options.projectId, options.taskId),
  );
  const changes = options.agentSteps ?? {};
  const agent = resolveAgentSteps(state.stored, changes, {
    root,
    commands,
    base,
    taskId: options.taskId,
  });
  const planned = placeAgentSteps(
    steps,
    agent.steps.map((resolved) => {
      const { definition } = resolved;
      const step =
        resolved.kind === "command"
          ? commandStep(definition.id, resolved.argv, { timeoutS, origin: "agent" })
          : fileExistsStep(definition.id, resolved.path, "agent");
      return { after: definition.after, step: { ...step, agent: definition } };
    }),
    new Set(changes.add?.map(({ id }) => id)),
  );
  warnings.unshift(
    ...removedStepsWarning(
      [...state.removed, ...agent.removed],
      agent.steps.map(({ definition }) => definition),
    ),
  );

  if (!planned.length) {
    throw new LocalServiceError(
      "invalid_input",
      "Nothing to run: the task has no scope_files or verify_command and the config no commands.",
    );
  }
  const code_fingerprint = await computeCodeFingerprint(root, { exclude });
  return {
    steps: planned,
    warnings,
    code_fingerprint,
    agentBase: definitionsOf(state.stored),
    removed: agent.removed,
  };
}

/** The plan `runTask` would execute now. Nothing is executed or stored. */
export async function planTaskRun(options: TaskRunOptions): Promise<TaskRunPlan> {
  const runsDir = await ensureRunsDir(options.root, options.env);
  const { steps, warnings, code_fingerprint } = await planWith(
    options,
    await runExclusions(options.root, runsDir),
  );
  return { steps, warnings, code_fingerprint };
}

/**
 * What the store keeps: secrets in argv are not persisted, and an agent step only as its
 * definition. Execution uses the original plan.
 */
function stored(steps: readonly PlannedStep[]): TaskRunStepInput[] {
  return steps.map(({ agent, ...step }) => ({
    ...step,
    spec: agent ? agentStepSpec(agent) : scrubDeep(step.spec).value,
  }));
}

interface StepOutcome {
  ok: boolean;
  exit_code: number | null;
  timed_out: boolean;
}

async function executeStep(
  step: PlannedStep,
  log: StepLog,
  context: { root: string; env: NodeJS.ProcessEnv; exclude: string[]; signal?: AbortSignal },
): Promise<StepOutcome> {
  const { root, env, signal } = context;
  if (step.kind === "command") {
    const outcome = await runCommand(step.spec, { root, env, log, signal });
    return { ok: outcome.exit_code === 0 && !outcome.timed_out, ...outcome };
  }
  const result = (ok: boolean): StepOutcome => ({ ok, exit_code: null, timed_out: false });
  if (step.kind === "file_exists") {
    const ok = checkFileExists(root, step.spec.path);
    log.note(`${ok ? "Found" : "Error: missing file"}: ${step.spec.path}`);
    return result(ok);
  }
  if (!step.spec.base) {
    log.note(
      "Error: cannot determine which commit the task started from, so its changes cannot be checked. Claim the task in this Git checkout (a full clone) and run again.",
    );
    return result(false);
  }
  // Read now, not at planning time, so the result belongs to the fingerprint around this step.
  const changes = await collectChanges(root, step.spec.base, context.exclude);
  const scope = checkGitScope(step.spec, changes);
  if (scope.ignored.length) {
    log.note(`Ignored, in the scope of a parallel task:\n  ${scope.ignored.join("\n  ")}`);
  }
  log.note(
    scope.ok
      ? `All changes since ${step.spec.base} are inside scope_files.`
      : `Error: ${scope.out_of_scope.length} changed file(s) outside scope_files:\n  ${scope.out_of_scope.join("\n  ")}`,
  );
  return result(scope.ok);
}

/**
 * Warning for evidence on code that also failed before, most frequent step first. Kept short, so it
 * and the one about removed steps both fit the evidence line.
 */
export function earlierFailuresWarning(failures: readonly { step_id: string }[]): TaskRunWarning[] {
  const counts = new Map<string, number>();
  for (const { step_id } of failures) counts.set(step_id, (counts.get(step_id) ?? 0) + 1);
  if (!counts.size) return [];
  const names = [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([id, count]) => {
      const name = id.length > 30 ? `${id.slice(0, 27)}...` : id;
      return count > 1 ? `${name} (${count}x)` : name;
    });
  let shown = names.length;
  while (shown > 1 && names.slice(0, shown).join(", ").length > 40) shown -= 1;
  const more = names.length - shown;
  return [
    {
      kind: "failed_earlier",
      message: `Failed earlier on the same code: ${names.slice(0, shown).join(", ")}${more ? ` +${more} more` : ""}`,
    },
  ];
}

/** Execute the plan of a task, or continue its latest run, and return a compact report. */
export async function runTask(options: TaskRunOptions): Promise<TaskRunReport> {
  const { store, projectId, taskId, root, signal } = options;
  const aborted = () => new LocalServiceError("aborted", "The run was aborted; it can be resumed.");
  const runsDir = await ensureRunsDir(root, options.env);
  const exclude = await runExclusions(root, runsDir);
  const plan = await planWith(options, exclude);
  const head_sha = await runGit(root, ["rev-parse", "--verify", "HEAD"]).then(
    (sha) => sha.trim(),
    () => null,
  );

  const previous = options.resume
    ? (await store.query((db) => listTaskRuns(db, projectId, taskId, { limit: 1 })))[0]
    : undefined;
  if (options.resume && !previous) {
    plan.warnings.push({
      kind: "no_previous_run",
      message: "Nothing to resume; started a new run.",
    });
  }
  const run_id = previous?.run_id ?? randomUUID();
  const runDir = await ensureRunDir(runsDir, taskId, run_id);
  const start = { code_fingerprint: plan.code_fingerprint, head_sha, steps: stored(plan.steps) };
  const run = await store.writeRaw((db) => {
    options.authorize?.(db);
    // The latest run holds the agent steps, so storing an older set would undo a newer change.
    if (definitionsOf(readAgentState(db, projectId, taskId).stored) !== plan.agentBase) {
      throw new LocalServiceError(
        "state_busy",
        "Another run changed the agent steps of this task at the same time. Run again.",
      );
    }
    return atomic(db, () => {
      const created_at = new Date().toISOString();
      const events = plan.removed.map((step) => ({
        task_id: taskId,
        event: AGENT_STEP_REMOVED,
        actor: "agent",
        detail: { ...step },
        created_at,
      }));
      insertTaskEvents(db, projectId, events);
      return previous
        ? resumeTaskRun(db, projectId, run_id, start).run
        : createTaskRun(db, projectId, { ...start, run_id, task_id: taskId });
    });
  });

  const rerun: TaskRunReport["rerun"] = [];
  for (const step of previous?.steps ?? []) {
    const planned = plan.steps.find(({ step_id }) => step_id === step.step_id);
    const current = { code_fingerprint: plan.code_fingerprint, spec_hash: planned?.spec_hash };
    const passed = step.status === "PASS" || step.status === "SKIPPED";
    if (!planned || !passed || isTaskRunStepReusable(step, current)) continue;
    const sameCode = step.code_fingerprint === plan.code_fingerprint;
    if (sameCode && planned.spec_hash === null) continue; // Runs every time by design.
    const reason = !plan.code_fingerprint
      ? "fingerprint_unavailable"
      : sameCode
        ? "spec_changed"
        : "code_changed";
    rerun.push({ step_id: step.step_id, reason });
  }

  const started_at = new Date().toISOString();
  const saveMeta = async (status: "RUNNING" | "PASS" | "FAIL") => {
    const state = await store.query((db) => getTaskRun(db, projectId, run_id));
    await writeRunMeta(runDir, {
      schema_version: 1,
      run_id,
      task_id: taskId,
      status,
      started_at,
      updated_at: new Date().toISOString(),
      head_sha,
      code_fingerprint: state?.code_fingerprint ?? null,
      steps: state?.steps.map(({ run_id: _run, task_id: _task, ...step }) => step) ?? [],
    });
  };
  await saveMeta("RUNNING");

  const env = setupEnv(options.config.cache, options.config.verify, options.env);
  delete env[RUNS_DIR_ENV]; // Meant for this run, not for a Catenext that a step starts.
  const passed: string[] = [];
  let failed: (TaskRunStepResult & { step_id: string; timed_out: boolean }) | null = null;
  let fingerprint = plan.code_fingerprint;
  let codeChanged = false;

  for (const [position, step] of plan.steps.entries()) {
    if (run.steps[position]?.status === "SKIPPED") continue;
    if (signal?.aborted) throw aborted();
    const log = await StepLog.create(runDir, step.step_id);
    const begin = performance.now();
    let outcome: StepOutcome;
    let output: ReturnType<StepLog["close"]>;
    try {
      outcome = await executeStep(step, log, { root, env, exclude, signal });
    } finally {
      output = log.close();
    }
    const duration_ms = Math.round(performance.now() - begin);
    if (signal?.aborted) throw aborted();
    if (!output.complete) {
      plan.warnings.push({
        kind: "log_incomplete",
        message: `The log of step ${step.step_id} could not be written completely.`,
      });
    }

    // Evidence guarantee: a step gets a fingerprint only when the code was the same before and
    // after it. Otherwise it stores null, and later steps store the new value. Neither equals the
    // fingerprint of the run, so findLatestPassingTaskRun cannot return the run.
    const after = await computeCodeFingerprint(root, { exclude });
    const stable = after === fingerprint;
    if (!stable) codeChanged = true;
    fingerprint = after;

    const spec = step.kind === "command" ? step.spec : null;
    const prefix = outcome.timed_out ? `Timed out after ${spec?.timeout_s} s.\n` : "";
    const error_excerpt = outcome.ok
      ? null
      : prefix +
        (truncateVerifyOutput(output.text, { maxBytes: EXCERPT_MAX_BYTES - prefix.length }) ||
          `Exit code ${outcome.exit_code ?? "unknown"} without output.`);
    const result: TaskRunStepResult = {
      status: outcome.ok ? "PASS" : "FAIL",
      code_fingerprint: stable ? after : null,
      exit_code: outcome.exit_code,
      duration_ms,
      log_path: output.log_path,
      error_excerpt,
      raw_output_bytes: output.raw_bytes,
      returned_bytes: Buffer.byteLength(error_excerpt ?? ""),
    };
    await store.writeRaw((db) => recordTaskRunStep(db, projectId, run_id, step.step_id, result));
    await saveMeta(outcome.ok ? "RUNNING" : "FAIL");
    if (!outcome.ok) {
      failed = { ...result, step_id: step.step_id, timed_out: outcome.timed_out };
      break;
    }
    passed.push(step.step_id);
  }

  const status = failed ? "FAIL" : "PASS";
  if (!failed) await saveMeta("PASS");
  if (codeChanged) {
    plan.warnings.push({
      kind: "code_changed_during_run",
      message: "Files changed while the run was active, so it is not evidence. Use --resume.",
    });
  } else if (fingerprint === null) {
    plan.warnings.push({
      kind: "fingerprint_unavailable",
      message: "The code fingerprint could not be computed, so this run cannot be reused.",
    });
  }
  const { final, metrics, evidence, failures } = await store.query((db) => ({
    final: getTaskRun(db, projectId, run_id),
    metrics: getTaskRunTotals(db, projectId, run_id),
    evidence: findLatestPassingTaskRun(db, projectId, taskId, fingerprint)?.run_id === run_id,
    failures: listTaskRunFailures(db, projectId, taskId, fingerprint),
  }));
  if (!final || !metrics) {
    throw new LocalServiceError("not_found", "The run was deleted while it was active.");
  }
  if (evidence) plan.warnings.unshift(...earlierFailuresWarning(failures));
  const idsWith = (wanted: string) =>
    final.steps.filter((step) => step.status === wanted).map(({ step_id }) => step_id);
  return {
    status,
    run_id,
    task_id: taskId,
    passed,
    agent_steps: plan.steps.filter((s) => s.origin === "agent").map(({ step_id }) => step_id),
    skipped: idsWith("SKIPPED"),
    rerun,
    pending: idsWith("PENDING"),
    failed_step: failed?.step_id ?? null,
    exit_code: failed?.exit_code ?? null,
    timed_out: failed?.timed_out ?? false,
    error_excerpt: failed?.error_excerpt ?? null,
    log_path: failed?.log_path ?? null,
    resume_cmd: failed || codeChanged ? `catenext run ${taskId} --resume` : null,
    warnings: plan.warnings,
    metrics,
    code_fingerprint: fingerprint,
    code_changed_during_run: codeChanged,
    reusable_as_evidence: evidence,
  };
}
