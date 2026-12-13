import type { DatabaseSync } from "node:sqlite";
import type { LocalEpic, LocalProject, LocalTask, VersionedEpicSummary } from "../core/state.js";
import { utf8Bytes } from "./epic-summary.js";

export type ArchiveBlockerCode =
  | "already_archived"
  | "empty_epic"
  | "live_leases"
  | "non_terminal_tasks"
  | "active_cross_epic_dependencies";

export interface ArchiveBlocker {
  code: ArchiveBlockerCode;
  message: string;
  task_ids: string[];
}

export interface EpicRetentionCounts {
  task_count: number;
  handoff_count: number;
  event_count: number;
}

export interface EpicRetentionBytes {
  tasks_bytes: number;
  handoffs_bytes: number;
  events_bytes: number;
  summary_bytes: number;
  total_estimated_bytes: number;
}

export interface EpicArchivePreview {
  epic_id: string;
  title: string;
  dry_run: boolean;
  eligible: boolean;
  already_archived: boolean;
  blockers: ArchiveBlocker[];
  counts: EpicRetentionCounts;
  estimated_payload_bytes: number;
  bytes: EpicRetentionBytes;
  summary_version: number | null;
  /** Archival is logical/soft by default and does not claim physical SQLite file shrinkage. */
  physical_file_shrunk: false;
}

export interface EpicArchiveResult extends EpicArchivePreview {
  archived: boolean;
  archived_at: string | null;
  summary: VersionedEpicSummary | null;
}

export interface EpicRestoreResult {
  epic_id: string;
  title: string;
  restored: true;
  restored_at: string;
  restored_task_count: number;
  summary: VersionedEpicSummary | null;
}

export function isEpicArchived(epic: Pick<LocalEpic, "archived_at">): boolean {
  return typeof epic.archived_at === "string" && epic.archived_at.length > 0;
}

export function isTaskArchived(
  task: Pick<LocalTask, "epicId" | "archived_at">,
  epicsById?: ReadonlyMap<string, Pick<LocalEpic, "archived_at">>,
): boolean {
  if (typeof task.archived_at === "string" && task.archived_at.length > 0) return true;
  const epic = epicsById?.get(task.epicId);
  return epic ? isEpicArchived(epic) : false;
}

export function filterVisibleEpics<T extends Pick<LocalEpic, "archived_at">>(
  epics: readonly T[],
  includeArchived = false,
): T[] {
  if (includeArchived) return [...epics];
  return epics.filter((epic) => !isEpicArchived(epic));
}

export function filterVisibleTasks<T extends Pick<LocalTask, "epicId" | "archived_at">>(
  tasks: readonly T[],
  epics: readonly Pick<LocalEpic, "id" | "archived_at">[],
  includeArchived = false,
): T[] {
  if (includeArchived) return [...tasks];
  const epicsById = new Map(epics.map((epic) => [epic.id, epic]));
  return tasks.filter((task) => !isTaskArchived(task, epicsById));
}

