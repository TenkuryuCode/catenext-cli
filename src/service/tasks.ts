import { randomUUID } from "node:crypto";
import type {
  ApprovalCardOutcome,
  McpToolOutput,
  Persona,
  RuntimeContext,
  TaskSummary,
} from "@catenext/shared";
import { type ApprovalAction, ApprovalSnapshotSchema } from "../core/approval-policy.js";
import { allowsRepo, type LocalTask } from "../core/state.js";
import { acceptedReview, assertRunHealthy, readRun } from "../epic-run/index.js";
import { archiveDoneEpicsInProject, filterVisibleTasks } from "../retention/index.js";
import { reviseTask } from "../review/workflow.js";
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
  const created = input.tasks.map((item) => {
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
  return { created };
}

export function manageTask(
  wf: WorkflowContext,
  input: Parsed<"manage_task">,
  snapshot?: string,
): McpToolOutput<"manage_task"> {
  if (input.action === "release_stale") {
    const mcpRole = process.env.CATENEXT_MCP_ROLE;
    if (wf.caller === "agent" && (mcpRole === "worker" || mcpRole === "reviewer")) {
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
  let unlocked: string[] | undefined;
  if (input.action === "release_stale") return releaseStale(wf, task, input);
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
    if (input.action === "approve") {
      if (task.review) {
        task.review.approvedLocally = true;
        task.review.updatedAt = wf.iso;
        delete task.review.lease;
      }
      delete task.branch;
      unlocked = wf.project.tasks
        .filter((child) => child.dependencies.includes(task.id) && readyByDeps(wf, child))
        .map((child) => child.id);
      if (wf.config.retention?.auto_archive_done) {
        archiveDoneEpicsInProject(wf.db, wf.config.project_id, wf.project, {
          keep: wf.config.retention.keep_recent_done_epics ?? 3,
          dry_run: false,
          nowIso: wf.iso,
        });
      }
    } else if (input.action === "unblock") {
      delete task.blocker;
      if (task.handoff) task.status = "REVISION_REQUESTED";
    }
    wf.recordEvent({
      task_id: task.id,
      event: input.action,
      actor: wf.caller,
      note: unlocked?.length ? `unlocked ${unlocked.length} task(s)` : null,
      detail: {
        from: fromStatus,
        to: task.status,
        ...(unlocked?.length ? { unlocked_task_ids: unlocked } : {}),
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
    ...(unlocked ? { unlocked_task_ids: unlocked } : {}),
  };
}

function releaseStale(
  wf: WorkflowContext,
  task: LocalTask,
  input: Parsed<"manage_task">,
): McpToolOutput<"manage_task"> {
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
  if (reasons.length === 0)
    fail("lease_not_stale", "Lease masih hidup: belum kedaluwarsa dan worktree masih ada.", {
      lease_expires_at: lease.expiresAt,
      worktree_path_recorded: recordedWorktreePath(task) !== undefined,
    });
  const alias = lease.alias ?? null;
  const sessionId = lease.worktree?.session ?? null;
  const fromStatus = task.status;
  advance(task, "release_stale");
  const to = returnClaim(task);
  wf.recordEvent({
    task_id: task.id,
    event: "release_stale",
    actor: wf.caller,
    note: `stale lease (${alias ?? "?"}): ${reasons.join(", ")}`,
    detail: {
      from: fromStatus,
      to,
      repo: lease.repo,
      stale_reasons: reasons,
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
    released_lease: {
      stale_reasons: reasons,
      alias,
      lease_expires_at: lease.expiresAt,
      session_id: sessionId,
    },
  };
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
export function applyElicitationDecisionInWorkflow(
  wf: WorkflowContext,
  input: {
    taskId: string;
    action: ApprovalAction;
    ifSnapshot: string;
    decision: "approve" | "revise";
    feedback?: string;
    runtime?: RuntimeContext;
  },
): ApprovalCardOutcome {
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
      ...(unlocked?.length ? { unlocked_task_ids: unlocked } : {}),
    },
  });
  wf.dirty();
  return {
    task_id: task.id,
    action: input.action,
    status: "approved",
    new_status: task.status,
    ...(unlocked?.length ? { unlocked_task_ids: unlocked } : {}),
  };
}
