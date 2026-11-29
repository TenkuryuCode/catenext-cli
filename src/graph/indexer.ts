import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_SKIP_DIRS,
  readBoundedUtf8File,
  walkWorkspaceFiles,
} from "../workspace/index.js";
import { collectRootTargets } from "../workspace/roots.js";
import {
  type ExistingFileRow,
  GRAPH_PARSER_VERSION,
  type GraphIndexOptions,
  type GraphIndexResult,
  graphParserVersionKey,
  hash,
  isGraphParserCurrent,
  type ResolvedEdgeTarget,
  readGraphCounts,
  type WalkedEntry,
  withDatabaseAsync,
} from "./db-helpers.js";
import { clearGraphFreshnessCache } from "./freshness.js";
import { createImportResolver } from "./indexer-resolver.js";
import { CODE_EXT, parseSymbols } from "./parser.js";

export async function indexProjectGraph(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  root: string,
  options: GraphIndexOptions = {},
): Promise<GraphIndexResult> {
  clearGraphFreshnessCache(projectId);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  return withDatabaseAsync(dbOrPath, async (db) => {
    const registeredRoots = db
      .prepare("SELECT id, path, label FROM workspace_roots WHERE project_id = ? ORDER BY path")
      .all(projectId) as Array<{ id: string; path: string; label: string | null }>;
    const targets = await collectRootTargets(root, registeredRoots);

    const entries: WalkedEntry[] = [];
    const knownFilesByRoot = new Map<string | null, Set<string>>();

    for (const target of targets) {
      const { realRoot, files: walkedFiles } = await walkWorkspaceFiles(target.absRoot, {
        extensions: CODE_EXT,
        skipDirs: DEFAULT_SKIP_DIRS,
        skipDotEntries: true,
        maxFileBytes,
        honorGitignore: true,
      });
      const rootKnown = new Set<string>();
      for (const file of walkedFiles) {
        const relInRoot = file.rel;
        const rel = target.prefix ? `${target.prefix}/${relInRoot}` : relInRoot;
        rootKnown.add(relInRoot);
        entries.push({
          rootId: target.rootId,
          absRoot: target.absRoot,
          realRoot,
          prefix: target.prefix,
          full: file.full,
          relInRoot,
          rel,
          ext: file.ext,
          mtimeMs: file.mtimeMs,
        });
      }
      knownFilesByRoot.set(target.rootId, rootKnown);
    }

    const knownFiles = new Set(entries.map((entry) => entry.rel));
    const existingRows = db
      .prepare("SELECT id, root_id, path, hash, mtime_ms FROM files WHERE project_id = ?")
      .all(projectId) as ExistingFileRow[];
    const existingByPath = new Map(existingRows.map((row) => [row.path, row]));
    const needsParserUpgrade = !isGraphParserCurrent(db, projectId);

    const legacyReexportFileIds = new Set<number>();
    if (!needsParserUpgrade && existingRows.length > 0) {
      const legacyRows = db
        .prepare(
          `SELECT DISTINCT e.from_file_id AS id
           FROM edges e
           WHERE e.project_id = ?
             AND e.kind = 'reexport'
             AND e.from_file_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM symbols s WHERE s.project_id = ? AND s.file_id = e.from_file_id
             )`,
        )
        .all(projectId, projectId) as Array<{ id: number }>;
      for (const row of legacyRows) legacyReexportFileIds.add(row.id);
    }

    const deletedIds: number[] = [];
    for (const row of existingRows) {
      if (!knownFiles.has(row.path)) deletedIds.push(row.id);
    }

    const edgeRefreshPaths = new Set<string>();
    if (!options.rebuildEdges && deletedIds.length > 0) {
      const placeholders = deletedIds.map(() => "?").join(", ");
      const affected = db
        .prepare(
          `SELECT DISTINCT f.path
           FROM edges e
           JOIN files f ON f.id = e.from_file_id
           WHERE e.project_id = ? AND e.to_file_id IN (${placeholders})`,
        )
        .all(projectId, ...deletedIds) as Array<{ path: string }>;
      for (const row of affected) {
        if (knownFiles.has(row.path)) edgeRefreshPaths.add(row.path);
      }
    }

    if (!options.rebuildEdges && entries.some((entry) => !existingByPath.has(entry.rel))) {
      const unresolved = db
        .prepare(
          `SELECT DISTINCT f.path
           FROM edges e
           JOIN files f ON f.id = e.from_file_id
           WHERE e.project_id = ? AND e.to_file_id IS NULL`,
        )
        .all(projectId) as Array<{ path: string }>;
      for (const row of unresolved) {
        if (knownFiles.has(row.path)) edgeRefreshPaths.add(row.path);
      }
    }

    const idByPath = new Map<string, number>();
    const mtimeOnlyUpdates: Array<{ id: number; rootId: string | null; mtimeMs: number }> = [];
    const newFiles: Array<{
      rootId: string | null;
      rel: string;
      hash: string;
      mtimeMs: number;
      symbols: Array<{ name: string; kind: string; line: number }>;
      imports: ResolvedEdgeTarget[];
    }> = [];
    const modifiedFiles: Array<{
      id: number;
      rootId: string | null;
      rel: string;
      hash: string;
      mtimeMs: number;
      symbols: Array<{ name: string; kind: string; line: number }>;
      imports: ResolvedEdgeTarget[];
    }> = [];
    const refreshedEdges: Array<{ id: number; imports: ResolvedEdgeTarget[] }> = [];

    const resolveImportsForEntry = createImportResolver(knownFilesByRoot);

    for (const entry of entries) {
      const existing = existingByPath.get(entry.rel);
      const forceReparse =
        existing !== undefined && (needsParserUpgrade || legacyReexportFileIds.has(existing.id));
      const refreshEdges = options.rebuildEdges || edgeRefreshPaths.has(entry.rel);
      if (
        !forceReparse &&
        !refreshEdges &&
        existing &&
        existing.mtime_ms === entry.mtimeMs &&
        existing.root_id === entry.rootId
      ) {
        idByPath.set(entry.rel, existing.id);
        continue;
      }

      const content = await readBoundedUtf8File(entry.full, entry.realRoot, maxFileBytes);
      if (content === null) {
        if (existing) deletedIds.push(existing.id);
        continue;
      }
      const contentHash = hash(content);
      if (!forceReparse && existing && existing.hash === contentHash) {
        idByPath.set(entry.rel, existing.id);
        if (existing.mtime_ms !== entry.mtimeMs || existing.root_id !== entry.rootId) {
          mtimeOnlyUpdates.push({ id: existing.id, rootId: entry.rootId, mtimeMs: entry.mtimeMs });
        }
        if (refreshEdges) {
          refreshedEdges.push({ id: existing.id, imports: resolveImportsForEntry(entry, content) });
        }
        continue;
      }

      const symbols = parseSymbols(content, entry.ext);
      const imports = resolveImportsForEntry(entry, content);

      if (!existing) {
        newFiles.push({
          rootId: entry.rootId,
          rel: entry.rel,
          hash: contentHash,
          mtimeMs: entry.mtimeMs,
          symbols,
          imports,
        });
      } else {
        idByPath.set(entry.rel, existing.id);
        modifiedFiles.push({
          id: existing.id,
          rootId: entry.rootId,
          rel: entry.rel,
          hash: contentHash,
          mtimeMs: entry.mtimeMs,
          symbols,
          imports,
        });
      }
    }

    const useSavepoint = typeof dbOrPath !== "string";
    db.exec(useSavepoint ? "SAVEPOINT graph_index" : "BEGIN IMMEDIATE");
    try {
      const deleteFile = db.prepare("DELETE FROM files WHERE project_id = ? AND id = ?");
      const updateMtime = db.prepare("UPDATE files SET root_id = ?, mtime_ms = ? WHERE id = ?");
      const updateFile = db.prepare(
        "UPDATE files SET root_id = ?, hash = ?, mtime_ms = ? WHERE id = ?",
      );
      const deleteSymbolsForFile = db.prepare(
        "DELETE FROM symbols WHERE project_id = ? AND file_id = ?",
      );
      const deleteEdgesForFile = db.prepare(
        "DELETE FROM edges WHERE project_id = ? AND from_file_id = ?",
      );
      const insertFile = db.prepare(
        "INSERT INTO files (project_id, root_id, path, hash, mtime_ms) VALUES (?, ?, ?, ?, ?) RETURNING id",
      );
      const insertSymbol = db.prepare(
        "INSERT INTO symbols (project_id, file_id, name, kind, line) VALUES (?, ?, ?, ?, ?)",
      );
      const insertEdge = db.prepare(
        "INSERT INTO edges (project_id, kind, from_file_id, to_file_id, label) VALUES (?, ?, ?, ?, ?)",
      );

      for (const id of deletedIds) deleteFile.run(projectId, id);
      for (const item of mtimeOnlyUpdates) updateMtime.run(item.rootId, item.mtimeMs, item.id);

      const pendingEdges: Array<{ fromId: number; to: string; kind: "imports" | "reexport" }> = [];

      for (const item of newFiles) {
        const row = insertFile.get(projectId, item.rootId, item.rel, item.hash, item.mtimeMs) as {
          id: number;
        };
        idByPath.set(item.rel, row.id);
        for (const symbol of item.symbols) {
          insertSymbol.run(projectId, row.id, symbol.name, symbol.kind, symbol.line);
        }
        for (const edge of item.imports) {
          pendingEdges.push({ fromId: row.id, to: edge.to, kind: edge.kind });
        }
      }

      for (const item of modifiedFiles) {
        updateFile.run(item.rootId, item.hash, item.mtimeMs, item.id);
        deleteSymbolsForFile.run(projectId, item.id);
        deleteEdgesForFile.run(projectId, item.id);
        for (const symbol of item.symbols) {
          insertSymbol.run(projectId, item.id, symbol.name, symbol.kind, symbol.line);
        }
        for (const edge of item.imports) {
          pendingEdges.push({ fromId: item.id, to: edge.to, kind: edge.kind });
        }
      }

      for (const item of refreshedEdges) {
        deleteEdgesForFile.run(projectId, item.id);
        for (const edge of item.imports) {
          pendingEdges.push({ fromId: item.id, to: edge.to, kind: edge.kind });
        }
      }

      for (const edge of pendingEdges) {
        const toId = idByPath.get(edge.to);
        insertEdge.run(projectId, edge.kind, edge.fromId, toId ?? null, edge.to);
      }

      db.prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(graphParserVersionKey(projectId), String(GRAPH_PARSER_VERSION));

      db.exec(useSavepoint ? "RELEASE SAVEPOINT graph_index" : "COMMIT");
    } catch (error) {
      db.exec(
        useSavepoint
          ? "ROLLBACK TO SAVEPOINT graph_index; RELEASE SAVEPOINT graph_index"
          : "ROLLBACK",
      );
      throw error;
    }

    return readGraphCounts(db, projectId);
  });
}
