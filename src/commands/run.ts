import { constants } from "node:os";
import { IdSchema, resolveLeaseMs } from "@catenext/shared";
import type { Command } from "commander";
import { taskRunOptions } from "../cli/handlers/fallback-done.js";
import { cliService, PlanningInputError } from "../cli/handlers/planning-context.js";
import { ConfigError } from "../core/config.js";
import { truncateVerifyOutput } from "../core/log-truncator.js";
import type { LocalTask } from "../core/state.js";
import { loadTask } from "../db/project-codec.js";
import { type LocalService, LocalServiceError } from "../service/index.js";
import { leaseMatches } from "../service/lease.js";
import {
  type AgentStepChanges,
  parseAgentStep,
  runTask,
  type TaskRunOptions,
  type TaskRunReport,
  type TaskRunWarning,
} from "../task-run/index.js";
import { friendly } from "./shared.js";

export const PASS_JSON_MAX_BYTES = 1024;
export const FAIL_JSON_MAX_BYTES = 4096;

export interface RunCliOptions {
  resume?: boolean;
  full?: boolean;
  lease?: string;
  /** JSON definitions of agent steps to add. */
  addStep?: string[];
  /** Ids of agent steps to remove. */
  removeStep?: string[];
  json?: boolean;
  cwd?: string;
}

// --- output ---------------------------------------------------------------------------------

/** Detail levels, most complete first. The last one always fits, also with long lists. */
const DETAIL = [
  { items: Infinity, files: 5, excerpt: 2048 },
  { items: 12, files: 2, excerpt: 1536 },
  { items: 6, files: 0, excerpt: 1024 },
  { items: 2, files: 0, excerpt: 512 },
  { items: 0, files: 0, excerpt: 256, bare: true },
];
const BARE_WARNINGS = 8;

/** Single-line JSON of a run: below 1 KB for PASS and 4 KB for FAIL, including the line break. */
export function runReportJson(report: TaskRunReport): string {
  const limit = report.status === "PASS" ? PASS_JSON_MAX_BYTES : FAIL_JSON_MAX_BYTES;
  let json = "";
  for (const { items, files, excerpt, bare } of DETAIL) {
    const error_excerpt =
      report.error_excerpt && Buffer.byteLength(report.error_excerpt) > excerpt
        ? truncateVerifyOutput(report.error_excerpt, { maxBytes: excerpt })
        : report.error_excerpt;
    const warnings = bare
      ? report.warnings.slice(0, BARE_WARNINGS).map(({ kind }) => ({ kind }))
      : report.warnings.slice(0, items).map(({ kind, message, files: all }) => ({
          kind,
          message,
          ...(all && files ? { files: all.slice(0, files) } : {}),
        }));
    const lists = [report.passed, report.skipped, report.pending, report.rerun, report.agent_steps];
    const truncated =
      bare ||
      error_excerpt !== report.error_excerpt ||
      lists.some((list) => list.length > items) ||
      report.warnings.length > items ||
      report.warnings.some((warning) => (warning.files?.length ?? 0) > files);
    const { metrics } = report;
    json = JSON.stringify({
      status: report.status,
      run_id: report.run_id,
      task_id: report.task_id,
      passed_steps: report.passed.slice(0, items),
      skipped_steps: report.skipped.slice(0, items),
      rerun_steps: report.rerun.slice(0, items),
      ...(report.agent_steps.length ? { agent_steps: report.agent_steps.slice(0, items) } : {}),
      ...(report.status === "FAIL"
        ? {
            failed_step: report.failed_step,
            pending_steps: report.pending.slice(0, items),
            exit_code: report.exit_code,
            timed_out: report.timed_out,
            error_excerpt,
            // A path this long cannot be shortened without breaking it.
            log_path: bare && (report.log_path?.length ?? 0) > 1024 ? null : report.log_path,
          }
        : {}),
      ...(report.resume_cmd ? { resume_cmd: report.resume_cmd } : {}),
      warnings,
      metrics: {
        steps_executed: metrics.executed,
        steps_skipped: metrics.skipped,
        duration_ms: metrics.duration_ms,
        raw_output_bytes: metrics.raw_output_bytes,
        returned_bytes: Buffer.byteLength(error_excerpt ?? ""),
      },
      code_fingerprint: report.code_fingerprint,
      reusable_as_evidence: report.reusable_as_evidence,
      ...(truncated ? { truncated: true } : {}),
    });
    if (Buffer.byteLength(json) + 1 < limit) break;
  }
  return json;
}

