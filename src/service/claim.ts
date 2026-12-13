import { randomUUID } from "node:crypto";
import {
  EPIC_BRANCH_PREFIX,
  epicIntegrationBranch,
  epicTaskBranch,
  type IsolationMode,
  isReadVerifyPersona,
  type McpToolOutput,
  resolveInplaceEpicBranch,
  resolveIsolationMode,
  resolveLeaseMs,
  resolveMaxParallel,
} from "@catenext/shared";
import { samePath, toPosix } from "../core/paths.js";
import { allowsRepo, type LocalTask } from "../core/state.js";
import { assertDescends, assertRunCheckout, localCommit } from "../epic-run/git.js";
import { assertRunHealthy, readRun, runBranch, runPrefix } from "../epic-run/index.js";
import { type PreparedReviewResult, prepareReviewPullRequest } from "../review/workflow.js";
import {
  type ClaimContextSnapshot,
  resolveClaimSeedPaths,
  snapshotClaimContext,
} from "./claim-context.js";
import { claimResponse } from "./claim-response.js";
import { detectInplaceVerifyConflict } from "./claim-worktree.js";
import { graphRootDirs } from "./context.js";
import {
  advance,
  claimable,
  isEpicLease,
  leaseEnd,
  leaseKey,
  recordedWorktreePath,
  returnClaim,
} from "./lease.js";
import { findPersona } from "./personas.js";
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
    leaseMs: resolveLeaseMs(wf.config),
    now: wf.now,
    iso: wf.iso,
    personaForAlias: (alias) => findPersona(wf.project, alias),
    dirty: wf.dirty,
    recordEvent: (event) => wf.recordEvent(event),
  });
}

type ClaimState = Pick<WorkflowContext, "config" | "db" | "now" | "project" | "repo" | "tasks">;
type ClaimInput = Parsed<"claim_task">;
type AttachedWorktree = NonNullable<ClaimInput["worktree"]>;

export interface EpicClaimPlan {
  epicId: string;
  branch: string;
  integrationBranch: string;
  reserved: boolean;
  reservedPath?: string;
  revision: number;
}

/** Trusted local metadata only; never accepted from the claim request schema. */
export interface PreparedEpicClaim {
  plan: EpicClaimPlan;
  worktree: NonNullable<McpToolOutput<"claim_task">["worktree"]>;
}

function claimActor(wf: ClaimState, task: LocalTask, input: ClaimInput) {
  const alias = input.agent_alias ?? wf.config.overrides?.default_agent_alias;
  const persona = alias ? findPersona(wf.project, alias) : undefined;
  const owner = task.persona ? findPersona(wf.project, task.persona) : undefined;
  const actor = persona ?? owner;
  return { alias, persona, owner, readOnly: actor !== undefined && isReadVerifyPersona(actor) };
}

function isReadOnlyLease(wf: ClaimState, task: LocalTask): boolean {
  const leasePersona = task.lease?.alias ? findPersona(wf.project, task.lease.alias) : undefined;
  const owner = task.persona ? findPersona(wf.project, task.persona) : undefined;
  const actor = leasePersona ?? owner;
  return actor !== undefined && isReadVerifyPersona(actor);
}

function normalizeScopePath(raw: string): string {
  const posix = toPosix(raw.trim()).replace(/\/+/g, "/");
  if (!posix) return "";
  if (posix === "." || /^(\.\/)+$/.test(posix)) return ".";
  const stripped = posix.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return stripped === "." ? "." : stripped;
}

function normalizeScopeFiles(files?: readonly string[]): string[] {
  if (!files || files.length === 0) return [];
  const normalized = new Set<string>();
  for (const file of files) {
    const clean = normalizeScopePath(file);
    if (clean) normalized.add(clean);
  }
  return [...normalized];
}

