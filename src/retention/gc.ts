import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isWithin } from "../core/paths.js";
import { deleteTaskRun, listTaskRuns, type TaskRun } from "../db/task-run-store.js";
import { purgeOrphanEmbeddingChunks } from "../search/index.js";
import { DEFAULT_RUNS_DIR, RUNS_DIR_ENV } from "../task-run/log-store.js";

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
  /** Checkout whose run logs are cleaned. Without it, task runs and their logs are left alone. */
  repo_root?: string;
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
  /** Task runs removed: log directory, database rows, or both. Dry-run: would be removed. */
  deleted_task_runs_count: number;
  /** Size of the removed log files; not part of the database sizes above. */
  deleted_run_log_bytes: number;
  /** Runs that could not be cleaned; the next gc tries again. */
  failed_run_cleanup_count: number;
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

/** Runs kept per active task. */
export const KEEP_RUNS_PER_TASK = 3;
/** Runs of active tasks not updated for this long are removed, except the latest one. */
export const RUN_LOG_TTL_MS = 7 * 24 * 60 * 60_000;

const MINUTE_MS = 60_000;
/** Time a live run may need besides the step timeout: planning, fingerprints, the file lock. */
const ACTIVE_RUN_SLACK_MS = 10 * MINUTE_MS;
/** A run still writes `meta.json` and its report after the last step was recorded. */
const FINISHED_RUN_GRACE_MS = MINUTE_MS;
/** The runner creates the directory before the rows, so a new one is not yet an orphan. */
const ORPHAN_GRACE_MS = 60 * MINUTE_MS;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RUN_FILE = /^(?:[a-z0-9][a-z0-9_-]{0,63}\.log|meta\.json(?:\.tmp)?)$/;

interface RunCleanup {
  deleted: number;
  bytes: number;
  failed: number;
}

interface RunDir {
  path: string;
  /** Files written by the runner. Anything else is never touched. */
  files: string[];
  bytes: number;
  newest_ms: number;
  has_other_entries: boolean;
}

/** Real path of the runs directory, or null when there is none. Never creates it. */
function findRunsDir(root: string): string | null {
  const dir = resolve(root, process.env[RUNS_DIR_ENV]?.trim() || DEFAULT_RUNS_DIR);
  // The runner refuses such a directory, so whatever it contains is not a run log.
  if (!existsSync(dir) || isWithin(root, dir)) return null;
  return realpathSync(dir);
}

/** Names of real subdirectories (no links) that are UUIDs. */
function uuidDirs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && UUID.test(entry.name))
    .map((entry) => entry.name);
}

function readRunDir(path: string): RunDir {
  const run: RunDir = {
    path,
    files: [],
    bytes: 0,
    newest_ms: lstatSync(path).mtimeMs,
    has_other_entries: false,
  };
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isFile() || !RUN_FILE.test(entry.name)) {
      run.has_other_entries = true;
      continue;
    }
    const file = join(path, entry.name);
    const { size, mtimeMs } = lstatSync(file);
    run.files.push(file);
    run.bytes += size;
    run.newest_ms = Math.max(run.newest_ms, mtimeMs);
  }
  return run;
}

/**
 * True while a run may still be executing. The runner updates a run when it starts and after each
 * step, so an unfinished run is live until the longest pending step would have timed out.
 */
function mayBeActive(run: TaskRun, now: number): boolean {
  const updated = Date.parse(run.updated_at);
  if (Number.isNaN(updated)) return true;
  const pending = run.steps.filter((step) => step.status === "PENDING");
  if (run.steps.some((step) => step.status === "FAIL") || pending.length === 0) {
    return now < updated + FINISHED_RUN_GRACE_MS;
  }
  const timeouts = pending.map(
    (step) => Number((step.spec as { timeout_s?: unknown } | null)?.timeout_s) || 0,
  );
  return now < updated + Math.max(...timeouts) * 1000 + ACTIVE_RUN_SLACK_MS;
}

/**
 * Whether the runs of a task are still needed. A database and a runs directory can serve several
 * projects, so a task missing here is "ended" only with proof that this project deleted it: its
 * `cancel` event. Otherwise it is "unknown" and its logs are kept.
 */
function taskState(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): "active" | "ended" | "unknown" {
  const task = db
    .prepare(
      `SELECT t.status, COALESCE(t.archived_at, e.archived_at) AS archived_at
       FROM tasks t LEFT JOIN epics e ON e.project_id = t.project_id AND e.id = t.epic_id
       WHERE t.project_id = ? AND t.id = ?`,
    )
    .get(projectId, taskId);
  if (task) return task.status === "DONE" || task.archived_at !== null ? "ended" : "active";
  if (db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(taskId)) return "unknown";
  const cancelled = db
    .prepare("SELECT 1 FROM task_events WHERE project_id = ? AND task_id = ? AND event = 'cancel'")
    .get(projectId, taskId);
  return cancelled ? "ended" : "unknown";
}