function printReport(report: TaskRunReport): void {
  const { metrics } = report;
  console.log(
    `${report.status}  run ${report.run_id} (${metrics.executed} executed, ${metrics.skipped} reused, ${(metrics.duration_ms / 1000).toFixed(1)} s)`,
  );
  const line = (label: string, items: string[]) => {
    if (items.length) console.log(`  ${label}: ${items.join(", ")}`);
  };
  line("Passed", report.passed);
  line("Reused", report.skipped);
  line("Added by the agent", report.agent_steps);
  line(
    "Run again",
    report.rerun.map(({ step_id, reason }) => `${step_id} (${reason})`),
  );
  if (report.failed_step) {
    const exit = report.exit_code === null ? "" : ` (exit code ${report.exit_code})`;
    console.log(`  Failed: ${report.failed_step}${exit}`);
    line("Not reached", report.pending);
    console.log(`\n${report.error_excerpt}\n`);
    console.log(`  Log: ${report.log_path}`);
  }
  if (report.resume_cmd) console.log(`  Resume: ${report.resume_cmd}`);
  for (const { message, files } of report.warnings) {
    console.error(`! ${message}${files?.length ? `: ${files.join(", ")}` : ""}`);
  }
}

// --- lease ----------------------------------------------------------------------------------

/**
 * A claimed task needs the lease of its holder, as for `catenext done`; an expired lease still
 * counts until another session takes the task. Without a claim (for example a task in review) the
 * run is allowed, because it changes no task state, but a lease that holds nothing is refused.
 */
function assertLease(task: LocalTask | undefined, repo: string, lease: string | undefined) {
  if (!task) throw new LocalServiceError("not_found", "Task not found in this project.");
  if (task.lease && lease === undefined) {
    throw new LocalServiceError(
      "not_lock_holder",
      "The task is claimed: pass --lease with the lease_id from `catenext claim`.",
    );
  }
  if (lease !== undefined && !holdsLease(task, repo, lease)) {
    throw new LocalServiceError("not_lock_holder", "This lease does not hold the task.");
  }
  return task;
}

/** Agent steps are part of the work, so only the session that holds the task may change them. */
function agentStepChanges(
  task: LocalTask,
  lease: string | undefined,
  { addStep = [], removeStep = [] }: RunCliOptions,
): AgentStepChanges | undefined {
  if (!addStep.length && !removeStep.length) return undefined;
  if (task.status !== "IN_PROGRESS" || lease === undefined) {
    throw new LocalServiceError(
      "not_lock_holder",
      `Steps can only be added or removed by the session that claimed the task, with --lease. The task is ${task.status}.`,
    );
  }
  return { add: addStep.map(parseAgentStep), remove: removeStep };
}

function holdsLease(task: LocalTask | undefined, repo: string, lease: string): boolean {
  return task?.lease?.repo === repo && leaseMatches(task.lease.id, lease);
}

/**
 * Keep the lease alive during a long run with the renewal that every tool call carrying a
 * lease_id performs (as `catenext next --lease`). Returns a function that stops it.
 */
function keepLease(service: LocalService, lease: string): () => Promise<void> {
  let pending: Promise<unknown> = Promise.resolve();
  const renew = () => {
    // A failed renewal shows up as a lease warning at the end of the run.
    pending = pending
      .then(() => service.callTool("get_ready_tasks", { limit: 1, lease_id: lease }))
      .catch(() => undefined);
  };
  renew();
  const timer = setInterval(renew, resolveLeaseMs(service.getConfig()) / 3);
  return async () => {
    clearInterval(timer);
    renew();
    await pending;
  };
}

function leaseWarning(task: LocalTask | undefined, repo: string, lease: string) {
  if (!holdsLease(task, repo, lease)) {
    return {
      kind: "lease_lost",
      message: "The lease no longer holds the task; `catenext done` will refuse it.",
    };
  }
  if (Date.parse(task?.lease?.expiresAt ?? "") > Date.now()) return undefined;
  return {
    kind: "lease_expired",
    message: "The lease has expired; another session can take the task. Hand off soon.",
  };
}

// --- command --------------------------------------------------------------------------------

/** Run the checks of a task. Rejects for problems with the task or plan and when aborted. */
export async function runTaskChecks(
  service: LocalService,
  taskId: string,
  opts: RunCliOptions,
  signal?: AbortSignal,
): Promise<TaskRunReport> {
  if (!IdSchema.safeParse(taskId).success) {
    throw new LocalServiceError("invalid_input", "task_id must be the UUID of a task.");
  }
  const { lease } = opts;
  const { repo_name: repo } = service.getConfig();
  const options: TaskRunOptions = {
    ...(await taskRunOptions(service, taskId, opts.cwd)),
    full: opts.full,
    resume: opts.resume,
    signal,
  };
  const readTask = () =>
    options.store.query((db) => loadTask(db, options.projectId, taskId) ?? undefined);
  const task = assertLease(await readTask(), repo, lease);
  const agentSteps = agentStepChanges(task, lease, opts);
  if (agentSteps) {
    options.agentSteps = agentSteps;
    options.authorize = (db) => {
      const current = loadTask(db, options.projectId, taskId) ?? undefined;
      agentStepChanges(assertLease(current, repo, lease), lease, opts);
    };
  }

  const stopRenewal = lease === undefined ? undefined : keepLease(service, lease);
  let report: TaskRunReport;
  try {
    report = await runTask(options);
  } finally {
    await stopRenewal?.();
  }
  const extra: (TaskRunWarning | undefined)[] = [
    lease === undefined
      ? {
          kind: "task_not_claimed",
          message: `The task is ${task.status} without a claim; the current checkout was checked.`,
        }
      : leaseWarning(await readTask(), repo, lease),
  ];
  return {
    ...report,
    resume_cmd: report.resume_cmd && resumeCommand(taskId, opts),
    warnings: [...extra.filter((warning) => warning !== undefined), ...report.warnings],
  };
}