/** Read-only calculation of item counts and UTF-8 serialized payload bytes for an epic. */
export function estimateEpicRetentionPayload(
  db: DatabaseSync,
  projectId: string,
  epic: LocalEpic,
  allTasks: readonly LocalTask[],
): { counts: EpicRetentionCounts; bytes: EpicRetentionBytes } {
  const epicTasks = allTasks.filter((t) => t.epicId === epic.id);
  let tasksBytes = 0;
  let handoffsBytes = 0;
  let handoffCount = 0;

  for (const task of epicTasks) {
    tasksBytes += utf8Bytes(JSON.stringify(task));
    if (task.handoff) {
      handoffCount += 1;
      handoffsBytes += utf8Bytes(JSON.stringify(task.handoff));
      if (task.review) handoffsBytes += utf8Bytes(JSON.stringify(task.review));
      if (task.integrated_commit) {
        handoffsBytes += utf8Bytes(JSON.stringify(task.integrated_commit));
      }
    }
  }

  let eventCount = 0;
  let eventsBytes = 0;
  if (epicTasks.length > 0) {
    const placeholders = epicTasks.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT id, task_id, event, actor, note, detail_json, created_at
         FROM task_events
         WHERE project_id = ? AND task_id IN (${placeholders})`,
      )
      .all(projectId, ...epicTasks.map((t) => t.id)) as Array<{
      id: number;
      task_id: string;
      event: string;
      actor: string;
      note: string | null;
      detail_json: string | null;
      created_at: string;
    }>;
    eventCount = rows.length;
    for (const row of rows) {
      eventsBytes += utf8Bytes(JSON.stringify(row));
    }
  }

  const summaryBytes = epic.summary ? utf8Bytes(JSON.stringify(epic.summary)) : 0;

  return {
    counts: {
      task_count: epicTasks.length,
      handoff_count: handoffCount,
      event_count: eventCount,
    },
    bytes: {
      tasks_bytes: tasksBytes,
      handoffs_bytes: handoffsBytes,
      events_bytes: eventsBytes,
      summary_bytes: summaryBytes,
      total_estimated_bytes: tasksBytes + eventsBytes,
    },
  };
}

/** Evaluate all safety invariants that must pass before an epic can be archived. */
export function evaluateEpicArchiveBlockers(
  project: LocalProject,
  epic: LocalEpic,
): ArchiveBlocker[] {
  const blockers: ArchiveBlocker[] = [];
  if (isEpicArchived(epic)) {
    blockers.push({
      code: "already_archived",
      message: `Epic "${epic.title}" sudah diarsipkan pada ${epic.archived_at}.`,
      task_ids: [],
    });
  }

  const epicTasks = project.tasks.filter((t) => t.epicId === epic.id);
  const epicTaskIds = new Set(epicTasks.map((t) => t.id));

  if (epicTasks.length === 0) {
    blockers.push({
      code: "empty_epic",
      message: `Epic "${epic.title}" belum memiliki task untuk diarsipkan.`,
      task_ids: [],
    });
    return blockers;
  }

  const delegatedTasks = epicTasks.filter((t) => Boolean(t.delegation));
  if (delegatedTasks.length > 0) {
    blockers.push({
      code: "live_leases",
      message: `Epic "${epic.title}" memiliki ${delegatedTasks.length} task yang sedang didelegasikan; record, block, atau reset dulu.`,
      task_ids: delegatedTasks.map((t) => t.id),
    });
  }

  const nonTerminalTasks = epicTasks.filter((t) => t.status !== "DONE");
  if (nonTerminalTasks.length > 0) {
    blockers.push({
      code: "non_terminal_tasks",
      message: `Epic "${epic.title}" memiliki ${nonTerminalTasks.length} task yang belum DONE (${nonTerminalTasks.map((t) => `${t.id}:${t.status}`).join(", ")}).`,
      task_ids: nonTerminalTasks.map((t) => t.id),
    });
  }

  const epicsById = new Map(project.epics.map((e) => [e.id, e]));
  const tasksById = new Map(project.tasks.map((t) => [t.id, t]));
  const crossEpicTaskIds = new Set<string>();

  // 1. Active (non-archived, non-DONE or leased) tasks in other epics depending on tasks in this epic.
  for (const other of project.tasks) {
    if (other.epicId === epic.id) continue;
    if (isTaskArchived(other, epicsById)) continue;
    const dependsOnEpic = other.dependencies.some((depId) => epicTaskIds.has(depId));
    if (dependsOnEpic && (other.status !== "DONE" || Boolean(other.delegation))) {
      crossEpicTaskIds.add(other.id);
    }
  }

  // 2. Tasks in this epic depending on non-DONE or leased tasks in other epics.
  for (const task of epicTasks) {
    for (const depId of task.dependencies) {
      if (epicTaskIds.has(depId)) continue;
      const depTask = tasksById.get(depId);
      if (depTask && (depTask.status !== "DONE" || Boolean(depTask.delegation))) {
        crossEpicTaskIds.add(depTask.id);
      }
    }
  }

  if (crossEpicTaskIds.size > 0) {
    blockers.push({
      code: "active_cross_epic_dependencies",
      message: `Epic "${epic.title}" memiliki dependensi lintas-epic yang masih aktif (${[...crossEpicTaskIds].join(", ")}).`,
      task_ids: [...crossEpicTaskIds],
    });
  }

  return blockers;
}
