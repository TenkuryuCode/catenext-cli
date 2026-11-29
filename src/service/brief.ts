import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  briefText,
  findScopeFileOverlaps,
  type McpToolOutput,
  type RuntimeContext,
} from "@catenext/shared";
import { type ApprovalAction, approvalCommand } from "../core/approval-policy.js";
import type { LocalTask } from "../core/state.js";
import type { GraphRootDir } from "../db/graph-summary.js";
import type { SessionBriefSlice } from "../db/project-codec.js";
import { latestTaskEventIds } from "../db/task-events.js";
import { filterVisibleEpics, filterVisibleTasks } from "../retention/index.js";
import { snapshotWorktreeLeases } from "../worktrees/index.js";
import { claimable } from "./lease.js";
import {
  computeApprovalSnapshot,
  fail,
  type SessionBriefHintSnapshot,
  type WorkflowContext,
} from "./types.js";

const APPROVAL_HINT = "run catenext approve --watch in your terminal";

/** Bind decision to project, action, task content and its latest audit event (including ABA). */
export function approvalSnapshot(
  db: DatabaseSync,
  projectId: string,
  task: LocalTask,
  action: ApprovalAction,
  latestEventId?: number | null,
): string {
  const latest =
    latestEventId !== undefined
      ? latestEventId
      : (
          db
            .prepare("SELECT max(id) AS id FROM task_events WHERE project_id = ? AND task_id = ?")
            .get(projectId, task.id) as { id?: number | null } | undefined
        )?.id;
  return computeApprovalSnapshot(projectId, task, action, latest ?? null);
}

/** Current card for the CLI approve gate; read-only, compared before any prompt. */
export function approvalPreview(wf: WorkflowContext, taskId: string, action: ApprovalAction) {
  const task = wf.tasks.get(taskId) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  return {
    task_id: task.id,
    title: task.title,
    status: task.status,
    stale: Boolean(task.stale),
    archived: Boolean(task.archived_at),
    snapshot: approvalSnapshot(wf.db, wf.config.project_id, task, action),
  };
}

export interface PendingApprovalCard {
  task_id: string;
  title: string;
  status: string;
  action: ApprovalAction;
  snapshot: string;
  summary: string;
  verify_command?: string;
  handoff?: {
    branch: string;
    commit: string;
    verification_command?: string;
    notes: string;
    files_modified: string[];
  };
}

/** Every pending approval card (DRAFT then NEEDS_REVIEW), uncapped, for the human queue. */
export function pendingApprovalCards(wf: WorkflowContext): PendingApprovalCard[] {
  const visible = filterVisibleTasks(wf.project.tasks, wf.project.epics, false).filter(
    (task) => !task.stale,
  );
  const cards: PendingApprovalCard[] = [];
  for (const [status, action] of [
    ["DRAFT", "approve_plan"],
    ["NEEDS_REVIEW", "approve"],
  ] as const) {
    for (const task of visible.filter((t) => t.status === status)) {
      const h = task.handoff;
      cards.push({
        task_id: task.id,
        title: task.title,
        status,
        action,
        snapshot: approvalSnapshot(wf.db, wf.config.project_id, task, action),
        summary: task.instruction,
        ...(task.verify_command ? { verify_command: task.verify_command } : {}),
        ...(h
          ? {
              handoff: {
                branch: h.git_branch,
                commit: h.last_commit_hash,
                ...(h.verification_command ? { verification_command: h.verification_command } : {}),
                notes: h.notes_for_next_agent,
                files_modified: h.files_modified,
              },
            }
          : {}),
      });
    }
  }
  return cards;
}

export function sessionBriefFromWorkflow(
  wf: WorkflowContext,
  verbose: boolean,
): {
  brief: McpToolOutput<"session_brief">;
  hintSnapshot: SessionBriefHintSnapshot;
} {
  const activeTasks = filterVisibleTasks(wf.project.tasks, wf.project.epics, false);
  const depStatuses = new Map<string, LocalTask["status"]>(
    wf.project.tasks.map((task) => [task.id, task.status]),
  );
  const doneEpicsUnarchivedCount = filterVisibleEpics(wf.project.epics, false).filter((epic) => {
    const epicTasks = activeTasks.filter((t) => t.epicId === epic.id);
    return epicTasks.length > 0 && epicTasks.every((t) => t.status === "DONE");
  }).length;
  return buildSessionBriefFromSlice({
    db: wf.db,
    projectId: wf.config.project_id,
    repoRoot: wf.root,
    repo: wf.repo,
    runtime: wf.runtime,
    nowMs: wf.now,
    verbose,
    slice: {
      exists: true,
      tasks: activeTasks,
      depStatuses,
      workspace_roots: wf.project.workspace_roots ?? [],
      session_prefs: wf.project.session_prefs ?? {},
      platform_setup: wf.project.platform_setup ?? [],
      done_epics_unarchived_count: doneEpicsUnarchivedCount,
    },
  });
}

