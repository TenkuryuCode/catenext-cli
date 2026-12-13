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
  cwd?: string;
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
      "--notes wajib: ringkas laporan subagent untuk task berikutnya (atau pakai --handoff <file.json>).",
    );
  }
  if ((opts.pr !== undefined || opts.prBase !== undefined) && (!opts.pr || !opts.prBase)) {
    throw new PlanningInputError("--pr dan --pr-base harus diberikan bersama.");
  }
  const commitRef = opts.commit ?? "HEAD";
  const commit = await git(["rev-parse", "--verify", `${commitRef}^{commit}`], cwd);
  if (!commit) {
    throw new PlanningInputError(
      `Commit "${commitRef}" tidak ditemukan. Minta subagent commit dulu, lalu kirim SHA-nya lewat --commit.`,
    );
  }
  const branch =
    opts.branch ??
    (opts.commit
      ? undefined
      : ((await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd)) ?? undefined));
  if (!branch || branch === "HEAD") {
    throw new PlanningInputError("--branch wajib saat commit bukan HEAD dari branch aktif.");
  }
  const files = opts.file.length ? opts.file : await changedFiles(cwd, commit, opts.base);
  if (files.length > HANDOFF_LIMITS.maxFilesModified) {
    console.error(
      `! files_modified dipotong dari ${files.length} menjadi ${HANDOFF_LIMITS.maxFilesModified} file.`,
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
  message: string,
  json: boolean | undefined,
) {
  if (json) return console.log(JSON.stringify(res, null, 2));
  for (const warning of res.warnings ?? []) console.error(`! ${warning}`);
  console.log(`✓ ${message} (${res.task_id}: ${res.status}).`);
}

export async function taskStart(
  service: LocalService,
  taskId: string,
  opts: { as?: string; json?: boolean },
) {
  const body = prepare(
    ManageTaskInput,
    { action: "start", task_id: taskId, ...(opts.as ? { agent_alias: opts.as } : {}) },
    ["action", "task_id", "agent_alias"],
  );
  const res = await service.callTool("manage_task", body);
  printLifecycle(
    res,
    `Didelegasikan ke ${res.persona ? `@${res.persona}` : "subagent"}; kirim brief dari \`catenext task brief ${taskId}\``,
    opts.json,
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
    "Laporan subagent dicatat; tampilkan kartu APPROVAL NEEDED dari `catenext brief` ke manusia",
    opts.json,
  );
}

export async function taskBlock(
  service: LocalService,
  taskId: string,
  opts: { category: string; reason: string; json?: boolean },
) {
  const body = prepare(
    ManageTaskInput,
    { action: "block", task_id: taskId, category: opts.category, reason: opts.reason },
    ["action", "task_id", "category"],
  );
  const res = await service.callTool("manage_task", body);
  printLifecycle(
    res,
    "Task ditandai BLOCKED; setelah teratasi pakai `catenext unblock`",
    opts.json,
  );
}

export async function taskReset(service: LocalService, taskId: string, opts: { json?: boolean }) {
  const body = prepare(ManageTaskInput, { action: "reset", task_id: taskId }, [
    "action",
    "task_id",
  ]);
  const res = await service.callTool("manage_task", body);
  printLifecycle(res, "Delegasi dibatalkan; task kembali ke antrean", opts.json);
}

export async function taskReview(service: LocalService, input: unknown, json: boolean) {
  const body = prepare(ReviewInput, input, ["action", "task_id", "head_sha"]);
  const result = await service.callTool("review_pull_request", { request: body });
  if (json) console.log(JSON.stringify(result, null, 2));
  else if ("reviews" in result) {
    if (!result.reviews.length)
      console.log("Tidak ada handoff PR yang menunggu review di repo ini.");
    for (const item of result.reviews) {
      const target = item.review.url ?? `(lokal base: ${item.review.base_branch})`;
      console.log(`${item.task_id}  ${item.title}  ${target}`);
    }
  } else {
    console.log(`${result.title}  ${result.status} · ${result.review.stage}`);
    const target = result.review.url ?? `(lokal base: ${result.review.base_branch})`;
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
) {
  const body = prepare(ManageTaskInput, input, ["action", "task_id", "agent_alias", "role"]);
  const res = await service.callTool("manage_task", body, { approvalSnapshot });
  if (json) return console.log(JSON.stringify(res, null, 2));
  if (res.cleanup_warning) console.error(res.cleanup_warning);
  const owner = res.persona ? `@${res.persona}` : res.role ? `role ${res.role}` : "tanpa persona";
  if (body.action === "request_revision") {
    console.log(
      `✓ Task dipindah ke kolom Revisi (revisi ke-${res.revision_count}) untuk ${owner}.`,
    );
    console.log(
      "  Kirim ulang brief (`catenext task brief`) beserta feedback ke subagent, lalu `catenext task start`.",
    );
    if (res.stale_task_ids.length > 0)
      console.log(`  ${res.stale_task_ids.length} task hilir ditandai stale.`);
  } else if (body.action === "assign") {
    console.log(`✓ Penanggung jawab task: ${owner} (status ${res.status}).`);
  } else {
    console.log(`✓ Task ${res.task_id}: ${res.status}.`);
    if (body.action === "approve")
      console.log("  Persetujuan dicatat lokal; status merge PR tidak diverifikasi.");
  }
}
