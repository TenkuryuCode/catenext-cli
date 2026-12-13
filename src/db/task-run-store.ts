import type { DatabaseSync } from "node:sqlite";
import { LocalServiceError } from "../core/errors.js";
import { insertTaskEvents } from "./task-events.js";

/**
 * Storage for deterministic task runs (`task_run_plans` + `task_run_steps`).
 *
 * SKIPPED always means "an earlier PASS was reused". Only `resumeTaskRun` sets it, and the step
 * keeps the evidence (fingerprint, exit code, log) of the execution it stands for. SKIPPED thus
 * satisfies a run like PASS and can be reused again, but is not counted as executed in totals.
 *
 * Functions take an open database: use `LocalStore.query` to read and `LocalStore.writeRaw` to
 * write, so the file lock is not held while a step executes.
 */

export type TaskRunStepStatus = "PENDING" | "PASS" | "FAIL" | "SKIPPED";
export type TaskRunStepOrigin = "default" | "agent";

/** Step definition of a plan; array order is execution order. */
export interface TaskRunStepInput {
  step_id: string;
  kind: string;
  /** Any JSON value. */
  spec: unknown;
  /** Any JSON value describing the pass check. */
  check_spec?: unknown;
  origin?: TaskRunStepOrigin;
  /** Hash of the normalized spec (argv, check, timeout). Null disables reuse. */
  spec_hash?: string | null;
}

export interface TaskRunStep {
  run_id: string;
  task_id: string;
  step_id: string;
  position: number;
  kind: string;
  origin: TaskRunStepOrigin;
  spec: unknown;
  check_spec: unknown;
  spec_hash: string | null;
  status: TaskRunStepStatus;
  /** Fingerprint of the code the step actually ran against. */
  code_fingerprint: string | null;
  exit_code: number | null;
  duration_ms: number | null;
  log_path: string | null;
  error_excerpt: string | null;
  raw_output_bytes: number | null;
  returned_bytes: number | null;
  created_at: string;
  updated_at: string;
}

export interface TaskRun {
  run_id: string;
  task_id: string;
  code_fingerprint: string | null;
  /** Diagnostics only; never used for matching. */
  head_sha: string | null;
  created_at: string;
  updated_at: string;
  steps: TaskRunStep[];
}

export interface CreateTaskRunInput {
  run_id: string;
  task_id: string;
  code_fingerprint?: string | null;
  head_sha?: string | null;
  steps: readonly TaskRunStepInput[];
}

export interface TaskRunStepResult {
  status: "PASS" | "FAIL";
  code_fingerprint: string | null;
  exit_code?: number | null;
  duration_ms?: number | null;
  log_path?: string | null;
  error_excerpt?: string | null;
  raw_output_bytes?: number | null;
  returned_bytes?: number | null;
}

export interface ResumeTaskRunInput {
  code_fingerprint: string | null;
  head_sha?: string | null;
  /** The current plan. It replaces the stored one, so changed, added or removed steps apply. */
  steps: readonly TaskRunStepInput[];
}

export interface ResumedTaskRun {
  run: TaskRun;
  /** Steps whose earlier PASS is reused (now SKIPPED). */
  reused: TaskRunStep[];
  /** Steps that must be executed, in order. */
  pending: TaskRunStep[];
}

export interface TaskRunTotals {
  steps: number;
  /** PASS + FAIL. */
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  pending: number;
  /** Duration and bytes cover executed steps only, not the reused ones. */
  duration_ms: number;
  raw_output_bytes: number;
  returned_bytes: number;
}

type RunRow = Omit<TaskRun, "steps">;
type StepRow = Omit<TaskRunStep, "spec" | "task_id"> & { spec_json: string };

const RUN_COLUMNS = "run_id, task_id, code_fingerprint, head_sha, created_at, updated_at";
const STEP_COLUMNS = `run_id, step_id, position, kind, origin, spec_json, check_spec, spec_hash,
  status, code_fingerprint, exit_code, duration_ms, log_path, error_excerpt, raw_output_bytes,
  returned_bytes, created_at, updated_at`;

