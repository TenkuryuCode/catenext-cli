import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  CompleteHandoffInput,
  estimateHandoffTokens,
  HANDOFF_LIMITS,
  type HandoffSummary,
  ManageTaskInput,
  ReportBlockerInput,
  ReviewInput,
} from "@catenext/shared";
import { LocalServiceError } from "../../core/errors.js";
import { hasAnsi, truncateVerifyOutput } from "../../core/log-truncator.js";
import { samePath } from "../../core/paths.js";
import { LocalStore } from "../../db/store.js";
import {
  findLatestPassingTaskRun,
  listTaskRunFailures,
  listTaskRuns,
  type TaskRun,
} from "../../db/task-run-store.js";
import type { LocalService } from "../../service/index.js";
import {
  DEFAULT_RUNS_DIR,
  planTaskRun,
  RUNS_DIR_ENV,
  type TaskRunOptions,
  type TaskRunWarning,
} from "../../task-run/index.js";
import { earlierFailuresWarning } from "../../task-run/runner.js";
import { type GitState, git, readGitState } from "./fallback-git.js";
import { PlanningInputError, prepare, readJsonInput } from "./planning-context.js";

export interface DoneOptions {
  notes?: string;
  decision: string[];
  file: string[];
  verify?: string;
  pr?: string;
  base?: string;
  lease?: string;
  /** File JSON berisi handoff_summary lengkap, atau '-' untuk stdin. */
  handoff?: string;
  json?: boolean;
  cwd?: string;
}

function normalizeVerifyFlag(verify: string | undefined): string | null {
  if (verify === undefined) return null;
  const rawBytes = Buffer.byteLength(verify, "utf8");
  if (rawBytes > HANDOFF_LIMITS.maxVerificationCommandLength) {
    const truncated = truncateVerifyOutput(verify, {
      maxBytes: HANDOFF_LIMITS.maxVerificationCommandLength,
    });
    console.error(
      `! Peringatan: verification_command dipotong dari ${rawBytes}B menjadi ${Buffer.byteLength(truncated, "utf8")}B.`,
    );
    return truncated;
  }
  if (hasAnsi(verify)) {
    return truncateVerifyOutput(verify, {
      maxBytes: HANDOFF_LIMITS.maxVerificationCommandLength,
    });
  }
  return verify;
}

/** Susun handoff dari flag + git lokal. Flag eksplisit selalu menang atas deteksi git. */
export function buildHandoff(opts: DoneOptions, gitState: GitState): Partial<HandoffSummary> {
  if (!opts.notes) {
    throw new PlanningInputError(
      "--notes wajib: tulis ringkasan untuk agen berikutnya (atau pakai --handoff <file.json>).",
    );
  }
  if (!gitState.branch || !gitState.commit) {
    throw new PlanningInputError(
      "Tidak bisa membaca branch/commit git. Jalankan di dalam repo git dan commit pekerjaan Anda dulu.",
    );
  }
  if ((opts.pr !== undefined || opts.base !== undefined) && (!opts.pr || !opts.base)) {
    throw new PlanningInputError("--pr dan --base opsional, tetapi harus diberikan bersama.");
  }
  const files = opts.file.length ? opts.file : gitState.changedFiles;
  if (files.length > HANDOFF_LIMITS.maxFilesModified) {
    console.error(
      `! Peringatan: files_modified dipotong dari ${files.length} menjadi ${HANDOFF_LIMITS.maxFilesModified} file.`,
    );
  }
  return {
    files_modified: files.slice(0, HANDOFF_LIMITS.maxFilesModified),
    key_decisions: opts.decision,
    verification_command: normalizeVerifyFlag(opts.verify),
    notes_for_next_agent: opts.notes,
    git_branch: gitState.branch,
    last_commit_hash: gitState.commit,
    ...(opts.pr && opts.base
      ? { pull_request: { url: opts.pr, base_branch: opts.base, head_sha: gitState.commit } }
      : {}),
  };
}

async function resolveDoneGitCwd(
  service: LocalService,
  taskId: string,
  cwd: string = process.cwd(),
): Promise<string> {
  try {
    const wtStatus = await service.callTool("worktree_status", {});
    const activeWt = wtStatus.worktrees.find((w) => w.lease?.task_id === taskId && !w.prunable);
    if (!activeWt?.path) return cwd;
    const rawTop = await git(["rev-parse", "--show-toplevel"], cwd);
    const currentTop = rawTop ? await realpath(rawTop) : await realpath(cwd);
    const wtReal = await realpath(activeWt.path);
    if (currentTop === wtReal) return cwd;
    const mainWt = wtStatus.worktrees[0]?.path ? await realpath(wtStatus.worktrees[0].path) : null;
    if (mainWt && currentTop === mainWt) {
      return activeWt.path;
    }
  } catch {
    // Best-effort fallback to cwd if worktree_status or path resolution fails.
  }
  return cwd;
}

