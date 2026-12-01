import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hasSymbolsFts, symbolSearchTokens } from "../db/fts-migrate.js";
import { checkpointWalAndClose, openDatabaseAt } from "../db/open.js";

import { parseSymbolReferences, SFC_EXT, TS_JS_EXT } from "./parser.js";
import type { TsJsSymbolRef } from "./parser-ts-js.js";
import { createTsResolutionContext, resolveImport } from "./resolvers/index.js";

export const GRAPH_PARSER_VERSION = 3;

export const FILE_EDGE_KINDS_SQL = "('imports', 'reexport')";

export function graphParserVersionKey(projectId: string): string {
  // The legacy DB-wide marker cannot prove freshness for any one project.
  return `graph_parser_version:${projectId}`;
}

export function isGraphParserCurrent(db: DatabaseSync, projectId: string): boolean {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(graphParserVersionKey(projectId));
  const version = Number(row?.value);
  return Number.isFinite(version) && version >= GRAPH_PARSER_VERSION;
}

export function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function withDatabase<T>(dbOrPath: DatabaseSync | string, fn: (db: DatabaseSync) => T): T {
  if (typeof dbOrPath !== "string") return fn(dbOrPath);
  const db = openDatabaseAt(dbOrPath);
  try {
    return fn(db);
  } finally {
    checkpointWalAndClose(db);
  }
}

export async function withDatabaseAsync<T>(
  dbOrPath: DatabaseSync | string,
  fn: (db: DatabaseSync) => Promise<T>,
): Promise<T> {
  if (typeof dbOrPath !== "string") return fn(dbOrPath);
  const db = openDatabaseAt(dbOrPath);
  try {
    return await fn(db);
  } finally {
    checkpointWalAndClose(db);
  }
}

export type GraphIndexResult = {
  files: number;
  symbols: number;
  edges: number;
};

export type GraphIndexOptions = {
  maxFileBytes?: number;
  rebuildEdges?: boolean;
};

export type WalkedEntry = {
  rootId: string | null;
  absRoot: string;
  realRoot: string;
  prefix: string;
  full: string;
  relInRoot: string;
  rel: string;
  ext: string;
  mtimeMs: number;
};

export type ExistingFileRow = {
  id: number;
  root_id: string | null;
  path: string;
  hash: string | null;
  mtime_ms: number | null;
};

export type ResolvedEdgeTarget = {
  to: string;
  kind: "imports" | "reexport";
};

export type GraphRootDirs = Array<{ rootId: string | null; dir: string }>;

