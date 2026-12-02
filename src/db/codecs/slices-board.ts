import type { DatabaseSync } from "node:sqlite";
import type { Persona } from "@catenext/shared";
import type { LocalTask } from "../../core/state.js";
import {
  epicsSelectSql,
  parseEpicSummary,
  parseJson,
  parsePlatformDisplayNames,
  parsePlatformModels,
  personasSelectSql,
  tableColumnNames,
} from "./schema.js";

export function loadTaskDepsForIds(
  db: DatabaseSync,
  projectId: string,
  taskIds: readonly string[],
): Map<string, string[]> {
  const depsByTask = new Map<string, string[]>();
  const uniqueIds = [...new Set(taskIds)];
  if (uniqueIds.length === 0) return depsByTask;
  const CHUNK = 400;
  for (let i = 0; i < uniqueIds.length; i += CHUNK) {
    const slice = uniqueIds.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT task_id, depends_on FROM task_deps
         WHERE project_id = ? AND task_id IN (${placeholders})
         ORDER BY task_id, depends_on`,
      )
      .all(projectId, ...slice) as { task_id: string; depends_on: string }[];
    for (const row of rows) {
      const list = depsByTask.get(row.task_id) ?? [];
      list.push(row.depends_on);
      depsByTask.set(row.task_id, list);
    }
  }
  return depsByTask;
}

export function loadTaskStatusesForIds(
  db: DatabaseSync,
  projectId: string,
  taskIds: readonly string[],
): Map<string, LocalTask["status"]> {
  const statuses = new Map<string, LocalTask["status"]>();
  const uniqueIds = [...new Set(taskIds)];
  if (uniqueIds.length === 0) return statuses;
  const CHUNK = 400;
  for (let i = 0; i < uniqueIds.length; i += CHUNK) {
    const slice = uniqueIds.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT id, status FROM tasks
         WHERE project_id = ? AND id IN (${placeholders})`,
      )
      .all(projectId, ...slice) as { id: string; status: LocalTask["status"] }[];
    for (const row of rows) {
      statuses.set(row.id, row.status);
    }
  }
  return statuses;
}

export interface EpicSummaryRow {
  id: string;
  title: string;
  description: string | null;
  task_counts: Record<string, number>;
  archived_at?: string;
  summary_version?: number;
  summary_updated_at?: string;
}

/** Narrow SQL read of epic metadata and grouped task status counts without hydrating tasks or documents. */
export function loadEpicSummaries(
  db: DatabaseSync,
  projectId: string,
  includeArchived = false,
): EpicSummaryRow[] {
  const epicCols = tableColumnNames(db, "epics");
  const hasEpicArchivedAt = epicCols.has("archived_at");
  const epicWhere =
    !includeArchived && hasEpicArchivedAt
      ? "WHERE project_id = ? AND archived_at IS NULL"
      : "WHERE project_id = ?";
  const epicSelect = epicsSelectSql(db);
  const epicRows = db
    .prepare(`SELECT ${epicSelect} FROM epics ${epicWhere} ORDER BY title, id`)
    .all(projectId) as {
    id: string;
    title: string;
    description: string | null;
    summary_json?: string | null;
    archived_at?: string | null;
  }[];
  if (epicRows.length === 0) return [];

  const hasTaskArchivedAt = tableColumnNames(db, "tasks").has("archived_at");
  const taskWhere =
    !includeArchived && hasTaskArchivedAt
      ? "WHERE project_id = ? AND archived_at IS NULL"
      : "WHERE project_id = ?";
  const countRows = db
    .prepare(
      `SELECT epic_id, status, COUNT(*) AS n
       FROM tasks
       ${taskWhere}
       GROUP BY epic_id, status`,
    )
    .all(projectId) as { epic_id: string; status: string; n: number }[];

  const countsByEpic = new Map<string, Record<string, number>>();
  for (const row of countRows) {
    let entry = countsByEpic.get(row.epic_id);
    if (!entry) {
      entry = {};
      countsByEpic.set(row.epic_id, entry);
    }
    entry[row.status] = Number(row.n);
  }

  return epicRows.map((row) => {
    const summary = parseEpicSummary(row.summary_json);
    const archivedAt =
      typeof row.archived_at === "string" && row.archived_at.length > 0
        ? row.archived_at
        : undefined;
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      task_counts: countsByEpic.get(row.id) ?? {},
      ...(archivedAt ? { archived_at: archivedAt } : {}),
      ...(summary
        ? {
            summary_version: summary.version,
            summary_updated_at: summary.updated_at,
          }
        : {}),
    };
  });
}