/**
 * Run options shared by `catenext run` and the evidence lookup of `catenext done`. `root` is the
 * project root inside the checkout of the task (its worktree when it has one). Logs always go to
 * the primary checkout, so they never make a task worktree dirty and outlive its removal.
 */
export async function taskRunOptions(
  service: LocalService,
  taskId: string,
  cwd?: string,
): Promise<TaskRunOptions> {
  const primary = service.getRepoRoot();
  const config = service.getConfig();
  return {
    store: new LocalStore(service.stateFile),
    projectId: config.project_id,
    taskId,
    root: await projectRootAt(primary, await resolveDoneGitCwd(service, taskId, cwd)),
    config,
    env: {
      ...process.env,
      [RUNS_DIR_ENV]: resolve(primary, process.env[RUNS_DIR_ENV]?.trim() || DEFAULT_RUNS_DIR),
    },
  };
}

/** The project can be a subfolder of the repository: map it into the checkout containing `cwd`. */
async function projectRootAt(primary: string, cwd: string): Promise<string> {
  const describe = async (dir: string) => {
    const top = await git(["rev-parse", "--show-toplevel"], dir);
    const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir);
    return top && common ? { top: await realpath(top), common } : null;
  };
  const [main, current] = [await describe(primary), await describe(cwd)];
  if (!main || !current || !samePath(main.common, current.common)) return primary;
  const root = join(current.top, relative(main.top, await realpath(primary)));
  if (!existsSync(root)) {
    throw new LocalServiceError("worktree_changed", "The project is missing in the task checkout.");
  }
  return root;
}

interface RunEvidence {
  run: TaskRun;
  /** Earlier failures, removed agent steps and changed, deleted or weakened tests. */
  warnings: TaskRunWarning[];
}

/** Latest run that fully passed on the current code with the current plan, or why there is none. */
async function findRunEvidence(
  service: LocalService,
  taskId: string,
  cwd: string,
): Promise<RunEvidence | string> {
  try {
    const options = await taskRunOptions(service, taskId, cwd);
    const { store, projectId } = options;
    const any = await store.query((db) => listTaskRuns(db, projectId, taskId, { limit: 1 }));
    if (!any.length) return "this task has no recorded run";
    let plan = await planTaskRun(options);
    const { run, failures } = await store.query((db) => ({
      run: findLatestPassingTaskRun(db, projectId, taskId, plan.code_fingerprint),
      failures: listTaskRunFailures(db, projectId, taskId, plan.code_fingerprint),
    }));
    if (!run) {
      const failure = failures.at(-1);
      return failure
        ? `step "${failure.step_id}" of run ${failure.run_id} failed on the current code and no run passed completely since; fix the cause and run the checks again`
        : "no run passed completely on the current code";
    }
    if (!run.steps.some(({ kind }) => kind === "command")) {
      return "the last passing run executed no command";
    }
    const hasTest = (steps: readonly { step_id: string }[]) =>
      steps.some(({ step_id }) => step_id === "test");
    if (hasTest(run.steps) && !hasTest(plan.steps)) {
      plan = await planTaskRun({ ...options, full: true });
    }
    // The plan has the default steps and the current agent steps, so a run from before an agent
    // step was added, replaced or removed does not count.
    const { steps } = run;
    const same =
      plan.code_fingerprint === run.code_fingerprint &&
      steps.length === plan.steps.length &&
      plan.steps.every(
        ({ step_id, spec_hash, origin }, i) =>
          steps[i]?.step_id === step_id &&
          steps[i]?.origin === (origin ?? "default") &&
          steps[i]?.spec_hash === (spec_hash ?? null),
      );
    if (!same) return "the checks of this task changed since the last passing run";
    const forReviewer = (kind: string) =>
      kind.startsWith("test_") || kind === "agent_steps_removed";
    // Most important first: a long evidence line is cut at the end.
    return {
      run,
      warnings: [
        ...earlierFailuresWarning(failures),
        ...plan.warnings.filter(({ kind }) => forReviewer(kind)),
      ],
    };
  } catch (error) {
    return `recorded runs cannot be checked: ${(error as Error).message}`;
  }
}

