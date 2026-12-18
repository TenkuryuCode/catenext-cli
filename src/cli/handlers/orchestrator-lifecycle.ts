/**
 * Orchestrator-only task lifecycle on the CLI. Subagents never call Catenext: the orchestrator
 * marks a task `start`ed when it delegates the brief, then `record`s the subagent's report
 * (-> NEEDS_REVIEW), or `block`s / `reset`s it. Humans still approve with `review approve`.
 */
import {
  HANDOFF_LIMITS,
  type HandoffSummary,
  ManageTaskInput,
  ReviewInput,
} from "@catenext/shared";
import { hasAnsi, truncateVerifyOutput } from "../../core/log-truncator.js";
import type { LocalService } from "../../service/index.js";
import { git } from "./fallback-git.js";
import { PlanningInputError, prepare, readJsonInput } from "./planning-context.js";

export interface RecordOptions {
  commit?: string;
  branch?: string;
  base?: string;
  notes?: string;
  decision: string[];
  file: string[];
  verify?: string;
  pr?: string;
  prBase?: string;
  /** JSON file holding the full handoff_summary, or '-' for stdin. */
  handoff?: string;
  json?: boolean;
  pretty?: boolean;
  cwd?: string;
}

function formatJson(value: unknown, pretty?: boolean): string {
  return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

function normalizeVerify(verify: string | undefined): string | null {
  if (verify === undefined) return null;
  const max = HANDOFF_LIMITS.maxVerificationCommandLength;
  if (Buffer.byteLength(verify, "utf8") > max || hasAnsi(verify)) {
    return truncateVerifyOutput(verify, { maxBytes: max });
  }
  return verify;
}

/** Changed files for the recorded commit (or `base..commit`), from git. */
async function changedFiles(cwd: string, commit: string, base?: string): Promise<string[]> {
  const out = base
    ? await git(["diff", "--name-only", `${base}...${commit}`], cwd)
    : await git(["show", "--name-only", "--format=", commit], cwd);
  return (out ?? "").split(/\r?\n/).filter(Boolean);
}

/** Build a handoff from the subagent report flags plus git (explicit flags win). */
export async function buildRecordHandoff(opts: RecordOptions): Promise<HandoffSummary> {
  const cwd = opts.cwd ?? process.cwd();
  if (!opts.notes) {
    throw new PlanningInputError(
      "--notes required: summarize subagent report for the next task (or use --handoff <file.json>).",
    );
  }
  if ((opts.pr !== undefined || opts.prBase !== undefined) && (!opts.pr || !opts.prBase)) {
    throw new PlanningInputError("--pr and --pr-base must be provided together.");
  }
  const commitRef = opts.commit ?? "HEAD";
  const commit = await git(["rev-parse", "--verify", `${commitRef}^{commit}`], cwd);
  if (!commit) {
    throw new PlanningInputError(
      `Commit "${commitRef}" not found. Ask the subagent to commit first, then pass its SHA via --commit.`,
    );
  }
  const branch =
    opts.branch ??
    (opts.commit
      ? undefined
      : ((await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd)) ?? undefined));
  if (!branch || branch === "HEAD") {
    throw new PlanningInputError(
      "--branch is required when commit is not HEAD of the active branch.",
    );
  }
  const files = opts.file.length ? opts.file : await changedFiles(cwd, commit, opts.base);
  if (files.length > HANDOFF_LIMITS.maxFilesModified) {
    console.error(
      `! files_modified truncated from ${files.length} to ${HANDOFF_LIMITS.maxFilesModified} files.`,
    );
  }
  return {
    files_modified: files.slice(0, HANDOFF_LIMITS.maxFilesModified),
    key_decisions: opts.decision,
    verification_command: normalizeVerify(opts.verify),
    notes_for_next_agent: opts.notes,
    git_branch: branch,
    last_commit_hash: commit,
    ...(opts.pr && opts.prBase
      ? { pull_request: { url: opts.pr, base_branch: opts.prBase, head_sha: commit } }
      : {}),
  };
}

function printLifecycle(
  res: { task_id: string; status: string; persona: string | null; warnings?: string[] },
  line: string,
  json: boolean | undefined,
  pretty?: boolean,
) {
  if (json) return console.log(formatJson(res, pretty));
  for (const warning of res.warnings ?? []) console.error(`! ${warning}`);
  console.log(line);
}

export async function taskStart(
  service: LocalService,
  taskId: string,
  opts: { as?: string; json?: boolean; pretty?: boolean },
) {
  const body = prepare(
    ManageTaskInput,
    { action: "start", task_id: taskId, ...(opts.as ? { agent_alias: opts.as } : {}) },
    ["action", "task_id", "agent_alias"],
  );
  const res = await service.callTool("manage_task", body);
  const actor = res.persona ? `@${res.persona}` : "subagent";
  printLifecycle(
    res,
    `OK STARTED ${res.task_id} ${actor} | NEXT: run \`catenext task brief ${res.task_id}\` and send verbatim to ${actor}`,
    opts.json,
    opts.pretty,
  );
}