export function readGraphCounts(db: DatabaseSync, projectId: string): GraphIndexResult {
  const totalFiles = (
    db.prepare("SELECT COUNT(*) AS c FROM files WHERE project_id = ?").get(projectId) as {
      c: number;
    }
  ).c;
  const totalSymbols = (
    db.prepare("SELECT COUNT(*) AS c FROM symbols WHERE project_id = ?").get(projectId) as {
      c: number;
    }
  ).c;
  const totalEdges = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM edges WHERE project_id = ? AND kind IN ${FILE_EDGE_KINDS_SQL}`,
      )
      .get(projectId) as {
      c: number;
    }
  ).c;
  return { files: totalFiles, symbols: totalSymbols, edges: totalEdges };
}

export function getGraphCounts(
  dbOrPath: DatabaseSync | string,
  projectId: string,
): GraphIndexResult {
  return withDatabase(dbOrPath, (db) => readGraphCounts(db, projectId));
}

/** Prepare once per index transaction. FTS writes use the same rowid and lifetime as symbols. */
export function prepareSymbolWrites(db: DatabaseSync, projectId: string) {
  const fts = hasSymbolsFts(db);
  const deleteFts = fts
    ? db.prepare(`DELETE FROM symbols_fts WHERE rowid IN (
    SELECT id FROM symbols WHERE project_id = ? AND file_id = ?
  )`)
    : undefined;
  const insertFts = fts
    ? db.prepare(
        "INSERT INTO symbols_fts (rowid, project_id, name, kind, tokens) VALUES (?, ?, ?, ?, ?)",
      )
    : undefined;
  const remove = db.prepare("DELETE FROM symbols WHERE project_id = ? AND file_id = ?");
  const insert = db.prepare(
    "INSERT INTO symbols (project_id, file_id, name, kind, line) VALUES (?, ?, ?, ?, ?)",
  );
  return {
    clear(fileId: number) {
      deleteFts?.run(projectId, fileId);
      remove.run(projectId, fileId);
    },
    insert(fileId: number, { name, kind, line }: { name: string; kind: string; line: number }) {
      const row = insert.run(projectId, fileId, name, kind, line);
      insertFts?.run(row.lastInsertRowid, projectId, name, kind, symbolSearchTokens(name));
    },
  };
}

/** Sources that can gain/lose symbol edges without their own contents changing. */
export function findDependentSources(
  db: DatabaseSync,
  projectId: string,
  changedIds: Iterable<number>,
  hasAddedFiles: boolean,
): Set<number> {
  const sources = new Set<number>();
  const incoming = db.prepare(`SELECT DISTINCT from_file_id FROM edges
    WHERE project_id = ? AND to_file_id = ? AND from_file_id IS NOT NULL
      AND kind IN ${FILE_EDGE_KINDS_SQL}`);
  for (const id of changedIds) {
    for (const row of incoming.iterate(projectId, id)) sources.add(Number(row.from_file_id));
  }
  if (hasAddedFiles) {
    for (const row of db
      .prepare(`SELECT DISTINCT from_file_id FROM edges
      WHERE project_id = ? AND to_file_id IS NULL AND from_file_id IS NOT NULL
        AND kind IN ${FILE_EDGE_KINDS_SQL}`)
      .iterate(projectId)) {
      sources.add(Number(row.from_file_id));
    }
  }
  return sources;
}

/** Shared symbol-edge resolution and write path for both indexers. */
export function prepareSymbolEdgeWrites(db: DatabaseSync, projectId: string) {
  const insert = db.prepare(`INSERT INTO edges
    (project_id, kind, from_file_id, to_file_id, from_symbol_id, to_symbol_id, label)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const lookup = db.prepare(`SELECT id FROM symbols
    WHERE project_id = ? AND file_id = ? AND name = ? ORDER BY id LIMIT 2`);
  const lookupSource = db.prepare(`SELECT id FROM symbols
    WHERE project_id = ? AND file_id = ? AND line = ? AND (? IS NULL OR name = ?) ORDER BY id LIMIT 2`);
  return (
    fromId: number,
    refs: readonly ResolvedSymbolEdge[],
    idByPath: ReadonlyMap<string, number>,
  ): void => {
    const targets = new Map<string, number | null>();
    const sources = new Map<string, number | null>();
    for (const ref of refs) {
      const toId = idByPath.get(ref.to);
      if (toId === undefined) continue;
      const key = `${toId}\0${ref.imported}`;
      if (!targets.has(key)) {
        const rows = lookup.all(projectId, toId, ref.imported);
        targets.set(key, rows.length === 1 ? Number(rows[0]?.id) : null);
      }
      const target = targets.get(key);
      if (target == null) continue;
      let source: number | null = null;
      if (ref.fromLine !== undefined) {
        const sourceKey = `${ref.fromLine}\0${ref.fromName ?? ""}`;
        if (!sources.has(sourceKey)) {
          const name = ref.fromName ?? null;
          const rows = lookupSource.all(projectId, fromId, ref.fromLine, name, name);
          sources.set(sourceKey, rows.length === 1 ? Number(rows[0]?.id) : null);
        }
        source = sources.get(sourceKey) ?? null;
      }
      insert.run(projectId, ref.kind, fromId, toId, source, target, String(ref.line));
    }
  };
}

export type ResolvedSymbolEdge = Omit<TsJsSymbolRef, "spec"> & { to: string };

export function isSymbolReferenceSource(ext: string): boolean {
  return TS_JS_EXT.has(ext) || SFC_EXT.has(ext);
}

export function createSymbolEdgeResolver(knownFilesByRoot: Map<string | null, Set<string>>) {
  const contexts = new Map<string, ReturnType<typeof createTsResolutionContext>>();
  return (
    entry: Pick<WalkedEntry, "rootId" | "realRoot" | "prefix" | "full" | "relInRoot" | "ext">,
    content: string,
    symbols: ReadonlyArray<{ line: number }>,
  ): ResolvedSymbolEdge[] => {
    const refs = parseSymbolReferences(content, entry.ext, symbols);
    if (refs.length === 0) return [];
    let ctx = contexts.get(entry.realRoot);
    if (!ctx) {
      ctx = createTsResolutionContext(entry.realRoot);
      contexts.set(entry.realRoot, ctx);
    }
    const paths = new Map<string, string | null>();
    return refs.flatMap(({ spec, ...ref }) => {
      if (!paths.has(spec)) {
        paths.set(
          spec,
          resolveImport(
            entry.full,
            spec,
            entry.realRoot,
            knownFilesByRoot.get(entry.rootId),
            undefined,
            undefined,
            ctx,
          ),
        );
      }
      const to = paths.get(spec);
      if (!to || to === entry.relInRoot) return [];
      return [{ ...ref, to: entry.prefix ? `${entry.prefix}/${to}` : to }];
    });
  };
}