/** One line that says what ran, at most as long as `verification_command` allows. */
export function describeRunEvidence({ run, warnings }: RunEvidence, uncommitted: number): string {
  const reused = run.steps.filter(({ status }) => status === "SKIPPED").length;
  const head = `catenext run ${run.run_id} checks: ${run.steps.length} passed${reused ? ` (${reused} reused from an earlier pass on the same code)` : ""}, 0 failed: `;
  const tail = [
    uncommitted ? ` Included ${uncommitted} uncommitted path(s).` : "",
    warnings.length ? ` Warnings: ${warnings.map(({ message }) => message).join("; ")}.` : "",
  ].join("");
  const names = run.steps.map(({ step_id, status, origin }) => {
    const marks = [
      ...(origin === "agent" ? ["added by agent"] : []),
      ...(status === "SKIPPED" ? ["reused"] : []),
    ];
    return `${step_id}${marks.length ? ` (${marks.join(", ")})` : ""}`;
  });
  const max = HANDOFF_LIMITS.maxVerificationCommandLength;
  for (let shown = names.length; shown >= 0; shown -= 1) {
    const hidden = names.length - shown;
    const list = [...names.slice(0, shown), ...(hidden ? [`+${hidden} more`] : [])].join(", ");
    const text = `${head}${list}.${tail}`;
    if (text.length <= max) return text;
  }
  return `${head}${names.length}.${tail}`.slice(0, max);
}

/** Add the evidence, and the names of affected test files when there is room, to a handoff. */
export function attachRunEvidence(
  handoff: Partial<HandoffSummary>,
  evidence: RunEvidence,
  uncommitted: number,
): Partial<HandoffSummary> | null {
  const verified = {
    ...handoff,
    verification_command: describeRunEvidence(evidence, uncommitted),
  } as HandoffSummary;
  const fits = (summary: HandoffSummary) =>
    estimateHandoffTokens(summary) <= HANDOFF_LIMITS.maxTokens;
  if (!fits(verified)) return null;
  const details = evidence.warnings
    .map(({ message, files = [] }) => (files.length ? `${message}: ${files.join(", ")}` : message))
    .join("; ")
    .replaceAll("`", "'");
  if (!details) return verified;
  const prefix = `${verified.notes_for_next_agent}\nRun warnings: `;
  for (let room = HANDOFF_LIMITS.maxNotesLength - prefix.length; room >= 40; room -= 40) {
    const text = details.length <= room ? details : `${details.slice(0, room - 3)}...`;
    const noted = { ...verified, notes_for_next_agent: prefix + text };
    if (fits(noted)) return noted;
  }
  return verified;
}

/** Without --verify: use a matching run as evidence, else explain on stderr and change nothing. */
async function withRunEvidence(
  service: LocalService,
  taskId: string,
  cwd: string,
  handoff: Partial<HandoffSummary>,
  gitState: GitState,
): Promise<Partial<HandoffSummary>> {
  const evidence = await findRunEvidence(service, taskId, cwd);
  const uncommitted = (gitState.dirtyFiles ?? []).filter(
    (path) => !/(?:^|\/)\.catenext\/(?:$|runs|catenext\.sqlite)/.test(path),
  ).length;
  const attached =
    typeof evidence === "string" ? null : attachRunEvidence(handoff, evidence, uncommitted);
  if (attached) {
    console.error(`Verification evidence: ${attached.verification_command}`);
    return attached;
  }
  const reason = typeof evidence === "string" ? evidence : "the handoff is too long to add it";
  console.error(
    `! No run to use as verification evidence: ${reason}. Run \`catenext run ${taskId} --lease <lease_id>\` before \`catenext done\`, or pass --verify.`,
  );
  return handoff;
}