export async function taskRecord(service: LocalService, taskId: string, opts: RecordOptions) {
  const handoff = opts.handoff ? await readJsonInput(opts.handoff) : await buildRecordHandoff(opts);
  const body = prepare(
    ManageTaskInput,
    { action: "record", task_id: taskId, handoff_summary: handoff },
    ["action", "task_id", "git_branch", "last_commit_hash", "head_sha", "base_branch"],
  );
  const res = await service.callTool("manage_task", body);
  printLifecycle(
    res,
    `OK RECORDED ${res.task_id} (${res.status}) | NEXT: show APPROVAL NEEDED card from \`catenext brief\` to human`,
    opts.json,
    opts.pretty,
  );
}

export async function taskBlock(
  service: LocalService,
  taskId: string,
  opts: { category: string; reason: string; json?: boolean; pretty?: boolean },
) {
  const body = prepare(
    ManageTaskInput,
    { action: "block", task_id: taskId, category: opts.category, reason: opts.reason },
    ["action", "task_id", "category"],
  );
  const res = await service.callTool("manage_task", body);
  printLifecycle(
    res,
    `OK BLOCKED ${res.task_id} (${res.status}) | NEXT: run \`catenext unblock ${res.task_id}\` once resolved`,
    opts.json,
    opts.pretty,
  );
}

export async function taskReset(
  service: LocalService,
  taskId: string,
  opts: { json?: boolean; pretty?: boolean },
) {
  const body = prepare(ManageTaskInput, { action: "reset", task_id: taskId }, [
    "action",
    "task_id",
  ]);
  const res = await service.callTool("manage_task", body);
  printLifecycle(res, `OK RESET ${res.task_id} (${res.status})`, opts.json, opts.pretty);
}

export async function taskReview(
  service: LocalService,
  input: unknown,
  json: boolean,
  pretty = false,
) {
  const body = prepare(ReviewInput, input, ["action", "task_id", "head_sha"]);
  const result = await service.callTool("review_pull_request", { request: body });
  if (json) console.log(formatJson(result, pretty));
  else if ("reviews" in result) {
    if (!result.reviews.length) console.log("No PR handoffs awaiting review in this repo.");
    for (const item of result.reviews) {
      const target = item.review.url ?? `(local base: ${item.review.base_branch})`;
      console.log(`${item.task_id}  ${item.title}  ${target}`);
    }
  } else {
    console.log(`${result.title}  ${result.status} · ${result.review.stage}`);
    const target = result.review.url ?? `(local base: ${result.review.base_branch})`;
    console.log(`${target} @ ${result.review.head_sha}`);
    if (result.review_context_pack) {
      const pack = result.review_context_pack;
      const drift = pack.diff_meta.scope_drift
        ? ` · scope_drift=${pack.diff_meta.scope_drift.drift_detected ? "yes" : "no"}`
        : "";
      console.log(
        `Context pack: ${pack.diff_meta.total_files} file (+${pack.diff_meta.additions}/-${pack.diff_meta.deletions})${drift} · ${pack.byte_length}B${pack.truncated ? " (truncated)" : ""}`,
      );
    }
    if (result.warning) console.error(result.warning);
  }
  if ("warning" in result && result.warning) process.exitCode = 1;
}

/** Orchestrator: send a task back to revision or set its persona/role (manage_task). */
export async function taskManage(
  service: LocalService,
  input: unknown,
  json: boolean,
  approvalSnapshot?: string,
  pretty = false,
) {
  const body = prepare(ManageTaskInput, input, ["action", "task_id", "agent_alias", "role"]);
  const res = await service.callTool("manage_task", body, { approvalSnapshot });
  if (json) return console.log(formatJson(res, pretty));
  if (res.cleanup_warning) console.error(res.cleanup_warning);
  const owner = res.persona ? `@${res.persona}` : res.role ? `role ${res.role}` : "unassigned";
  if (body.action === "request_revision") {
    console.log(
      `OK REVISION ${res.task_id} (rev ${res.revision_count}, ${owner}) | NEXT: send \`catenext task brief ${res.task_id} --delta\` (or full brief) and \`catenext task start ${res.task_id}\``,
    );
    if (res.stale_task_ids.length > 0)
      console.log(`  ${res.stale_task_ids.length} downstream task(s) marked stale.`);
  } else if (body.action === "assign") {
    console.log(`OK ASSIGNED ${res.task_id} ${owner} (${res.status})`);
  } else {
    console.log(`OK ${res.task_id} (${res.status})`);
    if (body.action === "approve") console.log("  Approved locally; PR merge status not verified.");
  }
}
