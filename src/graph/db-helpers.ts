import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { checkpointWalAndClose, openDatabaseAt } from "../db/open.js";

export const GRAPH_PARSER_VERSION = 2;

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
    db.prepare("SELECT COUNT(*) AS c FROM edges WHERE project_id = ?").get(projectId) as {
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