/** Run `fn` atomically, whether or not the caller already opened a transaction. */
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("SAVEPOINT task_run");
  try {
    const result = fn();
    db.exec("RELEASE SAVEPOINT task_run");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT task_run; RELEASE SAVEPOINT task_run");
    throw error;
  }
}

function toJson(value: unknown, stepId: string): string {
  const json = JSON.stringify(value) as string | undefined;
  if (json === undefined) {
    throw new LocalServiceError("invalid_input", `Step "${stepId}" has a non-JSON spec.`);
  }
  return json;
}

function fromJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    throw new LocalServiceError("corrupt_state", "Invalid task run step; restore from backup.");
  }
}

function hydrateRun(db: DatabaseSync, projectId: string, row: RunRow): TaskRun {
  const steps = db
    .prepare(
      `SELECT ${STEP_COLUMNS} FROM task_run_steps
       WHERE project_id = ? AND run_id = ? ORDER BY position`,
    )
    .all(projectId, row.run_id) as unknown as StepRow[];
  return {
    ...row,
    steps: steps.map(({ spec_json, check_spec, ...step }) => ({
      ...step,
      task_id: row.task_id,
      spec: fromJson(spec_json),
      check_spec: check_spec === null ? null : fromJson(String(check_spec)),
    })),
  };
}

function requireTaskRun(db: DatabaseSync, projectId: string, runId: string): TaskRun {
  const run = getTaskRun(db, projectId, runId);
  if (!run) throw new LocalServiceError("not_found", "Task run not found in this project.");
  return run;
}