export interface BoardSliceFilters {
  includeArchived?: boolean;
  epicId?: string;
  taskId?: string;
  status?: readonly string[];
  compact?: boolean;
  nowMs?: number;
}

export interface BoardSliceTask {
  id: string;
  epicId: string;
  title: string;
  status: LocalTask["status"];
  role: string | null;
  target: string | null;
  persona: string | null;
  dependencies: string[];
  isReady: boolean;
  stale: boolean;
  revision: number;
  lease?: LocalTask["lease"];
  blocker?: LocalTask["blocker"];
  archived_at?: string;
  /** Hanya diisi saat filter `taskId` diberikan. */
  handoff?: LocalTask["handoff"];
}

export interface BoardSlice {
  epics: EpicSummaryRow[];
  tasks: BoardSliceTask[];
  repos: string[];
  personas: Persona[];
}

/** Narrow SQL read for `get_project_board` without hydrating `documents`, `instruction`, `handoff_json`, or `review_json`. */
export function loadBoardSlice(
  db: DatabaseSync,
  projectId: string,
  filters: BoardSliceFilters = {},
): BoardSlice {
  const includeArchived = Boolean(filters.includeArchived);
  const compact = Boolean(filters.compact);
  const epics = loadEpicSummaries(db, projectId, includeArchived).filter(
    (epic) => !filters.epicId || epic.id === filters.epicId,
  );

  const taskCols = tableColumnNames(db, "tasks");
  const epicCols = tableColumnNames(db, "epics");
  const hasTaskArchivedAt = taskCols.has("archived_at");
  const hasEpicArchivedAt = epicCols.has("archived_at");

  const joinEpic = !includeArchived && hasEpicArchivedAt;
  const selectCols = [
    "t.id",
    "t.epic_id",
    "t.title",
    "t.status",
    "t.role",
    "t.target",
    "t.persona",
    "t.stale",
    "t.revision",
    "t.lease_json",
    "t.blocker_json",
    ...(filters.taskId && taskCols.has("handoff_json") ? ["t.handoff_json"] : []),
    ...(hasTaskArchivedAt ? ["t.archived_at"] : []),
  ].join(", ");

  const where: string[] = ["t.project_id = ?"];
  const params: Array<string | number> = [projectId];
  if (!includeArchived && hasTaskArchivedAt) where.push("t.archived_at IS NULL");
  if (joinEpic) where.push("e.archived_at IS NULL");
  if (filters.epicId) {
    where.push("t.epic_id = ?");
    params.push(filters.epicId);
  }
  if (filters.taskId) {
    where.push("t.id = ?");
    params.push(filters.taskId);
  }
  if (filters.status && filters.status.length > 0) {
    const placeholders = filters.status.map(() => "?").join(", ");
    where.push(`t.status IN (${placeholders})`);
    params.push(...filters.status);
  }

  const fromClause = joinEpic
    ? "FROM tasks t JOIN epics e ON e.project_id = t.project_id AND e.id = t.epic_id"
    : "FROM tasks t";

  const taskRows = db
    .prepare(
      `SELECT ${selectCols}
       ${fromClause}
       WHERE ${where.join(" AND ")}
       ORDER BY t.position, t.rowid`,
    )
    .all(...params) as Array<{
    id: string;
    epic_id: string;
    title: string;
    status: LocalTask["status"];
    role: string | null;
    target: string | null;
    persona: string | null;
    stale: number;
    revision: number;
    lease_json: string | null;
    blocker_json: string | null;
    handoff_json?: string | null;
    archived_at?: string | null;
  }>;

  const taskIds = taskRows.map((row) => row.id);
  const depsByTask = loadTaskDepsForIds(db, projectId, taskIds);

  const statusById = new Map<string, LocalTask["status"]>();
  const missingDepIds: string[] = [];
  for (const row of taskRows) statusById.set(row.id, row.status);
  for (const deps of depsByTask.values()) {
    for (const depId of deps) {
      if (!statusById.has(depId)) missingDepIds.push(depId);
    }
  }
  if (missingDepIds.length > 0) {
    for (const [id, status] of loadTaskStatusesForIds(db, projectId, missingDepIds)) {
      statusById.set(id, status);
    }
  }

  const nowMs = filters.nowMs ?? Date.now();
  const tasks: BoardSliceTask[] = taskRows.map((row) => {
    const deps = depsByTask.get(row.id) ?? [];
    const lease = parseJson<LocalTask["lease"] | undefined>(row.lease_json, undefined);
    const activeLease = lease && Date.parse(lease.expiresAt) > nowMs ? lease : undefined;
    const blocker = parseJson<LocalTask["blocker"] | undefined>(row.blocker_json, undefined);
    const archivedAt =
      typeof row.archived_at === "string" && row.archived_at.length > 0
        ? row.archived_at
        : undefined;
    const handoff = row.handoff_json
      ? parseJson<LocalTask["handoff"] | undefined>(row.handoff_json, undefined)
      : undefined;
    const claimableStatus = row.status === "TODO" || row.status === "REVISION_REQUESTED";
    const isReady =
      claimableStatus && !activeLease && deps.every((depId) => statusById.get(depId) === "DONE");

    return {
      id: row.id,
      epicId: row.epic_id,
      title: row.title,
      status: row.status,
      role: row.role ?? null,
      target: row.target ?? null,
      persona: row.persona ?? null,
      dependencies: deps,
      isReady,
      stale: Boolean(row.stale),
      revision: Number(row.revision),
      ...(activeLease ? { lease: activeLease } : {}),
      ...(blocker ? { blocker } : {}),
      ...(archivedAt ? { archived_at: archivedAt } : {}),
      ...(handoff ? { handoff } : {}),
    };
  });

  // Compact skips persona/repo reads unless the board may render as empty state
  // (no task/status filter and no active rows); buildBoardOutput makes the final call.
  const maybeEmptyBoard =
    !filters.taskId && !filters.status?.length && tasks.every((task) => task.status === "DONE");
  if (compact && !maybeEmptyBoard) return { epics, tasks, repos: [], personas: [] };

  const personaSelect = personasSelectSql(db);
  const personaRows = db
    .prepare(`SELECT ${personaSelect} FROM personas WHERE project_id = ? ORDER BY alias`)
    .all(projectId) as {
    alias: string;
    role: string;
    rules_json: string;
    platform_models_json?: string | null;
    platform_display_names_json?: string | null;
  }[];
  const personaRepoRows = db
    .prepare("SELECT alias, repo FROM persona_repos WHERE project_id = ? ORDER BY alias, repo")
    .all(projectId) as { alias: string; repo: string }[];
  const reposByPersona = new Map<string, string[]>();
  const repoSet = new Set<string>();
  for (const row of personaRepoRows) {
    const list = reposByPersona.get(row.alias) ?? [];
    list.push(row.repo);
    reposByPersona.set(row.alias, list);
    repoSet.add(row.repo);
  }
  const personas: Persona[] = personaRows.map((row) => {
    const platformModels = parsePlatformModels(row.platform_models_json);
    const platformDisplayNames = parsePlatformDisplayNames(row.platform_display_names_json);
    return {
      alias: row.alias,
      role: row.role as Persona["role"],
      rules: parseJson<string[]>(row.rules_json, []),
      repos: reposByPersona.get(row.alias) ?? [],
      ...(platformModels ? { platform_models: platformModels } : {}),
      ...(platformDisplayNames ? { platform_display_names: platformDisplayNames } : {}),
    };
  });

  const projectRepos = db
    .prepare("SELECT repo FROM project_repos WHERE project_id = ? ORDER BY repo")
    .all(projectId) as { repo: string }[];
  for (const row of projectRepos) repoSet.add(row.repo);
  const taskTargets = db
    .prepare("SELECT DISTINCT target FROM tasks WHERE project_id = ? AND target IS NOT NULL")
    .all(projectId) as { target: string }[];
  for (const row of taskTargets) repoSet.add(row.target);

  return { epics, tasks, repos: [...repoSet].sort(), personas };
}