/**
 * Remove run logs together with their rows: all runs of DONE, archived and cancelled tasks, and for
 * other tasks those beyond the latest {@link KEEP_RUNS_PER_TASK} or older than
 * {@link RUN_LOG_TTL_MS}. The latest run of an active task stays, because `--resume` continues it.
 * Runs that may be executing always stay. Evidence of a DONE task is kept in its handoff.
 */
function cleanTaskRuns(
  db: DatabaseSync,
  projectId: string,
  root: string,
  dryRun: boolean,
): RunCleanup {
  const now = Date.now();
  const result: RunCleanup = { deleted: 0, bytes: 0, failed: 0 };
  const attempt = (fn: () => void) => {
    try {
      fn();
    } catch {
      result.failed += 1;
    }
  };

  /** Files go first: if that fails the rows stay, and the next gc finds the run again. */
  const remove = (dir: RunDir | null, runId: string | null) => {
    if (!dryRun) {
      for (const file of dir?.files ?? []) unlinkSync(file);
      if (dir && !dir.has_other_entries) rmdirSync(dir.path);
      if (runId) deleteTaskRun(db, projectId, runId);
    }
    result.deleted += 1;
    result.bytes += dir?.bytes ?? 0;
  };

  const cleanTask = (taskId: string, taskDir: string | null) => {
    const state = taskState(db, projectId, taskId);
    if (state === "unknown") return;
    const runs = listTaskRuns(db, projectId, taskId);
    const onDisk = new Set(taskDir ? uuidDirs(taskDir) : []);
    const readDir = (runId: string) =>
      taskDir && onDisk.has(runId) ? readRunDir(join(taskDir, runId)) : null;

    for (const [index, run] of runs.entries()) {
      const expired = now - Date.parse(run.updated_at) > RUN_LOG_TTL_MS;
      const wanted =
        state === "active" && (index === 0 || (index < KEEP_RUNS_PER_TASK && !expired));
      if (wanted || mayBeActive(run, now)) continue;
      attempt(() => {
        const dir = readDir(run.run_id);
        // Logs written from another checkout or runs directory are cleaned from there.
        const elsewhere = run.steps.some(
          ({ log_path }) =>
            log_path && existsSync(log_path) && !(dir && isWithin(log_path, dir.path)),
        );
        if (!elsewhere) remove(dir, run.run_id);
      });
    }

    const known = new Set(runs.map((run) => run.run_id));
    const orphanAge = state === "active" ? RUN_LOG_TTL_MS : ORPHAN_GRACE_MS;
    for (const runId of onDisk) {
      if (known.has(runId)) continue;
      attempt(() => {
        // The same task id can exist in another project of this database.
        if (db.prepare("SELECT 1 FROM task_run_plans WHERE run_id = ?").get(runId)) return;
        const dir = readDir(runId);
        if (!dir || now - dir.newest_ms <= orphanAge) return;
        if (dir.files.length > 0 || !dir.has_other_entries) remove(dir, null);
      });
    }
    if (!dryRun && taskDir && onDisk.size > 0 && readdirSync(taskDir).length === 0) {
      rmdirSync(taskDir);
    }
  };

  attempt(() => {
    const runsDir = findRunsDir(root);
    const onDisk = new Set(runsDir ? uuidDirs(runsDir) : []);
    const stored = db
      .prepare("SELECT DISTINCT task_id FROM task_run_plans WHERE project_id = ?")
      .all(projectId)
      .map((row) => String(row.task_id));
    for (const taskId of new Set([...stored, ...onDisk])) {
      const taskDir = runsDir && onDisk.has(taskId) ? join(runsDir, taskId) : null;
      attempt(() => cleanTask(taskId, taskDir));
    }
  });
  return result;
}

/**
 * Tier 2 physical garbage collection (`catenext gc`):
 * optionally compacts archived DONE task history (`compact_history`), purges orphan
 * `embedding_chunks`, removes old task runs with their logs, and runs `PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA optimize;`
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

  const runs = options.repo_root
    ? cleanTaskRuns(db, projectId, options.repo_root, dryRun)
    : { deleted: 0, bytes: 0, failed: 0 };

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
    deleted_task_runs_count: runs.deleted,
    deleted_run_log_bytes: runs.bytes,
    failed_run_cleanup_count: runs.failed,
  };
}