function insertSteps(
  db: DatabaseSync,
  projectId: string,
  runId: string,
  steps: readonly TaskRunStepInput[],
  now: string,
  reusable: ReadonlyMap<string, TaskRunStep> = new Map(),
): void {
  const insert = db.prepare(
    `INSERT INTO task_run_steps (project_id, ${STEP_COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [position, step] of steps.entries()) {
    const prev = reusable.get(step.step_id);
    insert.run(
      projectId,
      runId,
      step.step_id,
      position,
      step.kind,
      step.origin ?? "default",
      toJson(step.spec, step.step_id),
      step.check_spec == null ? null : toJson(step.check_spec, step.step_id),
      step.spec_hash ?? null,
      prev ? "SKIPPED" : "PENDING",
      prev?.code_fingerprint ?? null,
      prev?.exit_code ?? null,
      prev?.duration_ms ?? null,
      prev?.log_path ?? null,
      prev?.error_excerpt ?? null,
      prev?.raw_output_bytes ?? null,
      prev?.returned_bytes ?? null,
      prev?.created_at ?? now,
      now,
    );
  }
}

/** Create a run with every step PENDING. The task must exist in the project. */
export function createTaskRun(
  db: DatabaseSync,
  projectId: string,
  input: CreateTaskRunInput,
): TaskRun {
  return atomic(db, () => {
    if (
      !db
        .prepare("SELECT 1 FROM tasks WHERE project_id = ? AND id = ?")
        .get(projectId, input.task_id)
    ) {
      throw new LocalServiceError("not_found", "Task not found in this project.");
    }
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO task_run_plans (project_id, ${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      projectId,
      input.run_id,
      input.task_id,
      input.code_fingerprint ?? null,
      input.head_sha ?? null,
      now,
      now,
    );
    insertSteps(db, projectId, input.run_id, input.steps, now);
    return requireTaskRun(db, projectId, input.run_id);
  });
}

export function getTaskRun(
  db: DatabaseSync,
  projectId: string,
  runId: string,
): TaskRun | undefined {
  const row = db
    .prepare(`SELECT ${RUN_COLUMNS} FROM task_run_plans WHERE project_id = ? AND run_id = ?`)
    .get(projectId, runId) as unknown as RunRow | undefined;
  return row && hydrateRun(db, projectId, row);
}

/** Runs of a task, newest first. Without `limit`, all of them. */
export function listTaskRuns(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  options: { limit?: number } = {},
): TaskRun[] {
  const rows = db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM task_run_plans
       WHERE project_id = ? AND task_id = ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(projectId, taskId, options.limit ?? -1) as unknown as RunRow[];
  return rows.map((row) => hydrateRun(db, projectId, row));
}

/** Delete a run and its steps (log files are the caller's job). Returns false when absent. */
export function deleteTaskRun(db: DatabaseSync, projectId: string, runId: string): boolean {
  return atomic(db, () => {
    // Explicit, so no orphans remain even on a connection with foreign keys disabled.
    db.prepare("DELETE FROM task_run_steps WHERE project_id = ? AND run_id = ?").run(
      projectId,
      runId,
    );
    const { changes } = db
      .prepare("DELETE FROM task_run_plans WHERE project_id = ? AND run_id = ?")
      .run(projectId, runId);
    return Number(changes) > 0;
  });
}

/**
 * Checkpoint one executed step. Omitted result fields are cleared, never kept from before. A
 * failure, and a pass that follows one on the same code, are also kept as task events.
 */
export function recordTaskRunStep(
  db: DatabaseSync,
  projectId: string,
  runId: string,
  stepId: string,
  result: TaskRunStepResult,
): void {
  atomic(db, () => {
    const now = new Date().toISOString();
    const { changes } = db
      .prepare(
        `UPDATE task_run_steps
         SET status = ?, code_fingerprint = ?, exit_code = ?, duration_ms = ?, log_path = ?,
             error_excerpt = ?, raw_output_bytes = ?, returned_bytes = ?, updated_at = ?
         WHERE project_id = ? AND run_id = ? AND step_id = ?`,
      )
      .run(
        result.status,
        result.code_fingerprint,
        result.exit_code ?? null,
        result.duration_ms ?? null,
        result.log_path ?? null,
        result.error_excerpt ?? null,
        result.raw_output_bytes ?? null,
        result.returned_bytes ?? null,
        now,
        projectId,
        runId,
        stepId,
      );
    if (Number(changes) === 0) {
      throw new LocalServiceError("not_found", "Task run step not found in this project.");
    }
    db.prepare("UPDATE task_run_plans SET updated_at = ? WHERE project_id = ? AND run_id = ?").run(
      now,
      projectId,
      runId,
    );

    const { task_id, steps } = requireTaskRun(db, projectId, runId);
    const { code_fingerprint } = result;
    const spec_hash = steps.find((step) => step.step_id === stepId)?.spec_hash ?? null;
    const detail = { run_id: runId, step_id: stepId, code_fingerprint, spec_hash };
    if (result.status === "FAIL") {
      addRunEvent(db, projectId, task_id, STEP_FAILED, detail);
    } else if (code_fingerprint !== null) {
      const events = readRunEvents(db, projectId, task_id, code_fingerprint);
      if (hasOpenFailure(events, runId, stepId)) {
        addRunEvent(db, projectId, task_id, STEP_RECOVERED, detail);
      }
      markRecovered(db, projectId, runId);
    }
  });
}

/**
 * True when a stored PASS (or a SKIPPED step carrying one) is still valid: its code fingerprint
 * and spec hash are both non-null and equal to the current values. Null never matches.
 */
export function isTaskRunStepReusable(
  step: Pick<TaskRunStep, "status" | "code_fingerprint" | "spec_hash">,
  current: { code_fingerprint: string | null; spec_hash?: string | null },
): boolean {
  return (
    (step.status === "PASS" || step.status === "SKIPPED") &&
    step.code_fingerprint !== null &&
    step.code_fingerprint === current.code_fingerprint &&
    step.spec_hash !== null &&
    step.spec_hash === current.spec_hash
  );
}

/**
 * Resume a run in place with the current plan and fingerprint. Reusable steps become SKIPPED;
 * all others go back to PENDING with their old result cleared. A step that failed on the same code
 * since it passed here (in a parallel run) is not reused.
 */
export function resumeTaskRun(
  db: DatabaseSync,
  projectId: string,
  runId: string,
  input: ResumeTaskRunInput,
): ResumedTaskRun {
  return atomic(db, () => {
    const before = requireTaskRun(db, projectId, runId);
    const previous = new Map(before.steps.map((step) => [step.step_id, step]));
    const events =
      input.code_fingerprint === null
        ? []
        : readRunEvents(db, projectId, before.task_id, input.code_fingerprint);
    const reusable = new Map<string, TaskRunStep>();
    for (const { step_id, spec_hash } of input.steps) {
      const prev = previous.get(step_id);
      const current = { code_fingerprint: input.code_fingerprint, spec_hash };
      if (prev && isTaskRunStepReusable(prev, current) && !hasOpenFailure(events, runId, step_id)) {
        reusable.set(step_id, prev);
      }
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE task_run_plans SET code_fingerprint = ?, head_sha = ?, updated_at = ?
       WHERE project_id = ? AND run_id = ?`,
    ).run(input.code_fingerprint, input.head_sha ?? null, now, projectId, runId);
    db.prepare("DELETE FROM task_run_steps WHERE project_id = ? AND run_id = ?").run(
      projectId,
      runId,
    );
    insertSteps(db, projectId, runId, input.steps, now, reusable);
    if (input.steps.length > 0) markRecovered(db, projectId, runId); // All steps may be reused.

    const run = requireTaskRun(db, projectId, runId);
    return {
      run,
      reused: run.steps.filter((step) => step.status === "SKIPPED"),
      pending: run.steps.filter((step) => step.status === "PENDING"),
    };
  });
}