export function buildSessionBriefFromSlice(args: {
  db: DatabaseSync;
  projectId: string;
  repoRoot: string;
  repo: string;
  runtime: RuntimeContext | undefined;
  slice: SessionBriefSlice;
  nowMs: number;
  verbose: boolean;
}): {
  brief: McpToolOutput<"session_brief">;
  hintSnapshot: SessionBriefHintSnapshot;
} {
  const { db, projectId, repoRoot, repo, runtime, slice, nowMs, verbose } = args;
  const lines: McpToolOutput<"session_brief">["lines"] = [];
  const activeLeaseOf = (task: LocalTask): LocalTask["lease"] | undefined =>
    task.lease && Date.parse(task.lease.expiresAt) > nowMs ? task.lease : undefined;
  const readyByDepsOf = (task: LocalTask): boolean =>
    claimable(task) && task.dependencies.every((id) => slice.depStatuses.get(id) === "DONE");

  const activeTasks = slice.tasks;
  const ready = activeTasks.filter(readyByDepsOf);
  const blocked = activeTasks.filter((task) => task.status === "BLOCKED");
  const draft = activeTasks.filter((task) => task.status === "DRAFT");
  const needsReview = activeTasks.filter((task) => task.status === "NEEDS_REVIEW");

  const draftSlice = draft.slice(0, 5);
  const needsReviewSlice = needsReview.slice(0, 5);
  const eventIds = latestTaskEventIds(db, projectId, [
    ...draftSlice.map((t) => t.id),
    ...needsReviewSlice.map((t) => t.id),
  ]);

  const withApprovalCard = (taskId: string, kind: "plan" | "review", snapshot: string) => ({
    approval_snapshot: snapshot,
    ...(verbose
      ? {
          options: [
            {
              id: "approve" as const,
              label: kind === "plan" ? "Approve plan" : "Approve handoff",
              command_hint: approvalCommand(
                kind === "plan" ? "approve_plan" : "approve",
                taskId,
                snapshot,
              ),
            },
            {
              id: "revise" as const,
              label: "Request revision (send feedback)",
              command_hint: `catenext revise ${taskId} --feedback "…"`,
            },
            {
              id: "next" as const,
              label: "Skip for now / show brief again",
              command_hint: "catenext brief",
            },
          ],
        }
      : {}),
  });
  const pending_approvals: McpToolOutput<"session_brief">["pending_approvals"] = [
    ...draftSlice.map((task) => {
      const snap = computeApprovalSnapshot(
        projectId,
        task,
        "approve_plan",
        eventIds.get(task.id) ?? null,
      );
      return {
        task_id: task.id,
        title: briefText(task.title, 120),
        status: task.status,
        summary: briefText(task.instruction, verbose ? 160 : 120),
        ...withApprovalCard(task.id, "plan", snap),
        ...(task.verify_command ? { verify_command: task.verify_command } : {}),
      };
    }),
    ...needsReviewSlice.map((task) => {
      const snap = computeApprovalSnapshot(
        projectId,
        task,
        "approve",
        eventIds.get(task.id) ?? null,
      );
      return {
        task_id: task.id,
        title: briefText(task.title, 120),
        status: task.status,
        summary: briefText(
          task.handoff?.notes_for_next_agent ??
            task.handoff?.verification_command ??
            "Needs review",
          verbose ? 160 : 120,
        ),
        ...withApprovalCard(task.id, "review", snap),
        ...(task.handoff
          ? {
              branch: task.handoff.git_branch,
              commit: task.handoff.last_commit_hash,
              ...(task.handoff.verification_command
                ? { verify_command: task.handoff.verification_command }
                : {}),
            }
          : {}),
      };
    }),
  ].slice(0, 10);

  const pendingTotal = draft.length + needsReview.length;
  lines.push({
    kind: "info",
    text: "Read CATENEXT.md first (master prompt), then AGENTS.md.",
  });
  const activeWorktrees = activeTasks.filter((task) => {
    const lease = activeLeaseOf(task);
    return (
      task.status === "IN_PROGRESS" && Boolean(lease) && Boolean(task.branch || lease?.worktree)
    );
  });
  for (const task of activeWorktrees.slice(0, 5)) {
    const lease = activeLeaseOf(task);
    const worktreePath = lease?.worktree?.worktree_path ?? task.branch?.worktree_path;
    const baseBranch = lease?.worktree?.base_branch ?? task.branch?.base_branch;
    const branchLabel = baseBranch
      ? `${task.branch?.name ?? "branch?"} (base=${baseBranch})`
      : (task.branch?.name ?? "branch?");
    const pathPart = worktreePath ? ` · path=${worktreePath}` : "";
    lines.push({
      kind: "worktree",
      text: briefText(
        `${task.persona ?? "?"} · ${branchLabel}${pathPart} · session=${lease?.worktree?.session ?? "-"}`,
      ),
      task_id: task.id,
    });
  }
  for (const task of ready.slice(0, 5)) {
    lines.push({
      kind: "ready",
      text: briefText(`${task.persona ?? task.role ?? "unassigned"} · ${task.title}`),
      task_id: task.id,
    });
  }
  for (const task of blocked.slice(0, 5)) {
    lines.push({
      kind: "blocked",
      text: briefText(`${task.title}: ${task.blocker?.reason ?? "blocked"}`, verbose ? 160 : 120),
      task_id: task.id,
    });
  }
  const workspaceRoots = slice.workspace_roots.slice(0, 20).map((root) => ({
    id: root.id,
    path: root.path,
    owner_persona: root.ownerPersona,
    ...(root.label ? { label: root.label } : {}),
  }));
  if (workspaceRoots.length) {
    lines.push({
      kind: "info",
      text: briefText(
        `roots: ${workspaceRoots
          .map((r) => `${r.label ?? basename(r.path)}(${r.owner_persona ?? "*"})`)
          .join(", ")}`,
      ),
    });
  }
  if (pending_approvals.length) {
    lines.push({
      kind: "decision",
      text: briefText(
        `${pendingTotal} pending approval(s) — info only; human runs \`catenext approve --watch\` in their terminal`,
      ),
    });
  }
  if (!slice.platform_setup.length) {
    lines.push({
      kind: "ask",
      text: "No platform_setup yet — run interview_setup / catenext init",
    });
  } else if (pending_approvals[0]) {
    lines.push({
      kind: "ask",
      text: briefText(
        `Tell human: run \`catenext approve --watch\` in your terminal (pending: ${pending_approvals[0].task_id})`,
      ),
      task_id: pending_approvals[0].task_id,
    });
  } else if (ready[0]) {
    lines.push({
      kind: "ask",
      text: briefText(
        `Delegate ready task ${ready[0].id} to ${ready[0].persona ?? ready[0].role ?? "persona"}`,
      ),
      task_id: ready[0].id,
    });
  } else {
    lines.push({ kind: "info", text: "No ready tasks. Plan or unblock next." });
  }
  const activeInProgress = activeTasks.filter(
    (task) => task.status === "IN_PROGRESS" && Boolean(activeLeaseOf(task)),
  );
  const scopeOverlaps = findScopeFileOverlaps(
    [...activeInProgress, ...ready].map((task) => ({
      id: task.id,
      target_repo: task.target,
      dependencies: task.dependencies,
      scope_files: task.scope_files,
    })),
  );
  const graphRoots: GraphRootDir[] = [
    { rootId: null, dir: repoRoot },
    ...slice.workspace_roots.map((r) => ({ rootId: r.id, dir: r.path })),
  ];
  return {
    brief: {
      lines: lines.slice(0, 24),
      ready_count: ready.length,
      blocked_count: blocked.length,
      draft_count: draft.length,
      pending_approvals,
      pending_approvals_total: pendingTotal,
      ...(pendingTotal > 0 ? { approval_hint: APPROVAL_HINT } : {}),
      workspace_roots: workspaceRoots,
      read_first: "CATENEXT.md",
      ...(slice.done_epics_unarchived_count > 0
        ? { done_epics_unarchived_count: slice.done_epics_unarchived_count }
        : {}),
      ...(slice.session_prefs.locale ? { locale: slice.session_prefs.locale } : {}),
      ...(runtime ? { runtime } : {}),
    },
    hintSnapshot: {
      graphRoots,
      ...(activeWorktrees.length > 1
        ? { worktreeLeases: snapshotWorktreeLeases(activeTasks, repo) }
        : {}),
      ...(scopeOverlaps.length > 0 ? { scopeOverlaps } : {}),
    },
  };
}
