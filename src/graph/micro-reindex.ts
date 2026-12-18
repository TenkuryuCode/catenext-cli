import { lstat, realpath } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_SKIP_DIRS,
  type GitignoreRule,
  isGitignored,
  isWithinRoot,
  parseGitignore,
  readBoundedUtf8File,
} from "../workspace/index.js";
import { computeNestedRootExcludesSync, isInsideAnyDir } from "../workspace/roots.js";
import {
  createSymbolEdgeResolver,
  type ExistingFileRow,
  FILE_EDGE_KINDS_SQL,
  findDependentSources,
  type GraphIndexOptions,
  type GraphIndexResult,
  type GraphRootDirs,
  hash,
  isGraphParserCurrent,
  isSymbolReferenceSource,
  prepareSymbolEdgeWrites,
  prepareSymbolWrites,
  type ResolvedEdgeTarget,
  type ResolvedSymbolEdge,
  readGraphCounts,
  withDatabase,
  withDatabaseAsync,
} from "./db-helpers.js";
import {
  checkGraphFreshness,
  clearGraphFreshnessCache,
  MICRO_REINDEX_MAX_FILES,
} from "./freshness.js";
import { createImportResolver } from "./indexer-resolver.js";
import { INDEXABLE_EXT, parseSymbols } from "./parser.js";
import { toRelInsideRoot } from "./resolvers/shared.js";

const MAX_MICRO_GITIGNORE_BYTES = 64 * 1024;

export type MicroReindexResult = {
  applied: boolean;
  reindexed: number;
  counts: GraphIndexResult;
};

function splitPrefixedPath(
  path: string,
  rootId: string | null,
): { prefix: string; relInRoot: string } {
  if (rootId !== null && path.startsWith("@")) {
    const slashIdx = path.indexOf("/");
    if (slashIdx > 1) {
      return { prefix: path.slice(0, slashIdx), relInRoot: path.slice(slashIdx + 1) };
    }
  }
  return { prefix: "", relInRoot: path };
}

async function isMicroPathIgnoredOrUnsafe(
  realRoot: string,
  relInRoot: string,
  gitignoreCache: Map<string, GitignoreRule[]>,
): Promise<boolean> {
  const segments = relInRoot.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg.startsWith(".")) return true;
    if (i < segments.length - 1 && DEFAULT_SKIP_DIRS.has(seg)) return true;
  }

  let activeRules: GitignoreRule[] = [];
  let curRel = "";
  let curAbs = realRoot;
  for (let i = 0; i < segments.length; i++) {
    let dirRules = gitignoreCache.get(curRel);
    if (!dirRules) {
      const raw = await readBoundedUtf8File(
        join(curAbs, ".gitignore"),
        realRoot,
        MAX_MICRO_GITIGNORE_BYTES,
      );
      dirRules = raw !== null ? parseGitignore(raw, curRel) : [];
      gitignoreCache.set(curRel, dirRules);
    }
    if (dirRules.length > 0) activeRules = [...activeRules, ...dirRules];
    if (i < segments.length - 1) {
      const seg = segments[i];
      if (!seg) return true;
      curRel = curRel ? `${curRel}/${seg}` : seg;
      curAbs = join(curAbs, seg);
      try {
        const lst = await lstat(curAbs);
        if (lst.isSymbolicLink() || !lst.isDirectory()) return true;
      } catch {
        return true;
      }
    }
  }

  return isGitignored(relInRoot, false, activeRules);
}