function scopePathsOverlap(a: string, b: string): boolean {
  if (a === "." || b === ".") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function findScopeOverlaps(left: readonly string[], right: readonly string[]): string[] {
  const overlaps = new Set<string>();
  for (const a of left) {
    for (const b of right) {
      if (scopePathsOverlap(a, b)) {
        overlaps.add(a.length >= b.length ? a : b);
      }
    }
  }
  return [...overlaps];
}

function assertInplaceParallelAllowed(
  wf: ClaimState,
  task: LocalTask,
  activeCoding: readonly LocalTask[],
): string[] {
  const firstActive = activeCoding[0];
  if (!firstActive) return [];
  const maxParallel = resolveMaxParallel(wf.config);
  if (activeCoding.length >= maxParallel) {
    fail(
      "repo_busy",
      `Repo "${wf.repo}" sudah mencapai batas paralel inplace (${maxParallel} task aktif).`,
      {
        task_id: firstActive.id,
        max_parallel: maxParallel,
        active_count: activeCoding.length,
      },
    );
  }
  if (resolveInplaceEpicBranch(wf.config)) {
    const diffEpic = activeCoding.find((other) => other.epicId !== task.epicId);
    if (diffEpic) {
      fail(
        "repo_busy",
        `Repo "${wf.repo}" sedang mengerjakan epic lain pada mode inplace (epic_branch aktif).`,
        {
          task_id: diffEpic.id,
          active_epic_id: diffEpic.epicId,
          task_epic_id: task.epicId,
        },
      );
    }
  }
  const taskScope = normalizeScopeFiles(task.scope_files);
  if (taskScope.length === 0) {
    fail(
      "repo_busy",
      `Repo "${wf.repo}" masih memegang task aktif; klaim paralel inplace mewajibkan scope_files non-kosong.`,
      { task_id: firstActive.id, reason: "missing_scope_files" },
    );
  }
  for (const other of activeCoding) {
    const otherScope = normalizeScopeFiles(other.scope_files);
    if (otherScope.length === 0) {
      fail(
        "repo_busy",
        `Repo "${wf.repo}" masih memegang task aktif tanpa scope_files (eksklusif).`,
        { task_id: other.id, reason: "active_task_missing_scope_files" },
      );
    }
    const overlaps = findScopeOverlaps(taskScope, otherScope);
    if (overlaps.length > 0) {
      fail(
        "scope_overlap",
        `Scope file task ini bentrok dengan task aktif (${other.id}): ${overlaps.join(", ")}.`,
        { task_id: other.id, overlaps },
      );
    }
  }
  const verifyConflict = detectInplaceVerifyConflict(task.verify_command, activeCoding);
  if (verifyConflict.severity === "hard") {
    fail(
      "verify_command_conflict",
      verifyConflict.reason ??
        "Parallel inplace verify_command conflict. Switch to isolation.mode: epic or run sequentially.",
      {
        task_id: verifyConflict.conflicting_task_id ?? firstActive.id,
        category: verifyConflict.category,
        command: verifyConflict.command,
      },
    );
  }
  return verifyConflict.warnings;
}

function assertClaimable(
  wf: ClaimState,
  task: LocalTask,
  { persona, owner }: ReturnType<typeof claimActor>,
): void {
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
  if (!task.dependencies.every((id) => wf.tasks.get(id)?.status === "DONE")) {
    fail("dependencies_pending", "Dependensi task belum DONE.");
  }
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
}

function assertEpicUnoccupied(wf: ClaimState, epicId: string, path?: string): void {
  for (const task of wf.tasks.values()) {
    if (!task.lease) continue;
    const existingPath = recordedWorktreePath(task);
    if (
      (isEpicLease(task) && task.epicId === epicId && task.lease.repo === wf.repo) ||
      (path && existingPath && samePath(path, existingPath))
    ) {
      fail("epic_busy", "Epic checkout has an unreleased lease. Release it before claiming.", {
        task_id: task.id,
        lease_expires_at: task.lease.expiresAt,
      });
    }
  }
}

export function planEpicClaim(wf: ClaimState, input: ClaimInput): EpicClaimPlan | undefined {
  const task =
    wf.tasks.get(input.task_id) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  if (isEpicLease(task)) {
    fail("epic_busy", "Epic checkout has an unreleased lease. Release it before claiming.", {
      task_id: task.id,
      lease_expires_at: task.lease?.expiresAt,
    });
  }
  if ((input.isolation ?? resolveIsolationMode(wf.config)) !== "epic") return;
  const run = readRun(wf.db, wf.config.project_id, task.epicId);
  if (run && run.status !== "CLOSED")
    fail("run_active", "Use task isolation for an active epic run.");
  const actor = claimActor(wf, task, input);
  const firstBranch = epicTaskBranch(task.epicId, task.id);
  if (actor.readOnly || (task.branch && !task.branch.name.startsWith(EPIC_BRANCH_PREFIX))) return;
  if (
    task.branch &&
    task.branch.name !== firstBranch &&
    (!task.branch.name.startsWith(`${firstBranch}-r`) ||
      !/^[1-9]\d*$/.test(task.branch.name.slice(firstBranch.length + 2)))
  ) {
    fail("reserved_branch", "Reserved branch is not a task branch for this epic.");
  }
  assertEpicUnoccupied(wf, task.epicId);
  assertClaimable(wf, task, actor);
  if (task.branch && task.branch.repo !== wf.repo) {
    fail("reserved_branch", `Task branch is reserved in repo "${task.branch.repo}".`);
  }
  const branch = task.branch?.name ?? epicTaskBranch(task.epicId, task.id, task.revision);
  if (input.worktree && input.worktree.branch !== branch) {
    fail("reserved_branch", `Use epic task branch "${branch}".`);
  }
  return {
    epicId: task.epicId,
    branch,
    integrationBranch: epicIntegrationBranch(task.epicId),
    reserved: Boolean(task.branch),
    ...(task.branch?.worktree_path ? { reservedPath: task.branch.worktree_path } : {}),
    revision: task.revision,
  };
}

export function sameEpicClaimPlan(a: EpicClaimPlan, b: EpicClaimPlan | undefined): boolean {
  return (
    !!b &&
    a.epicId === b.epicId &&
    a.branch === b.branch &&
    a.revision === b.revision &&
    a.reserved === b.reserved &&
    a.reservedPath === b.reservedPath
  );
}

export function assertEpicClaimWorktree(
  wf: ClaimState,
  taskId: string,
  worktree: AttachedWorktree,
): void {
  const task = wf.tasks.get(taskId) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  assertEpicUnoccupied(wf, task.epicId, worktree.worktree_path);
  for (const other of wf.tasks.values()) {
    if (other.id === taskId) continue;
    if (other.lease?.worktree?.session === worktree.session_id) {
      fail("session_busy", "Sesi worktree ini masih memegang task lain.");
    }
    if (other.branch?.repo === wf.repo && other.branch.name === worktree.branch) {
      fail("branch_busy", "Branch ini sudah direservasi oleh task lain.");
    }
  }
}

export interface InplaceEpicBranchPlan {
  epicId: string;
  branch: string;
}

/**
 * Validate whether an inplace coding claim is eligible for automatic epic branch checkout
 * without mutating state. Throws claim guard errors (`repo_busy`, `scope_overlap`,
 * `task_not_claimable`, etc.) before any Git checkout so rejected claims never switch branches.
 */
export function planInplaceEpicBranch(
  wf: ClaimState,
  input: ClaimInput,
): InplaceEpicBranchPlan | undefined {
  const isolation = input.isolation ?? resolveIsolationMode(wf.config);
  if (isolation !== "inplace" || !resolveInplaceEpicBranch(wf.config)) return;
  assertInplaceNoWorktree(isolation, input);
  const task =
    wf.tasks.get(input.task_id) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  if (isEpicLease(task)) {
    fail("epic_busy", "Epic checkout has an unreleased lease. Release it before claiming.", {
      task_id: task.id,
      lease_expires_at: task.lease?.expiresAt,
    });
  }
  const actor = claimActor(wf, task, input);
  if (actor.readOnly) return;
  const rawRun = readRun(wf.db, wf.config.project_id, task.epicId);
  const run = rawRun?.status === "CLOSED" ? undefined : rawRun;
  if (run) {
    assertRunHealthy(run, wf.project, wf.db, wf.config.project_id);
    if (run.plan.repo !== wf.repo) fail("wrong_repo", "Run belongs to another repo.");
    fail("run_worktree", `Claim in linked checkout on ${runBranch(task.epicId, task.id)}.`);
  }
  const effectiveTask =
    task.lease && Date.parse(task.lease.expiresAt) <= wf.now
      ? {
          ...task,
          lease: undefined,
          status: (task.revision > 0 ? "REVISION_REQUESTED" : "TODO") as LocalTask["status"],
        }
      : task;
  assertClaimable(wf, effectiveTask, actor);
  if (task.branch) {
    fail(
      "reserved_branch",
      `Ambil kembali task di repo "${task.branch.repo}" pada branch "${task.branch.name}" dengan mode worktree.`,
    );
  }
  const activeInplaceCoding: LocalTask[] = [];
  for (const other of wf.tasks.values()) {
    if (other.id === task.id) continue;
    if (other.lease?.repo === wf.repo) {
      if (!isEpicLease(other) && Date.parse(other.lease.expiresAt) <= wf.now) continue;
      if (other.lease.worktree) {
        fail("repo_busy", `Repo "${wf.repo}" masih memegang task aktif.`, { task_id: other.id });
      }
      if (isReadOnlyLease(wf, other)) continue;
      activeInplaceCoding.push(other);
    }
  }
  if (activeInplaceCoding.length > 0) {
    assertInplaceParallelAllowed(wf, task, activeInplaceCoding);
  }
  return {
    epicId: task.epicId,
    branch: epicIntegrationBranch(task.epicId),
  };
}

/** Reject worktree inputs/flags when resolved isolation mode is `inplace`. */
export function assertInplaceNoWorktree(
  isolation: IsolationMode,
  input: Pick<ClaimInput, "worktree" | "create_worktree">,
): void {
  if (isolation === "inplace" && (input.worktree || input.create_worktree)) {
    fail(
      "inplace_no_worktree",
      'Mode isolasi "inplace" (.catenext/config.yaml: isolation.mode: inplace) berjalan langsung di checkout root tanpa worktree; hapus parameter worktree / create_worktree.',
    );
  }
}

export function claimTask(
  wf: WorkflowContext,
  input: ClaimInput,
  prepared?: PreparedEpicClaim,
): {
  result: McpToolOutput<"claim_task">;
  context?: ClaimContextSnapshot;
} {
  const task =
    wf.tasks.get(input.task_id) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  const { worktree } = input;
  const isolation = input.isolation ?? resolveIsolationMode(wf.config);
  assertInplaceNoWorktree(isolation, input);
  const plan = planEpicClaim(wf, input);
  if (prepared) {
    if (!sameEpicClaimPlan(prepared.plan, plan) || !worktree) {
      fail("worktree_changed", "Epic task reservation changed during checkout setup.");
    }
    assertEpicClaimWorktree(wf, task.id, worktree);
  } else if (plan || worktree?.branch.startsWith(EPIC_BRANCH_PREFIX)) {
    fail("reserved_branch", "Epic task branches require service-managed epic checkout setup.");
  }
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
  const actor = claimActor(wf, task, input);
  const { alias, persona, readOnly } = actor;
  // Expired legacy leases may be replaced. Epic leases must be explicitly released.
  if (task.lease && Date.parse(task.lease.expiresAt) <= wf.now) returnExpiredLease(wf, task);
  assertClaimable(wf, task, actor);
  if (task.branch && (task.branch.repo !== wf.repo || task.branch.name !== worktree?.branch)) {
    fail(
      "reserved_branch",
      `Ambil kembali task di repo "${task.branch.repo}" pada branch "${task.branch.name}" dengan mode worktree.`,
    );
  }
  const activeInplaceCoding: LocalTask[] = [];
  for (const other of wf.tasks.values()) {
    if (other.id === task.id) continue;
    if (other.lease?.repo === wf.repo && !worktree) {
      if (!isEpicLease(other) && Date.parse(other.lease.expiresAt) <= wf.now) {
        returnExpiredLease(wf, other);
        continue;
      }
      if (readOnly && other.lease.worktree) continue;
      if (isolation === "inplace") {
        if (other.lease.worktree) {
          fail("repo_busy", `Repo "${wf.repo}" masih memegang task aktif.`, { task_id: other.id });
        }
        const otherReadOnly = isReadOnlyLease(wf, other);
        if (readOnly) {
          if (otherReadOnly) {
            fail("repo_busy", `Repo "${wf.repo}" masih memegang task aktif.`, {
              task_id: other.id,
            });
          }
          continue;
        }
        if (otherReadOnly) continue;
        activeInplaceCoding.push(other);
        continue;
      }
      fail("repo_busy", `Repo "${wf.repo}" masih memegang task aktif.`, { task_id: other.id });
    }
    if (worktree && other.lease?.worktree?.session === worktree.session_id)
      fail("session_busy", "Sesi worktree ini masih memegang task lain.");
    if (worktree && other.branch?.repo === wf.repo && other.branch.name === worktree.branch)
      fail("branch_busy", "Branch ini sudah direservasi oleh task lain.");
  }
  let inplaceVerifyWarnings: string[] = [];
  if (!readOnly && isolation === "inplace" && activeInplaceCoding.length > 0) {
    inplaceVerifyWarnings = assertInplaceParallelAllowed(wf, task, activeInplaceCoding);
  }
  if (
    !worktree &&
    !readOnly &&
    isolation !== "inplace" &&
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
  const expiry = leaseEnd(wf.now, resolveLeaseMs(wf.config));
  task.lease = {
    id: leaseKey(leaseId),
    repo: wf.repo,
    expiresAt: expiry,
    ...(alias ? { alias } : {}),
    ...(worktree
      ? {
          worktree: {
            session: worktree.session_id,
            ...(prepared
              ? {
                  kind: "epic" as const,
                  epic_id: prepared.plan.epicId,
                  integration_branch: prepared.plan.integrationBranch,
                }
              : {}),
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
  const checkoutDir = worktree?.worktree_path ?? prepared?.worktree.path;
  const shouldIncludeContext =
    input.include_context === false
      ? false
      : input.include_context === true ||
        input.compact !== false ||
        Boolean(task.scope_files?.length) ||
        resolveClaimSeedPaths({
          db: wf.db,
          projectId: wf.config.project_id,
          task,
          tasks: wf.tasks,
        }).length > 0;
  const context = shouldIncludeContext
    ? snapshotClaimContext({
        project: wf.project,
        task,
        tasks: wf.tasks,
        db: wf.db,
        projectId: wf.config.project_id,
        graphRootDirs: () => graphRootDirs(wf, checkoutDir),
        repoContext: wf.config.project_context,
        personaAlias: (actor.persona ?? actor.owner)?.alias,
      })
    : undefined;
  wf.dirty();
  const warnings: string[] = [];
  if (!readOnly && isolation === "inplace" && activeInplaceCoding.length > 0) {
    warnings.push(
      `Parallel inplace claim (${activeInplaceCoding.length + 1}/${resolveMaxParallel(wf.config)}): stay within scope_files.`,
      ...inplaceVerifyWarnings,
    );
  }
  const result = claimResponse({
    task,
    tasks: wf.tasks,
    persona,
    leaseId,
    expiry,
    compact: input.compact ?? true,
    revision,
    warnings,
    readOnly,
  });
  return { result: prepared ? { ...result, worktree: prepared.worktree } : result, context };
}