/**
 * Newest run of a task that counts as evidence for `codeFingerprint`. It has steps, each is PASS or
 * SKIPPED (reused PASS), and the run and every step carry that fingerprint. It must also clear every
 * failure recorded on the fingerprint, see {@link clearsFailures}. A null fingerprint never matches.
 * Spec hashes are not compared; callers reusing the run as evidence must check its steps against
 * the current plan.
 */
export function findLatestPassingTaskRun(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  codeFingerprint: string | null,
): TaskRun | undefined {
  if (codeFingerprint === null) return undefined;
  const rows = db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM task_run_plans r
       WHERE r.project_id = ? AND r.task_id = ? AND r.code_fingerprint = ?
         AND EXISTS (
           SELECT 1 FROM task_run_steps s
           WHERE s.project_id = r.project_id AND s.run_id = r.run_id)
         AND NOT EXISTS (
           SELECT 1 FROM task_run_steps s
           WHERE s.project_id = r.project_id AND s.run_id = r.run_id
             AND (s.status NOT IN ('PASS', 'SKIPPED')
               OR s.code_fingerprint IS NOT r.code_fingerprint))
       ORDER BY r.seq DESC`,
    )
    .all(projectId, taskId, codeFingerprint) as unknown as RunRow[];
  const events = readRunEvents(db, projectId, taskId, codeFingerprint);
  for (const row of rows) {
    const run = hydrateRun(db, projectId, row);
    if (clearsFailures(run, events)) return run;
  }
  return undefined;
}

// --- failure history --------------------------------------------------------------------------

/**
 * Step rows only hold the latest result, so `--resume` would erase a failure. Task events keep it:
 * every FAIL adds `run_step_failed`. Only when there is a failure on the same code, a later pass
 * of that step adds `run_step_recovered`, and a run that is complete after it `run_recovered`.
 *
 * All three are written in the transaction that stores the result. `task_events.id` never
 * decreases, so comparing ids tells what was recorded later without using a clock. A run's `seq`
 * cannot do that, because `--resume` continues an old run.
 */
const STEP_FAILED = "run_step_failed";
const STEP_RECOVERED = "run_step_recovered";
const RUN_RECOVERED = "run_recovered";

interface RunEvent {
  id: number;
  event: string;
  run_id: string;
  /** Null for `run_recovered`. */
  step_id: string | null;
}

/** Failure history of a task on one fingerprint, oldest first. */
function readRunEvents(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  codeFingerprint: string,
): RunEvent[] {
  const rows = db
    .prepare(
      `SELECT id, event, detail_json FROM task_events
       WHERE project_id = ? AND task_id = ? AND event IN (?, ?, ?) AND json_valid(detail_json)
         AND json_extract(detail_json, '$.code_fingerprint') = ?
       ORDER BY id`,
    )
    .all(projectId, taskId, STEP_FAILED, STEP_RECOVERED, RUN_RECOVERED, codeFingerprint);
  return rows.map((row) => {
    const { run_id, step_id } = JSON.parse(String(row.detail_json)) as Partial<RunEvent>;
    return {
      id: Number(row.id),
      event: String(row.event),
      run_id: String(run_id),
      step_id: step_id == null ? null : String(step_id),
    };
  });
}

function addRunEvent(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  event: string,
  detail: Record<string, unknown>,
): void {
  const created_at = new Date().toISOString();
  insertTaskEvents(db, projectId, [
    { task_id: taskId, event, actor: "runner", detail, created_at },
  ]);
}

/** True when the step failed in any run and has not passed in `runId` since. */
function hasOpenFailure(events: readonly RunEvent[], runId: string, stepId: string): boolean {
  const failed = events.findLast((e) => e.event === STEP_FAILED && e.step_id === stepId);
  return (
    failed !== undefined &&
    !events.some(
      (e) =>
        e.event === STEP_RECOVERED &&
        e.run_id === runId &&
        e.step_id === stepId &&
        e.id > failed.id,
    )
  );
}

/** True when `runId` became complete after the latest failure, whichever step that was. */
function completedAfterFailures(events: readonly RunEvent[], runId: string): boolean {
  const failed = events.findLast((e) => e.event === STEP_FAILED);
  return (
    !failed ||
    events.some((e) => e.event === RUN_RECOVERED && e.run_id === runId && e.id > failed.id)
  );
}

/**
 * A run clears the failures on its code when it was completed after all of them, and each failed
 * step that is in its plan has run again and passed since. A failed step that is not in its plan
 * does not block; the reviewer is told about it through {@link listTaskRunFailures}.
 */
function clearsFailures(run: TaskRun, events: readonly RunEvent[]): boolean {
  return (
    completedAfterFailures(events, run.run_id) &&
    !run.steps.some(({ step_id }) => hasOpenFailure(events, run.run_id, step_id))
  );
}

/** Add `run_recovered` when the run is complete on one fingerprint that has an earlier failure. */
function markRecovered(db: DatabaseSync, projectId: string, runId: string): void {
  const run = requireTaskRun(db, projectId, runId);
  const { task_id, code_fingerprint } = run;
  const complete = run.steps.every(
    (step) =>
      (step.status === "PASS" || step.status === "SKIPPED") &&
      step.code_fingerprint === code_fingerprint,
  );
  if (code_fingerprint === null || !complete) return;
  const events = readRunEvents(db, projectId, task_id, code_fingerprint);
  if (completedAfterFailures(events, runId)) return;
  addRunEvent(db, projectId, task_id, RUN_RECOVERED, { run_id: runId, code_fingerprint });
}

/** Every step failure of a task recorded on `codeFingerprint`, oldest first, resumed runs too. */
export function listTaskRunFailures(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  codeFingerprint: string | null,
): { run_id: string; step_id: string }[] {
  if (codeFingerprint === null) return [];
  return readRunEvents(db, projectId, taskId, codeFingerprint)
    .filter(({ event }) => event === STEP_FAILED)
    .map(({ run_id, step_id }) => ({ run_id, step_id: String(step_id) }));
}

/** Totals of one run; undefined when the run does not exist. */
export function getTaskRunTotals(
  db: DatabaseSync,
  projectId: string,
  runId: string,
): TaskRunTotals | undefined {
  const run = getTaskRun(db, projectId, runId);
  if (!run) return undefined;
  const totals: TaskRunTotals = {
    steps: run.steps.length,
    executed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    duration_ms: 0,
    raw_output_bytes: 0,
    returned_bytes: 0,
  };
  for (const step of run.steps) {
    if (step.status === "PENDING") totals.pending++;
    else if (step.status === "SKIPPED") totals.skipped++;
    else {
      totals.executed++;
      if (step.status === "PASS") totals.passed++;
      else totals.failed++;
      totals.duration_ms += step.duration_ms ?? 0;
      totals.raw_output_bytes += step.raw_output_bytes ?? 0;
      totals.returned_bytes += step.returned_bytes ?? 0;
    }
  }
  return totals;
}
