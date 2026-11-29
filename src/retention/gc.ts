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
  /**
   * Dry-run: estimate of bytes a real run would free (freelist pages + payload bytes of rows
   * that would be cleared/deleted). Real run: equals `reclaimed_bytes`.
   */
  estimated_reclaimed_bytes: number | null;
  vacuumed: boolean;
}

/**
 * Size of the main database file only. WAL/SHM sidecars are excluded on purpose: stale WAL
 * frames inflate the figure without representing reclaimable database content. Callers
 * checkpoint (TRUNCATE) first so the main file reflects all committed pages.
 */
function measureDbFileBytes(dbFilePath?: string): number | null {
  if (!dbFilePath) return null;
  try {
    return statSync(dbFilePath).size;
  } catch {
    return null;
  }
}

function checkpointQuietly(db: DatabaseSync): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    /* read-only / busy connection: fall back to measuring the main file as-is */
  }
}

function pragmaInt(db: DatabaseSync, name: string): number {
  try {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined;
    const v = row ? Object.values(row)[0] : 0;
    return typeof v === "number" ? v : 0;
  } catch {
    return 0;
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
): { compacted_task_count: number; deleted_task_events_count: number; payload_bytes: number } {
  const dryRun = Boolean(options.dry_run);
  const milestonePlaceholders = MILESTONE_TASK_EVENTS.map(() => "?").join(", ");

  const TASK_HAS_PAYLOAD = `(
    t.instruction != ''
    OR t.handoff_json IS NOT NULL
    OR t.review_json IS NOT NULL
    OR t.feedback IS NOT NULL
    OR t.scope_files_json IS NOT NULL
  )`;

  const tasksWhere = `
    FROM tasks t
    JOIN epics e ON e.project_id = t.project_id AND e.id = t.epic_id
    WHERE t.project_id = ?
      AND e.archived_at IS NOT NULL
      AND t.archived_at IS NOT NULL
      AND t.status = 'DONE'
      AND e.summary_json IS NOT NULL
      AND ${TASK_HAS_PAYLOAD}`;

  const eventsWhere = `
    FROM task_events
    WHERE project_id = ?
      AND task_id IN (${COMPACTABLE_TASK_SUBQUERY})
      AND event NOT IN (${milestonePlaceholders})`;

  const countAndBytes = () => {
    const t = db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(length(t.instruction) + COALESCE(length(t.handoff_json), 0)
                  + COALESCE(length(t.review_json), 0) + COALESCE(length(t.feedback), 0)
                  + COALESCE(length(t.scope_files_json), 0)), 0) AS bytes
         ${tasksWhere}`,
      )
      .get(projectId) as { n: number; bytes: number };
    const ev = db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(length(event) + length(actor) + COALESCE(length(note), 0)
                  + COALESCE(length(detail_json), 0) + length(created_at)), 0) AS bytes
         ${eventsWhere}`,
      )
      .get(projectId, projectId, ...MILESTONE_TASK_EVENTS) as { n: number; bytes: number };
    return { tasks: t, events: ev };
  };

  if (dryRun) {
    const { tasks, events } = countAndBytes();
    return {
      compacted_task_count: tasks.n,
      deleted_task_events_count: events.n,
      payload_bytes: tasks.bytes + events.bytes,
    };
  }

  // Counts come from the statements' own `.changes` inside one write transaction, so they
  // always match what was actually modified (no pre-count / UPDATE filter drift).
  db.exec("BEGIN IMMEDIATE");
  try {
    const events = db
      .prepare(`DELETE FROM task_events WHERE rowid IN (SELECT rowid ${eventsWhere})`)
      .run(projectId, projectId, ...MILESTONE_TASK_EVENTS);
    const tasks = db
      .prepare(
        `UPDATE tasks
         SET instruction = '',
             handoff_json = NULL,
             review_json = NULL,
             feedback = NULL,
             scope_files_json = NULL
         WHERE project_id = ?
           AND id IN (SELECT t.id ${tasksWhere})`,
      )
      .run(projectId, projectId);
    db.exec("COMMIT");
    return {
      compacted_task_count: Number(tasks.changes),
      deleted_task_events_count: Number(events.changes),
      payload_bytes: 0,
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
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

  // Fold committed WAL frames into the main file first so before_bytes is not inflated by
  // stale WAL pages (in dry-run too: a checkpoint changes no logical data).
  checkpointQuietly(db);
  const beforeBytes = measureDbFileBytes(options.db_file_path) ?? measurePragmaBytes(db);
  const pageSize = pragmaInt(db, "page_size");
  const freelistBytes = pragmaInt(db, "freelist_count") * pageSize;

  const compacted = compactHistory
    ? compactHistoryInProject(db, projectId, { dry_run: dryRun })
    : { compacted_task_count: 0, deleted_task_events_count: 0, payload_bytes: 0 };

  const purgedEmbeddings = purgeOrphanEmbeddingChunks(db, projectId, {
    activeModel: options.active_embedding_model,
    dryRun,
  });

  let vacuumed = false;
  if (!dryRun) {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("VACUUM;");
    db.exec("PRAGMA optimize;");
    // In WAL mode VACUUM writes the rebuilt database into the -wal sidecar; checkpoint it back
    // into the main file before measuring, or after_bytes double-counts the whole database.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    vacuumed = true;
  }

  const afterBytes = dryRun
    ? beforeBytes
    : (measureDbFileBytes(options.db_file_path) ?? measurePragmaBytes(db));

  const reclaimedBytes =
    beforeBytes !== null && afterBytes !== null ? Math.max(0, beforeBytes - afterBytes) : null;

  // Dry-run estimate: pages already on the freelist plus raw payload bytes of rows that would be
  // cleared (excludes embedding vectors and B-tree/page overhead, so it is a lower-bound-ish hint).
  const estimatedReclaimedBytes = dryRun ? freelistBytes + compacted.payload_bytes : reclaimedBytes;

  return {
    dry_run: dryRun,
    compact_history: compactHistory,
    compacted_task_count: compacted.compacted_task_count,
    deleted_task_events_count: compacted.deleted_task_events_count,
    purged_embedding_chunks_count: purgedEmbeddings,
    before_bytes: beforeBytes,
    after_bytes: afterBytes,
    reclaimed_bytes: reclaimedBytes,
    estimated_reclaimed_bytes: estimatedReclaimedBytes,
    vacuumed,
  };
}
