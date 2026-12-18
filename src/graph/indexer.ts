import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_SKIP_DIRS,
  readBoundedUtf8File,
  walkWorkspaceFiles,
} from "../workspace/index.js";
import { collectRootTargets } from "../workspace/roots.js";
import {
  createSymbolEdgeResolver,
  type ExistingFileRow,
  findDependentSources,
  GRAPH_PARSER_VERSION,
  type GraphIndexOptions,
  type GraphIndexResult,
  graphParserVersionKey,
  hash,
  isGraphParserCurrent,
  isSymbolReferenceSource,
  prepareSymbolEdgeWrites,
  prepareSymbolWrites,
  type ResolvedEdgeTarget,
  type ResolvedSymbolEdge,
  readGraphCounts,
  type WalkedEntry,
  withDatabaseAsync,
} from "./db-helpers.js";
import { clearGraphFreshnessCache } from "./freshness.js";
import { createImportResolver } from "./indexer-resolver.js";
import { INDEXABLE_EXT, parseSymbols } from "./parser.js";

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
        extensions: INDEXABLE_EXT,
        skipDirs: DEFAULT_SKIP_DIRS,
        skipDotEntries: true,
        maxFileBytes,
        honorGitignore: true,
        excludeAbsDirs: target.excludeDirs,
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

    const hasAddedFiles = entries.some((entry) => !existingByPath.has(entry.rel));

    const idByPath = new Map<string, number>();
    const mtimeOnlyUpdates: Array<{ id: number; rootId: string | null; mtimeMs: number }> = [];
    const newFiles: Array<{
      rootId: string | null;
      rel: string;
      hash: string;
      mtimeMs: number;
      symbols: Array<{ name: string; kind: string; line: number }>;
      imports: ResolvedEdgeTarget[];
      refs: ResolvedSymbolEdge[];
    }> = [];
    const modifiedFiles: Array<{
      id: number;
      rootId: string | null;
      rel: string;
      hash: string;
      mtimeMs: number;
      symbols: Array<{ name: string; kind: string; line: number }>;
      imports: ResolvedEdgeTarget[];
      refs: ResolvedSymbolEdge[];
    }> = [];
    const refreshedEdges: Array<{
      id: number;
      imports: ResolvedEdgeTarget[];
      refs: ResolvedSymbolEdge[];
    }> = [];
    const unchangedEntries: WalkedEntry[] = [];

    const resolveImportsForEntry = createImportResolver(knownFilesByRoot);
    const resolveSymbolEdges = createSymbolEdgeResolver(knownFilesByRoot);

    for (const entry of entries) {
      const existing = existingByPath.get(entry.rel);
      const forceReparse =
        existing !== undefined && (needsParserUpgrade || legacyReexportFileIds.has(existing.id));
      if (
        !forceReparse &&
        existing &&
        existing.mtime_ms === entry.mtimeMs &&
        existing.root_id === entry.rootId
      ) {
        idByPath.set(entry.rel, existing.id);
        unchangedEntries.push(entry);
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
        unchangedEntries.push(entry);
        continue;
      }

      const symbols = parseSymbols(content, entry.ext);
      const imports = resolveImportsForEntry(entry, content);
      const refs = resolveSymbolEdges(entry, content, symbols);

      if (!existing) {
        newFiles.push({
          rootId: entry.rootId,
          rel: entry.rel,
          hash: contentHash,
          mtimeMs: entry.mtimeMs,
          symbols,
          imports,
          refs,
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
          refs,
        });
      }
    }

    const dependentIds = findDependentSources(
      db,
      projectId,
      [...deletedIds, ...modifiedFiles.map((file) => file.id)],
      hasAddedFiles,
    );
    for (const entry of unchangedEntries) {
      const id = idByPath.get(entry.rel);
      if (id === undefined) continue;
      if (
        !options.rebuildEdges &&
        !dependentIds.has(id) &&
        !(hasAddedFiles && isSymbolReferenceSource(entry.ext))
      )
        continue;
      const content = await readBoundedUtf8File(entry.full, entry.realRoot, maxFileBytes);
      if (content === null) {
        deletedIds.push(id);
        idByPath.delete(entry.rel);
        continue;
      }
      refreshedEdges.push({
        id,
        imports: resolveImportsForEntry(entry, content),
        refs: resolveSymbolEdges(entry, content, parseSymbols(content, entry.ext)),
      });
    }

    const useSavepoint = typeof dbOrPath !== "string";
    db.exec(useSavepoint ? "SAVEPOINT graph_index" : "BEGIN IMMEDIATE");
    try {
      const deleteFile = db.prepare("DELETE FROM files WHERE project_id = ? AND id = ?");
      const updateMtime = db.prepare("UPDATE files SET root_id = ?, mtime_ms = ? WHERE id = ?");
      const updateFile = db.prepare(
        "UPDATE files SET root_id = ?, hash = ?, mtime_ms = ? WHERE id = ?",
      );
      const symbols = prepareSymbolWrites(db, projectId);
      const writeSymbolEdges = prepareSymbolEdgeWrites(db, projectId);
      const deleteEdgesForFile = db.prepare(
        "DELETE FROM edges WHERE project_id = ? AND from_file_id = ?",
      );
      const insertFile = db.prepare(
        "INSERT INTO files (project_id, root_id, path, hash, mtime_ms) VALUES (?, ?, ?, ?, ?) RETURNING id",
      );
      const insertEdge = db.prepare(
        "INSERT INTO edges (project_id, kind, from_file_id, to_file_id, label) VALUES (?, ?, ?, ?, ?)",
      );

      for (const id of deletedIds) {
        symbols.clear(id);
        deleteFile.run(projectId, id);
      }
      for (const item of mtimeOnlyUpdates) updateMtime.run(item.rootId, item.mtimeMs, item.id);

      const pendingEdges: Array<{ fromId: number; to: string; kind: "imports" | "reexport" }> = [];

      for (const item of newFiles) {
        const row = insertFile.get(projectId, item.rootId, item.rel, item.hash, item.mtimeMs) as {
          id: number;
        };
        idByPath.set(item.rel, row.id);
        for (const symbol of item.symbols) {
          symbols.insert(row.id, symbol);
        }
        for (const edge of item.imports) {
          pendingEdges.push({ fromId: row.id, to: edge.to, kind: edge.kind });
        }
      }

      for (const item of modifiedFiles) {
        updateFile.run(item.rootId, item.hash, item.mtimeMs, item.id);
        symbols.clear(item.id);
        deleteEdgesForFile.run(projectId, item.id);
        for (const symbol of item.symbols) {
          symbols.insert(item.id, symbol);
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

      for (const item of newFiles) {
        const id = idByPath.get(item.rel);
        if (id !== undefined) writeSymbolEdges(id, item.refs, idByPath);
      }
      for (const item of [...modifiedFiles, ...refreshedEdges]) {
        writeSymbolEdges(item.id, item.refs, idByPath);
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
