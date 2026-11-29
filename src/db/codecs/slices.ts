import type { DatabaseSync } from "node:sqlite";
import type { LocalRoot, LocalTask } from "../../core/state.js";
import { hydrateTaskRow, tableColumnNames, tasksSelectSql } from "./schema.js";
import { loadTaskDepsForIds, loadTaskStatusesForIds } from "./slices-board.js";

export {
  type BoardSlice,
  type BoardSliceFilters,
  type BoardSliceTask,
  type EpicSummaryRow,
  loadBoardSlice,
  loadEpicSummaries,
} from "./slices-board.js";

export interface SessionBriefSlice {
  exists: boolean;
  tasks: LocalTask[];
  depStatuses: Map<string, LocalTask["status"]>;
  workspace_roots: LocalRoot[];
  session_prefs: { locale?: string };
  platform_setup: string[];
  done_epics_unarchived_count: number;
}

/** Narrow SQL read for `sessionBrief` without hydrating `documents.content` or archived rows. */
export function loadSessionBriefSlice(db: DatabaseSync, projectId: string): SessionBriefSlice {
  const exists = db.prepare("SELECT 1 AS ok FROM projects WHERE id = ?").get(projectId) as
    | { ok: number }
    | undefined;
  if (!exists) {
    return {
      exists: false,
      tasks: [],
      depStatuses: new Map(),
      workspace_roots: [],
      session_prefs: {},
      platform_setup: [],
      done_epics_unarchived_count: 0,
    };
  }

  const taskCols = tableColumnNames(db, "tasks");
  const epicCols = tableColumnNames(db, "epics");
  const hasTaskArchivedAt = taskCols.has("archived_at");
  const hasEpicArchivedAt = epicCols.has("archived_at");

  const where: string[] = ["t.project_id = ?"];
  if (hasTaskArchivedAt) where.push("t.archived_at IS NULL");
  if (hasEpicArchivedAt) where.push("e.archived_at IS NULL");

  const fromClause = hasEpicArchivedAt
    ? "FROM tasks t JOIN epics e ON e.project_id = t.project_id AND e.id = t.epic_id"
    : "FROM tasks t";

  const taskRows = db
    .prepare(
      `SELECT ${tasksSelectSql(db, "t.")}
       ${fromClause}
       WHERE ${where.join(" AND ")}
       ORDER BY t.position, t.rowid`,
    )
    .all(projectId) as Record<string, unknown>[];

  const taskIds = taskRows.map((row) => String(row.id));
  const depsByTask = loadTaskDepsForIds(db, projectId, taskIds);
  const tasks = taskRows.map((row) => hydrateTaskRow(row, depsByTask.get(String(row.id)) ?? []));

  const depStatuses = new Map<string, LocalTask["status"]>();
  for (const task of tasks) depStatuses.set(task.id, task.status);
  const missingDepIds: string[] = [];
  for (const task of tasks) {
    for (const depId of task.dependencies) {
      if (!depStatuses.has(depId)) missingDepIds.push(depId);
    }
  }
  if (missingDepIds.length > 0) {
    for (const [id, status] of loadTaskStatusesForIds(db, projectId, missingDepIds)) {
      depStatuses.set(id, status);
    }
  }

  const workspace_roots = (
    db
      .prepare(
        "SELECT id, path, owner_persona, label FROM workspace_roots WHERE project_id = ? ORDER BY path, id",
      )
      .all(projectId) as {
      id: string;
      path: string;
      owner_persona: string | null;
      label: string | null;
    }[]
  ).map((row) => ({
    id: row.id,
    path: row.path,
    ownerPersona: row.owner_persona,
    ...(row.label ? { label: row.label } : {}),
  }));

  const platform_setup = (
    db
      .prepare(
        "SELECT platform FROM platform_setup WHERE project_id = ? AND installed = 1 ORDER BY platform",
      )
      .all(projectId) as { platform: string }[]
  ).map((row) => row.platform);

  const prefRow = db
    .prepare("SELECT locale FROM session_prefs WHERE project_id = ?")
    .get(projectId) as { locale: string | null } | undefined;
  const session_prefs = prefRow?.locale ? { locale: prefRow.locale } : {};

  const doneEpicCountRow = db
    .prepare(
      `SELECT COUNT(*) AS n FROM (
        SELECT e.id
        FROM epics e
        JOIN tasks t ON t.project_id = e.project_id AND t.epic_id = e.id
        WHERE e.project_id = ?
          ${hasEpicArchivedAt ? "AND e.archived_at IS NULL" : ""}
          ${hasTaskArchivedAt ? "AND t.archived_at IS NULL" : ""}
        GROUP BY e.id
        HAVING COUNT(*) > 0 AND SUM(CASE WHEN t.status != 'DONE' THEN 1 ELSE 0 END) = 0
      )`,
    )
    .get(projectId) as { n: number } | undefined;

  return {
    exists: true,
    tasks,
    depStatuses,
    workspace_roots,
    session_prefs,
    platform_setup,
    done_epics_unarchived_count: Number(doneEpicCountRow?.n ?? 0),
  };
}
