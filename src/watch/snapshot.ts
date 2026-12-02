import { resolve } from "node:path";
import { briefText, type CatenextConfig, TASK_STATUSES, type TaskStatus } from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import { LocalStore } from "../db/store.js";
import { queryTaskEvents, type TaskEventRecord } from "../db/task-events.js";

export type WatchOptions = {
  epic?: string;
  eventLimit?: number;
  now?: number;
};

export type WatchStatusCounts = Partial<Record<TaskStatus, number>>;

export type WatchEpicSummary = {
  id: string;
  title: string;
  counts: WatchStatusCounts;
};

export type WatchLeaseRow = {
  task_id: string;
  title: string;
  persona: string | null;
  repo: string;
  branch: string | null;
  worktree_path: string | null;
  base_branch: string | null;
  session: string | null;
  expires_at: string;
};

export type WatchApprovalRow = {
  task_id: string;
  title: string;
  status: "DRAFT" | "NEEDS_REVIEW";
  summary: string;
};

export type WatchEventRow = {
  created_at: string;
  event: string;
  actor: string;
  task_id: string;
  task_title: string | null;
  note: string | null;
};

export type WatchSnapshot = {
  generated_at: string;
  project_id: string;
  epic_filter: string | null;
  epics: WatchEpicSummary[];
  status_totals: WatchStatusCounts;
  leases: WatchLeaseRow[];
  approvals: WatchApprovalRow[];
  events: WatchEventRow[];
};

export function emptyCounts(): WatchStatusCounts {
  return Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as WatchStatusCounts;
}

export function bump(counts: WatchStatusCounts, status: TaskStatus): void {
  counts[status] = (counts[status] ?? 0) + 1;
}

export function activeLease(task: LocalTask, now: number): LocalTask["lease"] | undefined {
  if (!task.lease) return undefined;
  return Date.parse(task.lease.expiresAt) > now ? task.lease : undefined;
}

/** Pure snapshot builder — used by CLI polling and unit tests. */
export function buildWatchSnapshot(
  projectId: string,
  project: LocalProject,
  events: readonly TaskEventRecord[],
  options: WatchOptions = {},
): WatchSnapshot {
  const now = options.now ?? Date.now();
  const epicFilter = options.epic ?? null;
  const tasks = project.tasks.filter((task) => !epicFilter || task.epicId === epicFilter);
  const taskIds = new Set(tasks.map((task) => task.id));

  const status_totals = emptyCounts();
  for (const task of tasks) bump(status_totals, task.status);

  const epics = project.epics
    .filter((epic) => !epicFilter || epic.id === epicFilter)
    .map((epic) => {
      const counts = emptyCounts();
      for (const task of project.tasks.filter((row) => row.epicId === epic.id)) {
        bump(counts, task.status);
      }
      return { id: epic.id, title: epic.title, counts };
    });

  const leases: WatchLeaseRow[] = [];
  for (const task of tasks) {
    const lease = activeLease(task, now);
    if (!lease || task.status !== "IN_PROGRESS") continue;
    leases.push({
      task_id: task.id,
      title: briefText(task.title, 80),
      persona: task.persona ?? lease.alias ?? null,
      repo: lease.repo,
      branch: task.branch?.name ?? null,
      worktree_path: lease.worktree?.worktree_path ?? task.branch?.worktree_path ?? null,
      base_branch: lease.worktree?.base_branch ?? task.branch?.base_branch ?? null,
      session: lease.worktree?.session ?? null,
      expires_at: lease.expiresAt,
    });
  }

  const approvals: WatchApprovalRow[] = [];
  for (const task of tasks) {
    if (task.status === "DRAFT") {
      approvals.push({
        task_id: task.id,
        title: briefText(task.title, 80),
        status: "DRAFT",
        summary: briefText(task.instruction, 100),
      });
    } else if (task.status === "NEEDS_REVIEW") {
      approvals.push({
        task_id: task.id,
        title: briefText(task.title, 80),
        status: "NEEDS_REVIEW",
        summary: briefText(
          task.handoff?.notes_for_next_agent ??
            task.handoff?.verification_command ??
            "Needs review",
          100,
        ),
      });
    }
  }

  const eventRows: WatchEventRow[] = events
    .filter((ev) => !epicFilter || taskIds.has(ev.task_id))
    .map((ev) => ({
      created_at: ev.created_at,
      event: ev.event,
      actor: scrubText(ev.actor),
      task_id: ev.task_id,
      task_title: ev.task_title ? briefText(scrubText(ev.task_title), 40) : null,
      note: ev.note ? briefText(scrubText(ev.note), 80) : null,
    }));

  return {
    generated_at: new Date(now).toISOString(),
    project_id: projectId,
    epic_filter: epicFilter,
    epics,
    status_totals,
    leases,
    approvals: approvals.slice(0, 10),
    events: eventRows,
  };
}

/** Read-only SQLite poll — does not acquire `.lock` or rewrite state. */
export async function collectWatchSnapshot(
  root: string,
  config: CatenextConfig,
  options: WatchOptions = {},
): Promise<WatchSnapshot> {
  const stateFile = resolve(root, config.state_file ?? ".catenext/catenext.sqlite");
  const store = new LocalStore(stateFile);
  const eventLimit = Math.max(1, Math.min(50, options.eventLimit ?? 10));
  return await store.read(config.project_id, (project, db) => {
    const events = queryTaskEvents(db, config.project_id, { limit: eventLimit });
    return buildWatchSnapshot(config.project_id, project, events, options);
  });
}