/**
 * The lease is a credential, so the command names it without its value. Changed agent steps are
 * stored with the run, so they are not repeated.
 */
function resumeCommand(taskId: string, opts: RunCliOptions): string {
  const flags = `${opts.full ? " --full" : ""}${opts.lease === undefined ? "" : " --lease <lease_id>"}`;
  return `catenext run ${taskId} --resume${flags}`;
}

const NEXT_ACTION: Record<string, string> = {
  verify_command_unapproved:
    "Orchestrator: release the task if it is claimed, return it to DRAFT (manage_task return_to_draft), and ask a human to review and approve the plan. Then claim it and run again.",
  verify_command_unsupported:
    "Orchestrator: rewrite verify_command as plain commands joined by &&, and ask a human to approve the plan again.",
};

/**
 * Signals that stop a run. On Windows only the console keys reach a handler (Ctrl-C: SIGINT,
 * Ctrl-Break: SIGBREAK); a kill from another process ends Node at once.
 */
const STOP_SIGNALS: NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];

/** `catenext run`: exit code 0 only for PASS, 1 for FAIL and errors, 128 + n for a signal. */
export async function taskRun(
  service: LocalService,
  taskId: string,
  opts: RunCliOptions,
): Promise<void> {
  const controller = new AbortController();
  let exitCode = 0;
  const onSignal = (signal: NodeJS.Signals) => {
    const code = 128 + constants.signals[signal];
    if (controller.signal.aborted) process.exit(code); // Asked twice: the runner kills its step.
    exitCode = code;
    console.error("\nStopping the running step...");
    controller.abort();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  try {
    if (!opts.json) console.error("Running checks. Ctrl-C stops them; the run can be resumed.");
    const report = await runTaskChecks(service, taskId, opts, controller.signal);
    if (opts.json) console.log(runReportJson(report));
    else printReport(report);
    if (report.status !== "PASS") process.exitCode = 1;
  } catch (error) {
    if (!(error instanceof LocalServiceError)) throw error;
    if (error.code === "aborted") {
      const resume_cmd = resumeCommand(taskId, opts);
      process.exitCode = exitCode || 1;
      if (opts.json) printError(error.code, error.message, { resume_cmd });
      else console.error(`Run stopped. Passed steps are saved. Resume: ${resume_cmd}`);
      return;
    }
    const next_action = NEXT_ACTION[error.code];
    if (opts.json || !next_action) throw error;
    throw new LocalServiceError(error.code, `${error.message}\n  ${next_action}`);
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  }
}

function printError(code: string, message: string, extra: Record<string, string> = {}): void {
  console.log(JSON.stringify({ error: { code, message: message.slice(0, 1000), ...extra } }));
}

/** With --json, stdout always holds one JSON value, also for errors. */
async function jsonErrors(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    process.exitCode = 1;
    if (error instanceof LocalServiceError) {
      const next_action = NEXT_ACTION[error.code];
      printError(error.code, error.message, next_action ? { next_action } : {});
    } else if (error instanceof PlanningInputError || error instanceof ConfigError) {
      printError("invalid_input", error.message);
    } else {
      printError("run_failed", (error as Error).message);
    }
  }
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function registerRunCommand(program: Command): void {
  program
    .command("run")
    .description("Run the checks of a task (scope, lint, build, verify_command) and record them")
    .argument("<task_id>")
    .option("--resume", "Continue the latest run; reuse steps that passed on identical code")
    .option("--full", "Also run the full test command from the project config")
    .option("--lease <id>", "Lease from claim; required while the task is claimed")
    .option(
      "--add-step <json>",
      'Add a step that later runs keep: {"id","kind":"command","command":"build|lint|test|test_scoped","files"?,"after"?} or {"id","kind":"file_exists","path","after"?} (repeatable; needs --lease)',
      collect,
    )
    .option(
      "--remove-step <id>",
      "Remove a step added with --add-step; the reviewer sees it (repeatable; needs --lease)",
      collect,
    )
    .option("--json", "JSON output (one line; errors too)")
    .action((taskId: string, opts: RunCliOptions) =>
      (opts.json ? jsonErrors : friendly)(async () => taskRun(await cliService(), taskId, opts)),
    );
}
