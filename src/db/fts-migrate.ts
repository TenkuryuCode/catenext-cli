import type { DatabaseSync } from "node:sqlite";
import { splitIdentifierPart } from "../search/chunking.js";
import { CODE_SEARCH_FTS_SQL, EPIC_SUMMARY_FTS_SQL, SYMBOLS_FTS_SQL } from "./schema.js";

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

/** Check whether the `symbols_fts` virtual table is present in SQLite. */
export function hasSymbolsFts(db: DatabaseSync): boolean {
  return tableExists(db, "symbols_fts");
}

/**
 * Best-effort initialization of `symbols_fts`. Returns `false` cleanly if SQLite
 * was built without FTS5 so callers can fall back to `symbols.name` LIKE scans.
 */
export function tryEnableSymbolsFts(db: DatabaseSync, ftsSql: string = SYMBOLS_FTS_SQL): boolean {
  if (ftsSql === SYMBOLS_FTS_SQL && hasSymbolsFts(db)) return true;
  return tryEnableFts(db, ftsSql, "sp_symbols_fts5_init");
}

/**
 * FTS `tokens` column value for a symbol name: lowercased full name followed by its
 * camelCase / PascalCase / snake_case / digit-boundary parts (deduplicated, order kept).
 * Example: `parseHTTPRequest_v2` -> `parsehttprequest_v2 parse http request v 2`.
 */
export function symbolSearchTokens(name: string): string {
  const words = name.match(/[a-zA-Z0-9_\u00c0-\u024f]+/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): void => {
    if (token && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  };
  for (const word of words) {
    push(word.toLowerCase());
    for (const part of splitIdentifierPart(word)) push(part);
  }
  return out.join(" ");
}

/** Terms shared by the FTS query and token-scan fallback. */
export function symbolQueryTokens(query: string): string[] {
  const words = query.match(/[a-zA-Z0-9_\u00c0-\u024f]+/g) ?? [];
  return [...new Set(words.flatMap(splitIdentifierPart))];
}

/**
 * Rebuild `symbols_fts` from `symbols` (rowid = `symbols.id`). Idempotent: clears the
 * index first. Returns the number of indexed rows, or `0` if FTS5/symbols is unavailable.
 */
export function backfillSymbolsFts(db: DatabaseSync): number {
  if (!hasSymbolsFts(db) || !tableExists(db, "symbols")) return 0;
  db.exec("DELETE FROM symbols_fts");
  const rows = db
    .prepare("SELECT id, project_id, name, kind FROM symbols ORDER BY id")
    .all() as Array<{ id: number; project_id: string; name: string; kind: string }>;
  const insert = db.prepare(
    "INSERT INTO symbols_fts (rowid, project_id, name, kind, tokens) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(row.id, row.project_id, row.name, row.kind, symbolSearchTokens(row.name));
  }
  return rows.length;
}