export async function microReindexModifiedFiles(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rootDirs: GraphRootDirs,
  modifiedPaths?: readonly string[],
  options: Pick<GraphIndexOptions, "maxFileBytes"> = {},
): Promise<MicroReindexResult> {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (!Number.isFinite(maxFileBytes) || maxFileBytes <= 0) {
    return withDatabase(dbOrPath, (db) => ({
      applied: false,
      reindexed: 0,
      counts: readGraphCounts(db, projectId),
    }));
  }

  return withDatabaseAsync(dbOrPath, async (db) => {
    const counts = readGraphCounts(db, projectId);
    if (counts.files === 0 || !isGraphParserCurrent(db, projectId)) {
      return { applied: false, reindexed: 0, counts };
    }

    clearGraphFreshnessCache(projectId);
    let targets: string[];
    if (modifiedPaths !== undefined) {
      targets = [...new Set(modifiedPaths.filter((p) => p.length > 0))];
    } else {
      const freshness = checkGraphFreshness(db, projectId, rootDirs, { ttlMs: 0 });
      if (!freshness.stale) {
        return { applied: true, reindexed: 0, counts };
      }
      if (
        (freshness.reason !== "modified_files" && freshness.reason !== "missing_files") ||
        !freshness.modified_files?.length
      ) {
        return { applied: false, reindexed: 0, counts };
      }
      targets = freshness.modified_files;
    }

    if (targets.length === 0) return { applied: true, reindexed: 0, counts };
    if (targets.length > MICRO_REINDEX_MAX_FILES) {
      return { applied: false, reindexed: 0, counts };
    }

    const existingRows = db
      .prepare("SELECT id, root_id, path, hash, mtime_ms FROM files WHERE project_id = ?")
      .all(projectId) as ExistingFileRow[];
    const existingByPath = new Map(existingRows.map((row) => [row.path, row]));
    const idByPath = new Map(existingRows.map((row) => [row.path, row.id]));

    const knownFilesByRoot = new Map<string | null, Set<string>>();
    for (const row of existingRows) {
      const { relInRoot } = splitPrefixedPath(row.path, row.root_id);
      let rootKnown = knownFilesByRoot.get(row.root_id);
      if (!rootKnown) {
        rootKnown = new Set<string>();
        knownFilesByRoot.set(row.root_id, rootKnown);
      }
      rootKnown.add(relInRoot);
    }

    const rootMetaById = new Map<
      string | null,
      { absRoot: string; realRoot: string; prefix: string; excludeDirs: string[] }
    >();
    const nestedExcludes = computeNestedRootExcludesSync(rootDirs);
    const rootPrefixRows = db
      .prepare("SELECT id, path, label FROM workspace_roots WHERE project_id = ?")
      .all(projectId) as Array<{ id: string; path: string; label: string | null }>;
    const prefixByRootId = new Map<string | null, string>();
    prefixByRootId.set(null, "");
    for (const row of existingRows) {
      if (row.root_id !== null && row.path.startsWith("@")) {
        const slashIdx = row.path.indexOf("/");
        if (slashIdx > 1) prefixByRootId.set(row.root_id, row.path.slice(0, slashIdx));
      }
    }
    const usedPrefixes = new Set(prefixByRootId.values());
    for (const ws of rootPrefixRows) {
      if (prefixByRootId.has(ws.id)) continue;
      const base =
        (ws.label || ws.path.split("/").pop() || ws.id.slice(0, 8))
          .trim()
          .replace(/[^a-zA-Z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "") || "root";
      let prefix = `@${base}`;
      if (usedPrefixes.has(prefix)) prefix = `@${base}-${ws.id.slice(0, 8)}`;
      usedPrefixes.add(prefix);
      prefixByRootId.set(ws.id, prefix);
    }

    const rootByPrefix = new Map<string, string | null>();
    for (const rootDir of rootDirs) {
      const absRoot = resolve(rootDir.dir);
      try {
        const lst = await lstat(absRoot);
        if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
        const realRoot = await realpath(absRoot);
        const prefix = prefixByRootId.get(rootDir.rootId) ?? "";
        const excludeDirs = nestedExcludes.get(rootDir.rootId) ?? [];
        rootMetaById.set(rootDir.rootId, { absRoot, realRoot, prefix, excludeDirs });
        rootByPrefix.set(prefix, rootDir.rootId);
      } catch {
        // Ignore unavailable root
      }
    }

    const gitignoreCacheByRoot = new Map<string, Map<string, GitignoreRule[]>>();
    const mtimeOnlyUpdates: Array<{ id: number; mtimeMs: number }> = [];
    const deletedFiles: Array<{ id: number; path: string }> = [];
    const stagedFiles: Array<{
      id: number | null;
      rootId: string | null;
      path: string;
      prefix: string;
      realRoot: string;
      realFile: string;
      relInRoot: string;
      ext: string;
      content: string;
      hash: string;
      mtimeMs: number;
    }> = [];

    for (const targetPath of targets) {
      const existing = existingByPath.get(targetPath);
      let rootId: string | null;
      let prefix: string;
      let relInRoot: string;
      if (existing) {
        rootId = existing.root_id;
        ({ prefix, relInRoot } = splitPrefixedPath(existing.path, existing.root_id));
      } else {
        if (targetPath.startsWith("@")) {
          const slashIdx = targetPath.indexOf("/");
          if (slashIdx <= 1) return { applied: false, reindexed: 0, counts };
          prefix = targetPath.slice(0, slashIdx);
          relInRoot = targetPath.slice(slashIdx + 1);
        } else {
          prefix = "";
          relInRoot = targetPath;
        }
        const resolvedRootId = rootByPrefix.get(prefix);
        if (resolvedRootId === undefined) return { applied: false, reindexed: 0, counts };
        rootId = resolvedRootId;
      }

      const rootMeta = rootMetaById.get(rootId);
      if (!rootMeta) return { applied: false, reindexed: 0, counts };
      const ext = extname(relInRoot).toLowerCase();
      if (!INDEXABLE_EXT.has(ext)) return { applied: false, reindexed: 0, counts };

      const candidate = resolve(rootMeta.absRoot, relInRoot);
      if (toRelInsideRoot(rootMeta.absRoot, candidate) !== relInRoot) {
        return { applied: false, reindexed: 0, counts };
      }

      // Files owned by a nested sub-root belong to that root only: drop legacy parent-root
      // duplicates and ignore new parent-root candidates.
      if (
        isInsideAnyDir(candidate, rootMeta.excludeDirs) ||
        isInsideAnyDir(resolve(rootMeta.realRoot, relInRoot), rootMeta.excludeDirs)
      ) {
        if (existing) {
          knownFilesByRoot.get(rootId)?.delete(relInRoot);
          deletedFiles.push({ id: existing.id, path: existing.path });
        }
        continue;
      }

      let gitignoreCache = gitignoreCacheByRoot.get(rootMeta.realRoot);
      if (!gitignoreCache) {
        gitignoreCache = new Map<string, GitignoreRule[]>();
        gitignoreCacheByRoot.set(rootMeta.realRoot, gitignoreCache);
      }

      // Inspect path on disk first: distinguish ENOENT (deleted) from symlink/unsafe/ignored.
      let mtimeMs: number;
      let realFile: string;
      try {
        const lst = await lstat(candidate);
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxFileBytes) {
          return { applied: false, reindexed: 0, counts };
        }
        if (await isMicroPathIgnoredOrUnsafe(rootMeta.realRoot, relInRoot, gitignoreCache)) {
          return { applied: false, reindexed: 0, counts };
        }
        realFile = await realpath(candidate);
        if (!isWithinRoot(rootMeta.realRoot, realFile)) {
          return { applied: false, reindexed: 0, counts };
        }
        mtimeMs = Math.floor(lst.mtimeMs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" && existing) {
          // Verify parent directories along relInRoot are not symlinks before treating as deleted.
          const segments = relInRoot.split("/").filter(Boolean);
          let curAbs = rootMeta.realRoot;
          for (let i = 0; i < segments.length - 1; i++) {
            const seg = segments[i];
            if (!seg) return { applied: false, reindexed: 0, counts };
            curAbs = join(curAbs, seg);
            try {
              const dirLst = await lstat(curAbs);
              if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
                return { applied: false, reindexed: 0, counts };
              }
            } catch (dirErr) {
              if ((dirErr as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
                return { applied: false, reindexed: 0, counts };
              }
              break;
            }
          }
          knownFilesByRoot.get(rootId)?.delete(relInRoot);
          deletedFiles.push({ id: existing.id, path: existing.path });
          continue;
        }
        return { applied: false, reindexed: 0, counts };
      }

      const content = await readBoundedUtf8File(realFile, rootMeta.realRoot, maxFileBytes);
      if (content === null) return { applied: false, reindexed: 0, counts };

      const contentHash = hash(content);
      if (existing && existing.hash === contentHash) {
        if (existing.mtime_ms !== mtimeMs) mtimeOnlyUpdates.push({ id: existing.id, mtimeMs });
        continue;
      }

      let rootKnown = knownFilesByRoot.get(rootId);
      if (!rootKnown) {
        rootKnown = new Set<string>();
        knownFilesByRoot.set(rootId, rootKnown);
      }
      rootKnown.add(relInRoot);

      stagedFiles.push({
        id: existing ? existing.id : null,
        rootId,
        path: targetPath,
        prefix,
        realRoot: rootMeta.realRoot,
        realFile,
        relInRoot,
        ext,
        content,
        hash: contentHash,
        mtimeMs,
      });
    }

    if (mtimeOnlyUpdates.length === 0 && stagedFiles.length === 0 && deletedFiles.length === 0) {
      return { applied: true, reindexed: 0, counts };
    }

    const hasAddedFiles = stagedFiles.some((file) => file.id === null);
    const changedIds = [
      ...deletedFiles.map((file) => file.id),
      ...stagedFiles.flatMap((file) => (file.id === null ? [] : [file.id])),
    ];
    const dependentIds = findDependentSources(db, projectId, changedIds, hasAddedFiles);
    const changedIdSet = new Set(changedIds);
    const dependentRows = existingRows.filter(
      (row) =>
        !changedIdSet.has(row.id) &&
        (dependentIds.has(row.id) ||
          (hasAddedFiles && isSymbolReferenceSource(extname(row.path).toLowerCase()))),
    );
    // Do not turn a micro update into an unbounded read of the project.
    const targetSet = new Set(targets);
    if (
      targets.length + dependentRows.filter((row) => !targetSet.has(row.path)).length >
      MICRO_REINDEX_MAX_FILES
    ) {
      return { applied: false, reindexed: 0, counts };
    }

    const resolveImportsForEntry = createImportResolver(knownFilesByRoot);
    const resolveSymbolEdges = createSymbolEdgeResolver(knownFilesByRoot);
    const refreshedEdges: Array<{
      id: number;
      imports: ResolvedEdgeTarget[];
      refs: ResolvedSymbolEdge[];
    }> = [];
    for (const row of dependentRows) {
      const rootMeta = rootMetaById.get(row.root_id);
      if (!rootMeta) return { applied: false, reindexed: 0, counts };
      const { relInRoot, prefix } = splitPrefixedPath(row.path, row.root_id);
      const full = resolve(rootMeta.realRoot, relInRoot);
      // Same path and read safety boundary as modified sources.
      if (toRelInsideRoot(rootMeta.realRoot, full) !== relInRoot) {
        return { applied: false, reindexed: 0, counts };
      }
      let gitignoreCache = gitignoreCacheByRoot.get(rootMeta.realRoot);
      if (!gitignoreCache) {
        gitignoreCache = new Map();
        gitignoreCacheByRoot.set(rootMeta.realRoot, gitignoreCache);
      }
      if (await isMicroPathIgnoredOrUnsafe(rootMeta.realRoot, relInRoot, gitignoreCache)) {
        return { applied: false, reindexed: 0, counts };
      }
      const content = await readBoundedUtf8File(full, rootMeta.realRoot, maxFileBytes);
      if (content === null || hash(content) !== row.hash)
        return { applied: false, reindexed: 0, counts };
      const entry = {
        rootId: row.root_id,
        realRoot: rootMeta.realRoot,
        prefix,
        full,
        relInRoot,
        ext: extname(relInRoot).toLowerCase(),
      };
      refreshedEdges.push({
        id: row.id,
        imports: resolveImportsForEntry(entry, content),
        refs: resolveSymbolEdges(entry, content, parseSymbols(content, entry.ext)),
      });
    }
    const modifiedFiles: Array<{
      id: number | null;
      rootId: string | null;
      path: string;
      hash: string;
      mtimeMs: number;
      symbols: Array<{ name: string; kind: string; line: number }>;
      imports: ResolvedEdgeTarget[];
      refs: ResolvedSymbolEdge[];
    }> = [];
    for (const item of stagedFiles) {
      const symbols = parseSymbols(item.content, item.ext);
      const entry = {
        rootId: item.rootId,
        realRoot: item.realRoot,
        prefix: item.prefix,
        full: item.realFile,
        relInRoot: item.relInRoot,
        ext: item.ext,
      };
      const imports = resolveImportsForEntry(entry, item.content);
      const refs = resolveSymbolEdges(entry, item.content, symbols);
      modifiedFiles.push({
        id: item.id,
        rootId: item.rootId,
        path: item.path,
        hash: item.hash,
        mtimeMs: item.mtimeMs,
        symbols,
        imports,
        refs,
      });
    }

    const useSavepoint = typeof dbOrPath !== "string";
    db.exec(useSavepoint ? "SAVEPOINT graph_micro_reindex" : "BEGIN IMMEDIATE");
    try {
      const updateMtime = db.prepare("UPDATE files SET mtime_ms = ? WHERE id = ?");
      const updateFile = db.prepare("UPDATE files SET hash = ?, mtime_ms = ? WHERE id = ?");
      const insertFile = db.prepare(
        "INSERT INTO files (project_id, root_id, path, hash, mtime_ms) VALUES (?, ?, ?, ?, ?) RETURNING id",
      );
      const deleteFile = db.prepare("DELETE FROM files WHERE project_id = ? AND id = ?");
      const symbols = prepareSymbolWrites(db, projectId);
      const writeSymbolEdges = prepareSymbolEdgeWrites(db, projectId);
      const deleteEdgesForFile = db.prepare(
        "DELETE FROM edges WHERE project_id = ? AND from_file_id = ?",
      );
      const unlinkIncomingEdges = db.prepare(
        `UPDATE edges SET to_file_id = NULL WHERE project_id = ? AND to_file_id = ? AND kind IN ${FILE_EDGE_KINDS_SQL}`,
      );
      const linkIncomingEdges = db.prepare(
        `UPDATE edges SET to_file_id = ? WHERE project_id = ? AND to_file_id IS NULL AND label = ? AND kind IN ${FILE_EDGE_KINDS_SQL}`,
      );
      const insertEdge = db.prepare(
        "INSERT INTO edges (project_id, kind, from_file_id, to_file_id, label) VALUES (?, ?, ?, ?, ?)",
      );

      for (const item of mtimeOnlyUpdates) updateMtime.run(item.mtimeMs, item.id);
      for (const del of deletedFiles) {
        idByPath.delete(del.path);
        symbols.clear(del.id);
        deleteEdgesForFile.run(projectId, del.id);
        unlinkIncomingEdges.run(projectId, del.id);
        deleteFile.run(projectId, del.id);
      }
      for (const item of modifiedFiles) {
        if (item.id === null) {
          const inserted = insertFile.get(
            projectId,
            item.rootId,
            item.path,
            item.hash,
            item.mtimeMs,
          ) as { id: number };
          item.id = inserted.id;
          idByPath.set(item.path, inserted.id);
        }
      }
      for (const item of modifiedFiles) {
        const fileId = item.id;
        if (fileId === null) continue;
        updateFile.run(item.hash, item.mtimeMs, fileId);
        symbols.clear(fileId);
        deleteEdgesForFile.run(projectId, fileId);
        for (const symbol of item.symbols) {
          symbols.insert(fileId, symbol);
        }
        for (const edge of item.imports) {
          const toId = idByPath.get(edge.to);
          insertEdge.run(projectId, edge.kind, fileId, toId ?? null, edge.to);
        }
        linkIncomingEdges.run(fileId, projectId, item.path);
      }

      for (const item of refreshedEdges) {
        deleteEdgesForFile.run(projectId, item.id);
        for (const edge of item.imports) {
          insertEdge.run(projectId, edge.kind, item.id, idByPath.get(edge.to) ?? null, edge.to);
        }
      }
      for (const item of [...modifiedFiles, ...refreshedEdges]) {
        if (item.id !== null) writeSymbolEdges(item.id, item.refs, idByPath);
      }

      db.exec(useSavepoint ? "RELEASE SAVEPOINT graph_micro_reindex" : "COMMIT");
    } catch (error) {
      try {
        if (db.isTransaction) {
          db.exec(
            useSavepoint
              ? "ROLLBACK TO SAVEPOINT graph_micro_reindex; RELEASE SAVEPOINT graph_micro_reindex"
              : "ROLLBACK",
          );
        }
      } catch {
        /* ignore rollback failure so the original error propagates */
      }
      throw error;
    }

    return {
      applied: true,
      reindexed: mtimeOnlyUpdates.length + modifiedFiles.length + deletedFiles.length,
      counts: readGraphCounts(db, projectId),
    };
  });
}
