import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { devNull } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  type ApprovalCardOutcome,
  EPIC_BRANCH_PREFIX,
  epicIntegrationBranch,
  epicTaskBranch,
  type HandoffSummary,
  type McpToolOutput,
  type Persona,
  type RuntimeContext,
  type TaskSummary,
} from "@catenext/shared";
import { type ApprovalAction, ApprovalSnapshotSchema } from "../core/approval-policy.js";
import { resolveBin } from "../core/bin-resolve.js";
import { isMissingFile } from "../core/config.js";
import { isWithin, samePath, toPosix } from "../core/paths.js";
import { allowsRepo, type LocalTask } from "../core/state.js";
import { acceptedReview, assertRunHealthy, readRun } from "../epic-run/index.js";
import { computeCommitSymbolDiff } from "../graph/symbol-diff.js";
import { archiveDoneEpicsInProject, filterVisibleTasks } from "../retention/index.js";
import { reviseTask } from "../review/workflow.js";
import { readManagedCheckout } from "../worktrees/create.js";
import {
  EPIC_CREATION_GUARD,
  lastApprovedIntegrationSha,
  prepareEpicIntegration,
} from "../worktrees/epic.js";
import { gitDir, readGitWorktreeRegistrations } from "../worktrees/git-parsers.js";
import { approvalSnapshot } from "./brief.js";
import {
  advance,
  claimable,
  recordedWorktreePath,
  returnClaim,
  staleLeaseReasons,
} from "./lease.js";
import { findPersona, personaFor } from "./personas.js";
import { fail, type Parsed, type WorkflowContext } from "./types.js";

export function readyByDeps(wf: WorkflowContext, task: LocalTask): boolean {
  return claimable(task) && task.dependencies.every((id) => wf.tasks.get(id)?.status === "DONE");
}

export function readyTasks(
  wf: WorkflowContext,
  input: { agent_alias?: string | undefined; role?: string | undefined },
  limit: number,
): LocalTask[] {
  const alias = input.agent_alias ?? wf.config.overrides?.default_agent_alias;
  const persona = alias ? findPersona(wf.project, alias) : undefined;
  const role = input.role ?? persona?.role ?? wf.config.overrides?.default_role;
  if (!allowsRepo(persona, wf.repo)) return [];
  const activeTasks = filterVisibleTasks(wf.project.tasks, wf.project.epics, false);
  return activeTasks
    .filter(
      (task) =>
        readyByDeps(wf, task) &&
        (!task.target || task.target === wf.repo) &&
        (!task.branch || task.branch.repo === wf.repo) &&
        (task.persona ? task.persona === alias : !role || !task.role || task.role === role),
    )
    .sort(
      (a, b) =>
        Number(b.status === "REVISION_REQUESTED") - Number(a.status === "REVISION_REQUESTED"),
    )
    .slice(0, limit);
}

export function taskSummary(task: LocalTask): TaskSummary {
  return {
    id: task.id,
    title: task.title,
    depends_on: task.dependencies,
    ...(task.role ? { role: task.role } : {}),
    ...(task.target ? { target_repo: task.target } : {}),
    ...(task.persona ? { persona: task.persona } : {}),
    ...(task.status === "REVISION_REQUESTED" ? { revision: true } : {}),
  };
}

export function assignOwner(
  task: LocalTask,
  persona: Persona | undefined,
  role: string | null,
): void {
  if (persona && task.target && !allowsRepo(persona, task.target)) {
    fail(
      "persona_repo_mismatch",
      `Persona "${persona.alias}" tidak memegang repo "${task.target}".`,
    );
  }
  task.persona = persona?.alias ?? null;
  task.role = persona?.role ?? role;
  if (!task.target && persona?.repos.length === 1) task.target = persona.repos[0] ?? null;
}

