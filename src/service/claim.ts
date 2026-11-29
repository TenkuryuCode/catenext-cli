import { randomUUID } from "node:crypto";
import { isReadVerifyPersona, type McpToolOutput } from "@catenext/shared";
import { allowsRepo, type LocalTask } from "../core/state.js";
import { assertDescends, assertRunCheckout, localCommit } from "../epic-run/git.js";
import { assertRunHealthy, readRun, runBranch, runPrefix } from "../epic-run/index.js";
import { type PreparedReviewResult, prepareReviewPullRequest } from "../review/workflow.js";
import { type ClaimContextSnapshot, snapshotClaimContext } from "./claim-context.js";
import { claimResponse } from "./claim-response.js";
import { graphRootDirs } from "./context.js";
import { advance, claimable, leaseEnd, leaseKey, returnClaim } from "./lease.js";
import { findPersona } from "./personas.js";
import { readyByDeps } from "./tasks.js";
import { fail, type Parsed, type WorkflowContext } from "./types.js";

function returnExpiredLease(wf: WorkflowContext, task: LocalTask): void {
  const expired = task.lease;
  if (!expired) return;
  const returnedStatus = returnClaim(task);
  wf.recordEvent({
    task_id: task.id,
    event: "lease_expired",
    actor: "system",
    note: expired.alias ? `expired lease (${expired.alias})` : "expired lease",
    detail: {
      from: "IN_PROGRESS",
      to: returnedStatus,
      repo: expired.repo,
      expired_at: expired.expiresAt,
    },
  });
}

export function reviewPullRequest(
  wf: WorkflowContext,
  { request }: Parsed<"review_pull_request">,
): PreparedReviewResult {
  return prepareReviewPullRequest(request, {
    project: wf.project,
    tasks: wf.tasks,
    repoRoot: wf.root,
    repo: wf.repo,
    overrides: wf.config.overrides,
    now: wf.now,
    iso: wf.iso,
    personaForAlias: (alias) => findPersona(wf.project, alias),
    dirty: wf.dirty,
    recordEvent: (event) => wf.recordEvent(event),
  });
}