export async function taskDone(service: LocalService, taskId: string, opts: DoneOptions) {
  if (opts.handoff && (opts.pr !== undefined || opts.base !== undefined)) {
    throw new PlanningInputError(
      "Sertakan metadata PR di JSON handoff, bukan lewat --pr atau --base bersamaan dengan --handoff.",
    );
  }
  const gitCwd = await resolveDoneGitCwd(service, taskId, opts.cwd);
  const gitState = await readGitState(gitCwd);
  if (gitState.dirtyFiles?.length) {
    const preview = gitState.dirtyFiles.slice(0, 5).join(", ");
    const more =
      gitState.dirtyFiles.length > 5 ? ` (+${gitState.dirtyFiles.length - 5} lainnya)` : "";
    console.error(
      `! Peringatan: ada ${gitState.dirtyFiles.length} perubahan belum di-commit (${preview}${more}). ` +
        `Commit pekerjaan Anda agar last_commit_hash (${gitState.commit ?? "HEAD"}) mencakup seluruh perubahan.`,
    );
  }
  const rawSummary = opts.handoff
    ? await readJsonInput(opts.handoff)
    : opts.verify === undefined
      ? await withRunEvidence(service, taskId, gitCwd, buildHandoff(opts, gitState), gitState)
      : buildHandoff(opts, gitState);
  const summary =
    opts.handoff &&
    rawSummary &&
    typeof rawSummary === "object" &&
    !Array.isArray(rawSummary) &&
    typeof (rawSummary as Record<string, unknown>).verification_command === "string"
      ? {
          ...(rawSummary as Record<string, unknown>),
          verification_command: normalizeVerifyFlag(
            (rawSummary as Record<string, unknown>).verification_command as string,
          ),
        }
      : rawSummary;
  const body = prepare(
    CompleteHandoffInput,
    { task_id: taskId, handoff_summary: summary, lease_id: opts.lease },
    ["task_id", "last_commit_hash", "head_sha", "lease_id"],
  );
  const res = await service.callTool("complete_handoff", body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  console.log(
    "✓ Handoff disimpan (NEEDS_REVIEW). Tinjau lalu catat keputusan dengan `catenext review`.",
  );
  console.log(`  ${res.next_step_hint}`);
  for (const warning of res.warnings ?? []) {
    console.error(`! ${warning}`);
  }
}

export async function taskBlock(
  service: LocalService,
  taskId: string,
  opts: { category: string; reason: string; json?: boolean; lease?: string },
) {
  const body = prepare(
    ReportBlockerInput,
    { task_id: taskId, category: opts.category, reason: opts.reason, lease_id: opts.lease },
    ["task_id", "category", "lease_id"],
  );
  const res = await service.callTool("report_blocker", body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  console.log(
    "✓ Task ditandai BLOCKED dan lock dilepas. Setelah hambatan teratasi, gunakan `catenext unblock`.",
  );
}

export async function taskReview(service: LocalService, input: unknown, json: boolean) {
  const body = prepare(ReviewInput, input, [
    "action",
    "task_id",
    "lease_id",
    "head_sha",
    "decision",
    "agent_alias",
  ]);
  const result = await service.callTool("review_pull_request", { request: body });
  if (json) console.log(JSON.stringify(result, null, 2));
  else if ("reviews" in result) {
    if (!result.reviews.length) console.log("Belum ada PR yang bisa Anda review di repo ini.");
    for (const item of result.reviews) {
      const target = item.review.url ?? `(lokal base: ${item.review.base_branch})`;
      console.log(`${item.task_id}  ${item.title}  ${target}`);
    }
  } else {
    console.log(`${result.title}  ${result.status} · ${result.review.stage}`);
    const target = result.review.url ?? `(lokal base: ${result.review.base_branch})`;
    console.log(`${target} @ ${result.review.head_sha}`);
    if (result.lease_id)
      console.log(`Lease review: ${result.lease_id} (sampai ${result.lease_expires_at})`);
    if (result.notes_for_next_agent) console.log(result.notes_for_next_agent);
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

export interface ReviewTestScopedCliOptions {
  sha?: string;
  base?: string;
  cmd?: string[];
  setup?: boolean;
  timeout?: number;
  keep?: boolean;
  json?: boolean;
}

function splitCommandTokens(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        current += raw[i + 1] as string;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) out.push(current);
  return out;
}

function normalizeCmdArgv(cmd?: readonly string[]): string[] | undefined {
  if (!cmd?.length) return undefined;
  if (cmd.length === 1 && /\s/.test(cmd[0] ?? "") && !existsSync(cmd[0] ?? "")) {
    const parts = splitCommandTokens((cmd[0] ?? "").trim());
    return parts.length ? parts : undefined;
  }
  return [...cmd];
}

/** Orchestrator: jalankan test_scoped di SHA handoff pada worktree bersih dan tampilkan kartu approval. */
export async function taskReviewTestScoped(
  service: LocalService,
  taskId: string,
  opts: ReviewTestScopedCliOptions = {},
) {
  const cmd = normalizeCmdArgv(opts.cmd);
  const report = await service.reviewTestScoped(taskId, {
    ...(opts.sha !== undefined ? { sha: opts.sha } : {}),
    ...(opts.base !== undefined ? { base: opts.base } : {}),
    ...(cmd ? { cmd } : {}),
    ...(opts.setup !== undefined ? { setup: opts.setup } : {}),
    ...(opts.timeout !== undefined ? { timeoutS: opts.timeout } : {}),
    ...(opts.keep !== undefined ? { keep: opts.keep } : {}),
  });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(report.approval_card.join("\n"));
  }
  if (!report.result.test.ok) process.exitCode = 1;
  return report;
}

/** Orchestrator: kembalikan task ke kolom Revisi atau tetapkan persona/role (manage_task). */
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
      res.persona
        ? `  Delegasikan ke subagent ${res.persona}; ia akan mengambilnya lewat claim_task.`
        : "  Subagent dengan role yang cocok dapat mengambilnya lewat claim_task.",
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
