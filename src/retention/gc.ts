import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { purgeOrphanEmbeddingChunks } from "../search/index.js";

/** Milestone `task_events.event` values preserved during Tier 2 history compaction. */
export const MILESTONE_TASK_EVENTS = [
  "created",
  "approved",
  "approve",
  "approve_plan",
  "done",
  "archived",
  "restored",
] as const;

export interface GcProjectOptions {
  dry_run?: boolean;
  compact_history?: boolean;
  active_embedding_model?: string | null;
  db_file_path?: string;
}

export interface GcProjectResult {
  dry_run: boolean;
  compact_history: boolean;
  compacted_task_count: number;
  deleted_task_events_count: number;
  purged_embedding_chunks_count: number;
  before_bytes: number | null;
  after_bytes: number | null;
  reclaimed_bytes: number | null;
  vacuumed: boolean;
}

function measureDbFileBytes(dbFilePath?: string): number | null {
  if (!dbFilePath) return null;
  try {
    let total = statSync(dbFilePath).size;
    for (const suffix of ["-wal", "-shm"]) {
      try {
        total += statSync(`${dbFilePath}${suffix}`).size;
      } catch {
        /* sidecar missing */
      }
    }
    return total;
  } catch {
    return null;
  }
}

function measurePragmaBytes(db: DatabaseSync): number | null {
  try {
    const countRow = db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined;
    const sizeRow = db.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined;
    if (typeof countRow?.page_count === "number" && typeof sizeRow?.page_size === "number") {
      return countRow.page_count * sizeRow.page_size;
    }
    return null;
  } catch {
    return null;
  }
}

const COMPACTABLE_TASK_SUBQUERY = `
  SELECT t.id
  FROM tasks t
  JOIN epics e ON e.project_id = t.project_id AND e.id = t.epic_id
  WHERE t.project_id = ?
    AND e.archived_at IS NOT NULL
    AND t.archived_at IS NOT NULL
    AND t.status = 'DONE'
    AND e.summary_json IS NOT NULL
`;

/**
 * Tier 2 history compaction: clear heavy blobs (`instruction`, `handoff_json`, `review_json`,
 * `feedback`, `scope_files_json`) and non-milestone `task_events` ONLY on archived `DONE` tasks
 * whose parent epic is archived and has `summary_json`. Always preserves `epics.*`,
 * `epic_summary_fts`, `tasks.id/epic_id/title/status/archived_at/integrated_commit_json`,
 * all `documents`, and milestone `task_events`.
 */
export function compactHistoryInProject(
  db: DatabaseSync,
  projectId: string,
  options: { dry_run?: boolean } = {},
): { compacted_task_count: number; deleted_task_events_count: number } {
  const dryRun = Boolean(options.dry_run);
  const milestonePlaceholders = MILESTONE_TASK_EVENTS.map(() => "?").join(", ");

  const taskCountRow = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM tasks t
       JOIN epics e ON e.project_id = t.project_id AND e.id = t.epic_id
       WHERE t.project_id = ?
         AND e.archived_at IS NOT NULL
         AND t.archived_at IS NOT NULL
         AND t.status = 'DONE'
         AND e.summary_json IS NOT NULL
         AND (
           t.instruction != ''
           OR t.handoff_json IS NOT NULL
           OR t.review_json IS NOT NULL
           OR t.feedback IS NOT NULL
           OR t.scope_files_json IS NOT NULL
         )`,
    )
    .get(projectId) as { n: number };

  const eventCountRow = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM task_events
       WHERE project_id = ?
         AND task_id IN (${COMPACTABLE_TASK_SUBQUERY})
         AND event NOT IN (${milestonePlaceholders})`,
    )
    .get(projectId, projectId, ...MILESTONE_TASK_EVENTS) as { n: number };

  const compactedTaskCount = taskCountRow.n;
  const deletedEventsCount = eventCountRow.n;

  if (dryRun || (compactedTaskCount === 0 && deletedEventsCount === 0)) {
    return {
      compacted_task_count: compactedTaskCount,
      deleted_task_events_count: deletedEventsCount,
    };
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    if (compactedTaskCount > 0) {
      db.prepare(
        `UPDATE tasks
         SET instruction = '',
             handoff_json = NULL,
             review_json = NULL,
             feedback = NULL,
             scope_files_json = NULL
         WHERE project_id = ?
           AND id IN (${COMPACTABLE_TASK_SUBQUERY})`,
      ).run(projectId, projectId);
    }
    if (deletedEventsCount > 0) {
      db.prepare(
        `DELETE FROM task_events
         WHERE project_id = ?
           AND task_id IN (${COMPACTABLE_TASK_SUBQUERY})
           AND event NOT IN (${milestonePlaceholders})`,
      ).run(projectId, projectId, ...MILESTONE_TASK_EVENTS);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return {
    compacted_task_count: compactedTaskCount,
    deleted_task_events_count: deletedEventsCount,
  };
}

/**
 * Tier 2 physical garbage collection (`catenext gc`):
 * optionally compacts archived DONE task history (`compact_history`), purges orphan
 * `embedding_chunks`, and runs `PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA optimize;`
 * when not in `dry_run` mode. Must be called outside any active SQLite transaction.
 */
export function gcProject(
  db: DatabaseSync,
  projectId: string,
  options: GcProjectOptions = {},
): GcProjectResult {
  const dryRun = Boolean(options.dry_run);
  const compactHistory = Boolean(options.compact_history);

  const beforeBytes = measureDbFileBytes(options.db_file_path) ?? measurePragmaBytes(db);

  const compacted = compactHistory
    ? compactHistoryInProject(db, projectId, { dry_run: dryRun })
    : { compacted_task_count: 0, deleted_task_events_count: 0 };

  const purgedEmbeddings = purgeOrphanEmbeddingChunks(db, projectId, {
    activeModel: options.active_embedding_model,
    dryRun,
  });

  let vacuumed = false;
  if (!dryRun) {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("VACUUM;");
    db.exec("PRAGMA optimize;");
    vacuumed = true;
  }

  const afterBytes = dryRun
    ? beforeBytes
    : (measureDbFileBytes(options.db_file_path) ?? measurePragmaBytes(db));

  const reclaimedBytes =
    beforeBytes !== null && afterBytes !== null ? Math.max(0, beforeBytes - afterBytes) : null;

  return {
    dry_run: dryRun,
    compact_history: compactHistory,
    compacted_task_count: compacted.compacted_task_count,
    deleted_task_events_count: compacted.deleted_task_events_count,
    purged_embedding_chunks_count: purgedEmbeddings,
    before_bytes: beforeBytes,
    after_bytes: afterBytes,
    reclaimed_bytes: reclaimedBytes,
    vacuumed,
  };
}