export function claimTask(
  wf: WorkflowContext,
  input: Parsed<"claim_task">,
): {
  result: McpToolOutput<"claim_task">;
  context?: ClaimContextSnapshot;
} {
  const task =
    wf.tasks.get(input.task_id) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  const { worktree } = input;
  const rawRun = readRun(wf.db, wf.config.project_id, task.epicId);
  const run = rawRun?.status === "CLOSED" ? undefined : rawRun;
  if (run) {
    assertRunHealthy(run, wf.project, wf.db, wf.config.project_id);
    const branch = runBranch(task.epicId, task.id);
    if (run.plan.repo !== wf.repo) fail("wrong_repo", "Run belongs to another repo.");
    if (!worktree?.worktree_path || worktree.branch !== branch) {
      fail("run_worktree", `Claim in linked checkout on ${branch}.`);
    }
    assertRunCheckout(wf.root, runPrefix(task.epicId), branch, worktree.worktree_path);
    if (
      wf.project.tasks.filter(
        (other) => other.epicId === task.epicId && other.id !== task.id && other.lease,
      ).length >= 2
    ) {
      fail("run_capacity", "Two run tasks already hold leases.");
    }
    assertDescends(wf.root, run.plan.base_sha, localCommit(wf.root, branch));
  }
  const alias = input.agent_alias ?? wf.config.overrides?.default_agent_alias;
  const persona = alias ? findPersona(wf.project, alias) : undefined;
  const owner = task.persona ? findPersona(wf.project, task.persona) : undefined;
  // Lease expired boleh diambil alih; holder lama kehilangan hak lewat lease_id baru.
  if (task.lease && Date.parse(task.lease.expiresAt) <= wf.now) returnExpiredLease(wf, task);
  if (task.lease) {
    fail(
      task.lease.repo === wf.repo ? "already_claimed" : "task_locked",
      `Task sudah dipegang sesi lain sampai ${task.lease.expiresAt}. Tunggu lease habis atau minta orchestrator melepasnya.`,
      { lease_expires_at: task.lease.expiresAt },
    );
  }
  if (!claimable(task))
    fail(
      "task_not_claimable",
      `Task berstatus ${task.status}; hanya TODO atau REVISION_REQUESTED yang bisa diambil.`,
    );
  if (task.target && task.target !== wf.repo)
    fail("wrong_repo", `Task ini untuk repo "${task.target}".`);
  if (!readyByDeps(wf, task)) fail("dependencies_pending", "Dependensi task belum DONE.");
  if (owner && owner.alias !== persona?.alias)
    fail("persona_mismatch", `Gunakan persona "${owner.alias}" untuk claim task ini.`);
  if (
    !owner &&
    task.role &&
    (persona?.role ?? wf.config.overrides?.default_role) &&
    task.role !== (persona?.role ?? wf.config.overrides?.default_role)
  ) {
    fail("persona_mismatch", `Task ini untuk role "${task.role}".`);
  }
  if (!allowsRepo(owner ?? persona, wf.repo))
    fail("persona_repo_mismatch", `Persona tidak memegang repo "${wf.repo}".`);
  if (task.branch && (task.branch.repo !== wf.repo || task.branch.name !== worktree?.branch)) {
    fail(
      "reserved_branch",
      `Ambil kembali task di repo "${task.branch.repo}" pada branch "${task.branch.name}" dengan mode worktree.`,
    );
  }
  // Persona read/verify tidak menulis ke checkout, jadi boleh claim tanpa worktree
  // (juga di monorepo) dan tidak diblokir lease worktree aktif; lock `repo_busy` antar
  // claim tanpa worktree tetap berlaku.
  const actor = persona ?? owner;
  const readOnly = actor !== undefined && isReadVerifyPersona(actor);
  for (const other of wf.tasks.values()) {
    if (other.id === task.id) continue;
    if (other.lease?.repo === wf.repo && !worktree) {
      // Lease kedaluwarsa dibiarkan (handoff terlambat tetap sah) sampai claim baru
      // benar-benar membutuhkannya; saat itu dikembalikan dengan event lease_expired.
      if (Date.parse(other.lease.expiresAt) <= wf.now) {
        returnExpiredLease(wf, other);
        continue;
      }
      if (readOnly && other.lease.worktree) continue;
      fail("repo_busy", `Repo "${wf.repo}" masih memegang task aktif.`, { task_id: other.id });
    }
    if (worktree && other.lease?.worktree?.session === worktree.session_id)
      fail("session_busy", "Sesi worktree ini masih memegang task lain.");
    if (worktree && other.branch?.repo === wf.repo && other.branch.name === worktree.branch)
      fail("branch_busy", "Branch ini sudah direservasi oleh task lain.");
  }
  if (
    !worktree &&
    !readOnly &&
    (wf.config.layout === "monorepo" ||
      wf.project.tasks.some((row) => row.branch?.repo === wf.repo))
  ) {
    fail(
      "worktree_required",
      "Proyek monorepo atau repo dengan reservasi branch wajib claim dalam mode worktree.",
    );
  }
  const revision =
    task.status === "REVISION_REQUESTED"
      ? { review_feedback: task.feedback ?? "", previous_handoff: task.handoff ?? null }
      : undefined;
  const fromStatus = task.status;
  advance(task, "claim");
  const leaseId = randomUUID();
  const expiry = leaseEnd(wf.now);
  task.lease = {
    id: leaseKey(leaseId),
    repo: wf.repo,
    expiresAt: expiry,
    ...(alias ? { alias } : {}),
    ...(worktree
      ? {
          worktree: {
            session: worktree.session_id,
            ...(worktree.worktree_path ? { worktree_path: worktree.worktree_path } : {}),
            ...(worktree.base_branch ? { base_branch: worktree.base_branch } : {}),
          },
        }
      : {}),
  };
  if (worktree) {
    task.branch = {
      repo: wf.repo,
      name: worktree.branch,
      ...(worktree.worktree_path ? { worktree_path: worktree.worktree_path } : {}),
      ...(worktree.base_branch ? { base_branch: worktree.base_branch } : {}),
    };
  }
  wf.recordEvent({
    task_id: task.id,
    event: "claim",
    actor: persona?.alias ?? alias ?? wf.caller,
    note: worktree ? `branch=${worktree.branch}` : null,
    detail: {
      from: fromStatus,
      to: task.status,
      repo: wf.repo,
      ...(worktree ? { branch: worktree.branch, session: worktree.session_id } : {}),
    },
  });
  const context =
    input.include_context === true
      ? snapshotClaimContext({
          project: wf.project,
          task,
          db: wf.db,
          projectId: wf.config.project_id,
          graphRootDirs: () => graphRootDirs(wf),
        })
      : undefined;
  wf.dirty();
  const result = claimResponse({
    task,
    tasks: wf.tasks,
    persona,
    leaseId,
    expiry,
    compact: input.compact ?? true,
    revision,
  });
  return { result, context };
}
