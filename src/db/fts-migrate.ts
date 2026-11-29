import type { DatabaseSync } from "node:sqlite";
import { CODE_SEARCH_FTS_SQL, EPIC_SUMMARY_FTS_SQL } from "./schema.js";

export function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row);
}

/** Check whether the `code_search_fts` virtual table is present in SQLite. */
export function hasCodeSearchFts(db: DatabaseSync): boolean {
  return tableExists(db, "code_search_fts");
}

/** Check whether the `epic_summary_fts` virtual table is present in SQLite. */
export function hasEpicSummaryFts(db: DatabaseSync): boolean {
  return tableExists(db, "epic_summary_fts");
}

function tryEnableFts(db: DatabaseSync, ftsSql: string, savepointName: string): boolean {
  const inTx = db.isTransaction;
  db.exec(inTx ? `SAVEPOINT ${savepointName}` : "BEGIN IMMEDIATE");
  try {
    db.exec(ftsSql);
    db.exec(inTx ? `RELEASE SAVEPOINT ${savepointName}` : "COMMIT");
    return true;
  } catch (error) {
    db.exec(
      inTx
        ? `ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}`
        : "ROLLBACK",
    );
    const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (msg.includes("fts5") || msg.includes("no such module")) {
      return false;
    }
    throw error;
  }
}

/**
 * Best-effort initialization of `epic_summary_fts`. Returns `false` cleanly if SQLite
 * was built without FTS5 so callers can fall back to `epics.summary_json` scans.
 */
export function tryEnableEpicSummaryFts(
  db: DatabaseSync,
  ftsSql: string = EPIC_SUMMARY_FTS_SQL,
): boolean {
  if (ftsSql === EPIC_SUMMARY_FTS_SQL && hasEpicSummaryFts(db)) return true;
  return tryEnableFts(db, ftsSql, "sp_epic_fts5_init");
}

/**
 * Best-effort initialization of `code_search_fts`. Returns `false` cleanly if SQLite
 * was built without FTS5 so callers can fall back to `code_search_files`.
 */
export function tryEnableCodeSearchFts(
  db: DatabaseSync,
  ftsSql: string = CODE_SEARCH_FTS_SQL,
): boolean {
  if (ftsSql === CODE_SEARCH_FTS_SQL && hasCodeSearchFts(db)) return true;
  return tryEnableFts(db, ftsSql, "sp_fts5_init");
}