export function createTasks(
  wf: WorkflowContext,
  input: Parsed<"create_tasks">,
): McpToolOutput<"create_tasks"> {
  if (!wf.project.epics.some((epic) => epic.id === input.epic_id && !epic.archived_at))
    fail("not_found", "Epic tidak ditemukan di proyek ini.");
  const ids = new Map(input.tasks.map((task) => [task.ref, randomUUID()]));
  let position = (wf.project.tasks.at(-1)?.position ?? -1) + 1;
  const maxScopeFiles = wf.config.overrides?.max_scope_files;
  const warnings: string[] = [];
  const created = input.tasks.map((item) => {
    if (!item.scope_files || item.scope_files.length === 0) {
      warnings.push(
        `Task "${item.ref}" omits scope_files; set target files for focused execution.`,
      );
    } else if (typeof maxScopeFiles === "number" && item.scope_files.length > maxScopeFiles) {
      warnings.push(
        `Task "${item.ref}" has ${item.scope_files.length} scope_files (> overrides.max_scope_files=${maxScopeFiles}); slice into smaller tasks.`,
      );
    }
    const task_id = ids.get(item.ref) ?? fail("invalid_input", "Ref task tidak ditemukan.");
    const dependencies = [
      ...new Set(
        item.depends_on.map((dep) => {
          const id = ids.get(dep);
          if (id) return id;
          if (!wf.tasks.has(dep))
            fail("dependency_not_found", "UUID dependensi tidak ditemukan di proyek ini.");
          return dep;
        }),
      ),
    ];
    const target = item.target_repo ?? null;
    const role = item.role ?? null;
    const persona = item.persona
      ? findPersona(wf.project, item.persona)
      : personaFor(wf.project, role, target);
    const task: LocalTask = {
      id: task_id,
      epicId: input.epic_id,
      title: item.title,
      instruction: item.prompt_instruction,
      status: "DRAFT",
      dependencies,
      target,
      role,
      persona: null,
      position: position++,
      requiresApproval: item.requires_approval,
      stale: false,
      revision: 0,
      ...(item.scope_files !== undefined ? { scope_files: item.scope_files } : {}),
      ...(item.verify_command !== undefined ? { verify_command: item.verify_command } : {}),
      ...(item.doc_refs !== undefined ? { doc_refs: item.doc_refs } : {}),
    };
    assignOwner(task, persona, role);
    wf.project.tasks.push(task);
    return { ref: item.ref, task_id, status: "DRAFT" as const };
  });
  wf.dirty();
  return { created, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** Only persisted epic reservations enter Git integration, including explicit claim overrides. */
async function integrateHandoff(wf: WorkflowContext, task: LocalTask) {
  const branch = task.branch;
  if (!branch?.name.startsWith(EPIC_BRANCH_PREFIX)) return;
  if (task.status !== "NEEDS_REVIEW" || task.lease || task.stale) {
    fail("invalid_transition", "Epic approval requires a current handoff without a lease.");
  }
  const origin = epicTaskBranch(task.epicId, task.id);
  const integration = epicIntegrationBranch(task.epicId);
  const path = branch.worktree_path;
  const handoff = task.handoff;
  if (
    branch.repo !== wf.repo ||
    !path ||
    !isAbsolute(path) ||
    isWithin(path, wf.root) ||
    isWithin(wf.root, path) ||
    (branch.name !== origin &&
      (!branch.name.startsWith(`${origin}-r`) ||
        !/^[1-9]\d*$/.test(branch.name.slice(origin.length + 2)))) ||
    !handoff ||
    handoff.git_branch !== branch.name
  ) {
    fail("worktree_changed", "Epic handoff does not match its branch reservation.");
  }
  const checkout = await readManagedCheckout(path);
  const marker = checkout?.marker;
  const [primary, ...linked] = await readGitWorktreeRegistrations(wf.root);
  const tree = linked.find((entry) => samePath(entry.path, path));
  if (
    !tree ||
    tree.prunable ||
    !primary ||
    !samePath(primary.path, wf.root) ||
    !checkout ||
    !samePath(checkout.primary, wf.root) ||
    !marker ||
    !("kind" in marker) ||
    marker.project_id !== wf.config.project_id ||
    marker.repo !== wf.repo ||
    marker.epic_id !== task.epicId ||
    marker.integration_branch !== integration
  ) {
    fail("worktree_changed", "Epic handoff checkout identity changed.");
  }
  if (
    tree.locked ||
    [primary, ...linked].some((t) => t.branch === integration || t.branch === branch.name)
  ) {
    fail("epic_busy", "Epic checkout is guarded or an integration ref is checked out.");
  }
  const common = await gitDir(wf.root, "--git-common-dir");
  const unstable = await lstat(join(common, EPIC_CREATION_GUARD)).then(
    () => true,
    (error) => {
      if (isMissingFile(error)) return false;
      throw error;
    },
  );
  if (unstable)
    fail("epic_busy", "Epic checkout has an interrupted or conflicting creation guard.");
  const prepared = await prepareEpicIntegration(wf.root, {
    integrationBranch: integration,
    taskBranch: branch.name,
    sha: handoff.last_commit_hash,
    message: `catenext: merge ${task.id} (${task.title})`,
    // F3: integration must still be where the last approval (or epic creation) left it.
    expectedIntegrationSha:
      lastApprovedIntegrationSha(wf.db, wf.config.project_id, integration) ?? marker.base_sha,
  });
  if (!wf.stageEpicApproval)
    fail("invalid_transition", "Epic integration requires the approval transaction.");
  const integrated = { branch: integration, sha: prepared.result.integration_sha };
  wf.stageEpicApproval({ epicId: task.epicId, path, ...integrated, apply: prepared.apply });
  task.integrated_commit = integrated;
  return integrated;
}

export function manageTask(
  wf: WorkflowContext,
  input: Parsed<"manage_task">,
  snapshot?: string,
): McpToolOutput<"manage_task"> | Promise<McpToolOutput<"manage_task">> {
  if (input.action === "release_stale" || input.action === "force_release") {
    const mcpRole = process.env.CATENEXT_MCP_ROLE;
    if (wf.caller === "agent" && (mcpRole === "worker" || mcpRole === "reviewer")) {
      if (input.action === "force_release") {
        fail("force_release_forbidden", "force_release hanya untuk orchestrator atau manusia.");
      }
      fail("release_stale_forbidden", "release_stale hanya untuk orchestrator atau manusia.");
    }
  }
  const task =
    wf.tasks.get(input.task_id) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  if (snapshot !== undefined) {
    if (
      !ApprovalSnapshotSchema.safeParse(snapshot).success ||
      (input.action !== "approve_plan" && input.action !== "approve")
    ) {
      fail("invalid_input", "Snapshot hanya berlaku untuk persetujuan rencana atau handoff.");
    }
    if (
      task.stale ||
      approvalSnapshot(wf.db, wf.config.project_id, task, input.action) !== snapshot
    ) {
      fail(
        "snapshot_changed",
        "Task berubah atau ditandai stale. Tinjau ulang dan minta persetujuan baru.",
      );
    }
  }
  if (task.archived_at) fail("already_archived", "Restore epic before editing archived task.");
  const rawRun = readRun(wf.db, wf.config.project_id, task.epicId);
  const run = rawRun?.status === "CLOSED" ? undefined : rawRun;
  if (run) {
    assertRunHealthy(run, wf.project, wf.db, wf.config.project_id);
    if (input.action === "approve") {
      if (run.plan.repo !== wf.repo) fail("wrong_repo", "Run belongs to another repo.");
      if (!acceptedReview(run, task))
        fail(
          "run_review",
          "Record delegated acceptance before requesting separate human handoff approval.",
        );
    } else {
      fail(
        "run_state",
        "Record revisions through epic run review; close the run for manual governance changes.",
      );
    }
  }
  const fromStatus = task.status;
  let stale: string[] = [];
  if (input.action === "approve") {
    return (async () => {
      if (task.branch?.name.startsWith(EPIC_BRANCH_PREFIX) && snapshot === undefined) {
        fail("invalid_input", "Epic approval requires the human approval snapshot.");
      }
      const integrated = await integrateHandoff(wf, task);
      const unlocked = finalizeApproveTask(wf, task, "approve");
      wf.recordEvent({
        task_id: task.id,
        event: "approve",
        actor: wf.caller,
        note: unlocked?.length ? `unlocked ${unlocked.length} task(s)` : null,
        detail: {
          from: fromStatus,
          to: task.status,
          ...(unlocked?.length ? { unlocked_task_ids: unlocked } : {}),
          ...(snapshot !== undefined ? { dispatch: "conditional_cli" } : {}),
          ...(integrated ? { integrated_commit: integrated } : {}),
        },
      });
      wf.dirty();
      return {
        task_id: task.id,
        status: task.status,
        persona: task.persona,
        role: task.role,
        revision_count: task.revision,
        stale_task_ids: [],
        ...(unlocked ? { unlocked_task_ids: unlocked } : {}),
      };
    })();
  }
  if (input.action === "release_stale") return releaseStale(wf, task, input);
  if (input.action === "force_release") return forceRelease(wf, task, input);
  if (input.action === "assign" || input.action === "request_revision") {
    if (input.action === "request_revision")
      stale = reviseTask(
        task,
        wf.tasks.values(),
        input.feedback ?? fail("invalid_input", "Feedback revisi wajib."),
        wf.iso,
      );
    else if (task.status !== "DRAFT" && !claimable(task) && task.status !== "BLOCKED")
      fail(
        "task_not_assignable",
        "Task aktif atau sudah diserahkan; gunakan request_revision setelah handoff.",
      );
    if (input.agent_alias) assignOwner(task, findPersona(wf.project, input.agent_alias), task.role);
    else if (input.agent_alias === null)
      assignOwner(task, undefined, input.role === undefined ? task.role : input.role);
    else if (input.role !== undefined) {
      const current = task.persona ? findPersona(wf.project, task.persona) : undefined;
      assignOwner(
        task,
        current?.role === input.role ? current : personaFor(wf.project, input.role, task.target),
        input.role,
      );
    }
    if (input.action === "request_revision") {
      wf.recordEvent({
        task_id: task.id,
        event: "revision",
        actor: wf.caller,
        note: input.feedback,
        detail: {
          from: fromStatus,
          to: task.status,
          revision_count: task.revision,
          stale_count: stale.length,
        },
      });
    } else {
      wf.recordEvent({
        task_id: task.id,
        event: "assign",
        actor: wf.caller,
        note: task.persona ? `@${task.persona}` : task.role ? `role:${task.role}` : "unassigned",
        detail: { persona: task.persona, role: task.role },
      });
    }
  } else {
    advance(task, input.action);
    if (input.action === "unblock") {
      delete task.blocker;
      if (task.handoff) task.status = "REVISION_REQUESTED";
    }
    wf.recordEvent({
      task_id: task.id,
      event: input.action,
      actor: wf.caller,
      note: null,
      detail: {
        from: fromStatus,
        to: task.status,
        ...(snapshot !== undefined ? { dispatch: "conditional_cli" } : {}),
      },
    });
  }
  wf.dirty();
  return {
    task_id: task.id,
    status: task.status,
    persona: task.persona,
    role: task.role,
    revision_count: task.revision,
    stale_task_ids: stale,
  };
}

function releaseLeaseClaim(
  wf: WorkflowContext,
  task: LocalTask,
  input: Parsed<"manage_task">,
  forced: boolean,
): McpToolOutput<"manage_task"> {
  // Called under the state write lock also held by handoff until commit. Lease release
  // only changes the lease; interrupted Git reservations remain untouched for inspection.
  const lease = task.lease;
  if (task.status !== "IN_PROGRESS" || !lease)
    fail("no_active_lease", "Task tidak sedang IN_PROGRESS dengan lease aktif.");
  const expected = input.expected_lease_expires_at;
  if (expected === undefined || Date.parse(expected) !== Date.parse(lease.expiresAt))
    fail(
      "lease_changed",
      "Lease berubah (mungkin diperpanjang) sejak dibaca; baca ulang session_brief.",
      { lease_expires_at: lease.expiresAt },
    );
  const reasons = staleLeaseReasons(task, wf.now);
  if (!forced && reasons.length === 0)
    fail("lease_not_stale", "Lease masih hidup: belum kedaluwarsa dan worktree masih ada.", {
      lease_expires_at: lease.expiresAt,
      worktree_path_recorded: recordedWorktreePath(task) !== undefined,
    });
  const alias = lease.alias ?? null;
  const sessionId = lease.worktree?.session ?? null;
  const fromStatus = task.status;
  const action = forced ? "force_release" : "release_stale";
  advance(task, action);
  const to = returnClaim(task);
  wf.recordEvent({
    task_id: task.id,
    event: action,
    actor: wf.caller,
    note: forced
      ? `force release (${alias ?? "?"})${reasons.length ? `: ${reasons.join(", ")}` : ""}`
      : `stale lease (${alias ?? "?"}): ${reasons.join(", ")}`,
    detail: {
      from: fromStatus,
      to,
      repo: lease.repo,
      ...(forced ? { forced: true } : {}),
      ...(reasons.length ? { stale_reasons: reasons } : {}),
      lease_alias: alias,
      lease_expires_at: lease.expiresAt,
      session_id: sessionId,
      worktree_path_missing: reasons.includes("worktree_missing"),
    },
  });
  wf.dirty();
  return {
    task_id: task.id,
    status: task.status,
    persona: task.persona,
    role: task.role,
    revision_count: task.revision,
    stale_task_ids: [],
    ...(reasons.length > 0
      ? {
          released_lease: {
            stale_reasons: reasons,
            alias,
            lease_expires_at: lease.expiresAt,
            session_id: sessionId,
          },
        }
      : {}),
  };
}

function releaseStale(
  wf: WorkflowContext,
  task: LocalTask,
  input: Parsed<"manage_task">,
): McpToolOutput<"manage_task"> {
  return releaseLeaseClaim(wf, task, input, false);
}

function forceRelease(
  wf: WorkflowContext,
  task: LocalTask,
  input: Parsed<"manage_task">,
): McpToolOutput<"manage_task"> {
  return releaseLeaseClaim(wf, task, input, true);
}

function finalizeApproveTask(
  wf: WorkflowContext,
  task: LocalTask,
  action: ApprovalAction,
): string[] | undefined {
  advance(task, action);
  if (action !== "approve") return undefined;
  if (task.review) {
    task.review.approvedLocally = true;
    task.review.updatedAt = wf.iso;
    delete task.review.lease;
  }
  delete task.branch;
  const unlocked = wf.project.tasks
    .filter((child) => child.dependencies.includes(task.id) && readyByDeps(wf, child))
    .map((child) => child.id);
  if (wf.config.retention?.auto_archive_done) {
    archiveDoneEpicsInProject(wf.db, wf.config.project_id, wf.project, {
      keep: wf.config.retention.keep_recent_done_epics ?? 3,
      dry_run: false,
      nowIso: wf.iso,
    });
  }
  return unlocked;
}

/**
 * Dedicated elicitation write path inside the SQLite transaction.
 * Keeps `manage_task` locked against `caller === "agent"` while enforcing
 * snapshot and status invariants on both `approve` and `revise`.
 */
export async function applyElicitationDecisionInWorkflow(
  wf: WorkflowContext,
  input: {
    taskId: string;
    action: ApprovalAction;
    ifSnapshot: string;
    decision: "approve" | "revise";
    feedback?: string;
    runtime?: RuntimeContext;
  },
): Promise<ApprovalCardOutcome> {
  if (!ApprovalSnapshotSchema.safeParse(input.ifSnapshot).success) {
    fail("invalid_input", "Snapshot persetujuan tidak valid.");
  }
  const task =
    wf.tasks.get(input.taskId) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  if (task.archived_at) fail("already_archived", "Restore epic before editing archived task.");

  const expectedStatus = input.action === "approve_plan" ? "DRAFT" : "NEEDS_REVIEW";
  if (
    task.status !== expectedStatus ||
    task.stale ||
    approvalSnapshot(wf.db, wf.config.project_id, task, input.action) !== input.ifSnapshot
  ) {
    fail(
      "snapshot_changed",
      "Task berubah atau ditandai stale. Tinjau ulang dan minta persetujuan baru.",
    );
  }

  const rawRun = readRun(wf.db, wf.config.project_id, task.epicId);
  const run = rawRun?.status === "CLOSED" ? undefined : rawRun;
  if (run) {
    assertRunHealthy(run, wf.project, wf.db, wf.config.project_id);
    if (input.decision === "approve" && input.action === "approve") {
      if (run.plan.repo !== wf.repo) fail("wrong_repo", "Run belongs to another repo.");
      if (!acceptedReview(run, task)) {
        fail(
          "run_review",
          "Record delegated acceptance before requesting separate human handoff approval.",
        );
      }
    } else {
      fail(
        "run_state",
        "Record revisions through epic run review; close the run for manual governance changes.",
      );
    }
  }

  const fromStatus = task.status;
  const runtime = input.runtime ?? wf.runtime;
  const elicitationMeta = {
    via: "elicitation" as const,
    client_name: runtime?.client_name ?? null,
    client_version: runtime?.client_version ?? null,
  };

  if (input.decision === "revise") {
    if (input.action !== "approve") {
      fail("invalid_transition", "Revisi lewat elicitation hanya untuk task NEEDS_REVIEW.");
    }
    const feedback = input.feedback?.trim() ?? "";
    if (feedback.length < 5) {
      fail("invalid_input", "Feedback revisi minimal 5 karakter.");
    }
    const stale = reviseTask(task, wf.tasks.values(), feedback, wf.iso);
    wf.recordEvent({
      task_id: task.id,
      event: "revision",
      actor: "human",
      note: feedback,
      detail: {
        from: fromStatus,
        to: task.status,
        revision_count: task.revision,
        stale_count: stale.length,
        ...elicitationMeta,
      },
    });
    wf.dirty();
    return {
      task_id: task.id,
      action: input.action,
      status: "revised",
      new_status: task.status,
      revision_count: task.revision,
      stale_task_ids: stale,
    };
  }

  const integrated = input.action === "approve" ? await integrateHandoff(wf, task) : undefined;
  const unlocked = finalizeApproveTask(wf, task, input.action);
  wf.recordEvent({
    task_id: task.id,
    event: input.action,
    actor: "human",
    note: unlocked?.length ? `unlocked ${unlocked.length} task(s)` : null,
    detail: {
      from: fromStatus,
      to: task.status,
      ...elicitationMeta,
      ...(integrated ? { integrated_commit: integrated } : {}),
      ...(unlocked?.length ? { unlocked_task_ids: unlocked } : {}),
    },
  });
  wf.dirty();
  return {
    task_id: task.id,
    action: input.action,
    status: "approved",
    new_status: task.status,
  };
}

const execFileAsync = promisify(execFile);
const SAFE_COMMIT_SHA = /^[0-9a-f]{4,64}$/i;
const MAX_SCOPE_WARNING_PREVIEW = 5;

function normalizeScopePath(raw: string): string {
  const posix = toPosix(raw.trim()).replace(/\/+/g, "/");
  if (!posix) return "";
  if (posix === "." || /^(\.\/)+$/.test(posix)) return ".";
  const stripped = posix.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return stripped === "." ? "." : stripped;
}

function isWithinScope(file: string, scopeFiles: readonly string[]): boolean {
  return scopeFiles.some(
    (scope) => scope === "." || file === scope || file.startsWith(`${scope}/`),
  );
}

/** Return unique normalized paths from `changedFiles` that fall outside `scopeFiles` (exact or directory prefix). */
export function findOutOfScopeFiles(
  changedFiles: readonly string[],
  scopeFiles: readonly string[],
): string[] {
  const normalizedScopes = [
    ...new Set(scopeFiles.map(normalizeScopePath).filter((entry) => entry.length > 0)),
  ];
  if (normalizedScopes.length === 0) return [];
  const outOfScope = new Set<string>();
  for (const raw of changedFiles) {
    const clean = normalizeScopePath(raw);
    if (!clean) continue;
    if (!isWithinScope(clean, normalizedScopes)) outOfScope.add(clean);
  }
  return [...outOfScope];
}

function isInternalCatenextPath(raw: string): boolean {
  const clean = normalizeScopePath(raw);
  return clean === ".catenext" || clean.startsWith(".catenext/");
}

function parsePorcelainStatusPaths(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .map((line) => {
      const entry = line.slice(3).trim();
      const renamed = entry.includes(" -> ") ? (entry.split(" -> ").pop() ?? entry) : entry;
      return renamed.replace(/^"(.*)"$/, "$1");
    })
    .filter((entry) => entry.length > 0 && !isInternalCatenextPath(entry));
}

async function runReadOnlyGit(repoRoot: string, args: readonly string[]): Promise<string | null> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const bin = resolveBin("git", { cwd: repoRoot, env, exclude: [repoRoot] });
  if (!bin) return null;
  try {
    const { stdout } = await execFileAsync(
      bin,
      [
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        `core.hooksPath=${devNull}`,
        "-c",
        "core.quotepath=false",
        ...args,
      ],
      { cwd: repoRoot, env, encoding: "utf8", timeout: 2500, maxBuffer: 1024 * 1024 },
    );
    return stdout;
  } catch {
    return null;
  }
}

/** Non-blocking scope warning check for `inplace` handoffs against non-empty `scope_files`. */
export async function collectInplaceHandoffScopeWarnings(
  repoRoot: string,
  scopeFiles: readonly string[] | undefined,
  handoff: Pick<HandoffSummary, "files_modified" | "last_commit_hash">,
): Promise<string[]> {
  if (!scopeFiles || scopeFiles.length === 0) return [];
  const candidates: string[] = [...handoff.files_modified];
  const porcelain = await runReadOnlyGit(repoRoot, ["status", "--porcelain", "-uall"]);
  if (porcelain) {
    candidates.push(...parsePorcelainStatusPaths(porcelain));
  }
  if (SAFE_COMMIT_SHA.test(handoff.last_commit_hash)) {
    const commitFiles = await runReadOnlyGit(repoRoot, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      handoff.last_commit_hash,
    ]);
    if (commitFiles) {
      candidates.push(
        ...commitFiles
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !isInternalCatenextPath(line)),
      );
    }
  }
  const outOfScope = findOutOfScopeFiles(candidates, scopeFiles);
  if (outOfScope.length === 0) return [];
  const preview = outOfScope.slice(0, MAX_SCOPE_WARNING_PREVIEW).join(", ");
  const more =
    outOfScope.length > MAX_SCOPE_WARNING_PREVIEW
      ? ` (+${outOfScope.length - MAX_SCOPE_WARNING_PREVIEW} more)`
      : "";
  return [`Changed file(s) outside scope_files: ${preview}${more}`];
}

/**
 * Best-effort, non-blocking enrichment of handoff `symbol_diff` from the commit diff.
 * Preserves any caller-supplied non-empty `symbol_diff`; otherwise computes from git.
 */
export async function enrichHandoffWithSymbolDiff(
  repoRoot: string,
  handoff: HandoffSummary,
): Promise<HandoffSummary> {
  if (handoff.symbol_diff && handoff.symbol_diff.length > 0) return handoff;
  if (handoff.files_modified.length === 0) return handoff;
  try {
    const symbolDiff = await computeCommitSymbolDiff(
      repoRoot,
      handoff.last_commit_hash,
      handoff.files_modified,
    );
    if (symbolDiff.length === 0) return handoff;
    return { ...handoff, symbol_diff: symbolDiff };
  } catch {
    return handoff;
  }
}
