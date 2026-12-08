import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { scrubText } from "../core/scrubber.js";
import { hasCodeSearchFts, tryEnableCodeSearchFts } from "../db/migrate.js";
import { readGitStateMtimes } from "../graph/freshness.js";
import { DEFAULT_SKIP_DIRS, readBoundedUtf8File, walkWorkspaceFiles } from "../workspace/index.js";
import { collectRootTargets, type RegisteredRoot } from "../workspace/roots.js";
import {
  buildSearchTokens,
  type CodeHit,
  clipText,
  extractContextualSnippet,
  hasDirectLineMatch,
  runInTx,
  SNIPPET_MAX_LEN,
  sha256,
  splitIdentifierPart,
  TEXT_EXT,
  tokenize,
} from "./chunking.js";

type ExistingCodeFile = {
  id: number;
  root_id: string | null;
  path: string;
  sha256: string;
  mtime_ms: number;
};

type PendingSearchDoc = {
  rootId: string | null;
  displayPath: string;
  sha: string;
  mtimeMs: number;
  content: string;
  tokens: string;
};

function ftsQuote(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

function buildFtsMatchQuery(query: string): string | null {
  const rawTokens = query.match(/[a-zA-Z0-9_\u00c0-\u024f]+/g) ?? [];
  if (rawTokens.length === 0) return null;
  const clauses: string[] = [];
  for (const raw of rawTokens) {
    const parts = splitIdentifierPart(raw);
    if (parts.length > 1) {
      const subClause = parts.map((part) => ftsQuote(part)).join(" AND ");
      clauses.push(`(${ftsQuote(raw.toLowerCase())} OR (${subClause}))`);
    } else {
      clauses.push(ftsQuote(raw.toLowerCase()));
    }
  }
  return clauses.join(" AND ");
}

export type WriteLockFn = <T>(run: () => Promise<T> | T) => Promise<T>;

export interface SyncCodeSearchOptions {
  /** Serializes short write sections with other writers. Walk/hash run outside it. Default: no lock. */
  withWriteLock?: WriteLockFn;
  /** Max rows applied per locked write section. */
  batchSize?: number;
  /** Test seam: invoked right before each root walk begins (never while a lock is held). */
  onWalk?: () => void;
  /** Override TTL in ms for skipping full workspace walks when git/mtime state is unchanged. */
  ttlMs?: number;
}

const SYNC_WRITE_BATCH = 200;
const DEFAULT_SEARCH_SYNC_TTL_MS = 5_000;
const MAX_SEARCH_SYNC_CACHE_ENTRIES = 32;
const SEARCH_MTIME_SAMPLE_LIMIT = 20;

type SearchSyncCacheEntry = {
  existingCount: number;
  gitSignature: string;
  ftsEnabled: boolean;
  expiresAt: number;
};

const searchSyncCache = new Map<string, SearchSyncCacheEntry>();

export function clearCodeSearchSyncCache(projectId?: string): void {
  if (!projectId) {
    searchSyncCache.clear();
    return;
  }
  const prefix = `${projectId}\0`;
  for (const key of searchSyncCache.keys()) {
    if (key.startsWith(prefix)) searchSyncCache.delete(key);
  }
}

function isRecentCodeSearchMtimesCurrent(
  rows: ExistingCodeFile[],
  targetByRootId: Map<string | null, { absRoot: string; prefix: string }>,
): boolean {
  const sample = [...rows]
    .sort((a, b) => b.mtime_ms - a.mtime_ms || a.id - b.id)
    .slice(0, SEARCH_MTIME_SAMPLE_LIMIT);
  for (const row of sample) {
    const target = targetByRootId.get(row.root_id);
    if (!target) return false;
    let rel = row.path;
    if (target.prefix && rel.startsWith(`${target.prefix}/`)) {
      rel = rel.slice(target.prefix.length + 1);
    }
    try {
      const lst = lstatSync(resolve(target.absRoot, rel));
      if (!lst.isFile() || Math.floor(lst.mtimeMs) !== row.mtime_ms) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function syncCodeSearchIndex(
  db: DatabaseSync,
  projectId: string,
  root: string,
  roots: RegisteredRoot[],
  maxFileBytes: number,
  useFts: boolean,
  options: SyncCodeSearchOptions = {},
): Promise<boolean> {
  const locked: WriteLockFn = options.withWriteLock ?? (async (run) => await run());
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? SYNC_WRITE_BATCH));

  // Phase 1 (no lock): walk + hash files and build the change set from a read of current rows.
  const targets = await collectRootTargets(root, roots);
  const existingRows = db
    .prepare(
      "SELECT id, root_id, path, sha256, mtime_ms FROM code_search_files WHERE project_id = ?",
    )
    .all(projectId) as ExistingCodeFile[];
  const existingByPath = new Map(existingRows.map((row) => [row.path, row]));

  const gitState = readGitStateMtimes(targets.map((t) => ({ rootId: t.rootId, dir: t.absRoot })));
  const ttlMs =
    options.onWalk !== undefined
      ? 0
      : (options.ttlMs ?? (gitState.hasGit ? DEFAULT_SEARCH_SYNC_TTL_MS : 0));
  const cacheKey = `${projectId}\0${targets
    .map((t) => `${t.rootId ?? ""}:${t.absRoot}`)
    .sort()
    .join("|")}`;

  if (ttlMs > 0 && existingRows.length > 0) {
    const cached = searchSyncCache.get(cacheKey);
    const currentFts = useFts && hasCodeSearchFts(db);
    if (
      cached &&
      cached.existingCount === existingRows.length &&
      cached.gitSignature === gitState.signature &&
      (!useFts || cached.ftsEnabled === currentFts) &&
      Date.now() < cached.expiresAt
    ) {
      const targetByRootId = new Map(
        targets.map((t) => [t.rootId, { absRoot: t.absRoot, prefix: t.prefix }]),
      );
      if (isRecentCodeSearchMtimesCurrent(existingRows, targetByRootId)) {
        return currentFts;
      }
    }
  }

  const activePaths = new Set<string>();
  const mtimeOnlyUpdates: Array<{
    id: number;
    oldSha: string;
    rootId: string | null;
    mtimeMs: number;
  }> = [];
  const inserts: PendingSearchDoc[] = [];
  const updates: Array<PendingSearchDoc & { id: number; oldSha: string }> = [];

  for (const target of targets) {
    options.onWalk?.();
    const { realRoot, files } = await walkWorkspaceFiles(target.absRoot, {
      extensions: TEXT_EXT,
      skipDirs: DEFAULT_SKIP_DIRS,
      skipDotEntries: false,
      maxFileBytes,
      honorGitignore: true,
      excludeAbsDirs: target.excludeDirs,
    });

    for (const file of files) {
      const normalizedRel = file.rel.replaceAll("\\", "/");
      const displayPath = target.prefix ? `${target.prefix}/${normalizedRel}` : normalizedRel;
      activePaths.add(displayPath);

      const existing = existingByPath.get(displayPath);
      if (existing && existing.mtime_ms === file.mtimeMs && existing.root_id === target.rootId) {
        continue;
      }

      const rawText = await readBoundedUtf8File(file.full, realRoot, maxFileBytes);
      if (rawText === null) {
        activePaths.delete(displayPath);
        continue;
      }

      const rawSha = sha256(rawText);
      if (existing && existing.sha256 === rawSha) {
        mtimeOnlyUpdates.push({
          id: existing.id,
          oldSha: existing.sha256,
          rootId: target.rootId,
          mtimeMs: file.mtimeMs,
        });
        continue;
      }

      const sanitized = scrubText(rawText);
      const tokens = buildSearchTokens(displayPath, sanitized);
      const doc: PendingSearchDoc = {
        rootId: target.rootId,
        displayPath,
        sha: rawSha,
        mtimeMs: file.mtimeMs,
        content: sanitized,
        tokens,
      };
      if (!existing) inserts.push(doc);
      else updates.push({ ...doc, id: existing.id, oldSha: existing.sha256 });
    }
  }

  const deleted: Array<{ id: number; oldSha: string }> = [];
  for (const row of existingRows) {
    if (!activePaths.has(row.path)) deleted.push({ id: row.id, oldSha: row.sha256 });
  }

  // Phase 2 (short locked sections): apply the change set per batch, re-checking freshness
  // inside the lock so a concurrent writer's newer row is never clobbered by a stale plan.
  let ftsEnabled = useFts;
  await locked(() => {
    if (ftsEnabled && !hasCodeSearchFts(db)) {
      ftsEnabled = tryEnableCodeSearchFts(db);
    }
    db.prepare(
      "INSERT INTO projects (id, created_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING",
    ).run(projectId, new Date().toISOString());
  });

  const applyBatch = (name: string, fn: (s: SyncStatements) => void) =>
    locked(() =>
      runInTx(db, name, () => {
        fn(prepareSyncStatements(db, ftsEnabled));
      }),
    );

  const chunks = <T>(items: T[]): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += batchSize) out.push(items.slice(i, i + batchSize));
    return out;
  };

  for (const batch of chunks(deleted)) {
    await applyBatch("code_search_sync_del", (s) => {
      for (const item of batch) {
        if (!s.isFresh(item.id, item.oldSha)) continue;
        s.deleteFts?.run(item.id);
        s.deleteFile.run(projectId, item.id);
      }
    });
  }

  for (const batch of chunks(mtimeOnlyUpdates)) {
    await applyBatch("code_search_sync_mtime", (s) => {
      for (const item of batch) {
        if (!s.isFresh(item.id, item.oldSha)) continue;
        s.updateMtime.run(item.rootId, item.mtimeMs, item.id);
      }
    });
  }

  for (const batch of chunks(inserts)) {
    await applyBatch("code_search_sync_ins", (s) => {
      for (const item of batch) {
        if (s.pathExists.get(projectId, item.displayPath)) continue;
        const row = s.insertFile.get(
          projectId,
          item.rootId,
          item.displayPath,
          item.sha,
          item.mtimeMs,
          item.content,
        ) as { id: number };
        s.insertFts?.run(row.id, item.displayPath, item.content, item.tokens);
      }
    });
  }

  for (const batch of chunks(updates)) {
    await applyBatch("code_search_sync_upd", (s) => {
      for (const item of batch) {
        if (!s.isFresh(item.id, item.oldSha)) continue;
        s.updateFile.run(item.rootId, item.sha, item.mtimeMs, item.content, item.id);
        s.deleteFts?.run(item.id);
        s.insertFts?.run(item.id, item.displayPath, item.content, item.tokens);
      }
    });
  }

  if (ftsEnabled) {
    await applyBatch("code_search_sync_fts", (s) => {
      const missingFts = db
        .prepare(
          `SELECT f.id, f.path, f.content
           FROM code_search_files f
           LEFT JOIN code_search_fts fts ON fts.rowid = f.id
           WHERE f.project_id = ? AND fts.rowid IS NULL`,
        )
        .all(projectId) as Array<{ id: number; path: string; content: string }>;
      for (const row of missingFts) {
        s.insertFts?.run(row.id, row.path, row.content, buildSearchTokens(row.path, row.content));
      }
    });
  }

  if (ttlMs > 0) {
    if (searchSyncCache.size >= MAX_SEARCH_SYNC_CACHE_ENTRIES) {
      const oldestKey = searchSyncCache.keys().next().value;
      if (oldestKey !== undefined) searchSyncCache.delete(oldestKey);
    }
    searchSyncCache.set(cacheKey, {
      existingCount: activePaths.size,
      gitSignature: gitState.signature,
      ftsEnabled,
      expiresAt: Date.now() + ttlMs,
    });
  }

  return ftsEnabled;
}

type SyncStatements = ReturnType<typeof prepareSyncStatements>;

function prepareSyncStatements(db: DatabaseSync, ftsEnabled: boolean) {
  const shaById = db.prepare("SELECT sha256 FROM code_search_files WHERE id = ?");
  return {
    deleteFts: ftsEnabled ? db.prepare("DELETE FROM code_search_fts WHERE rowid = ?") : null,
    insertFts: ftsEnabled
      ? db.prepare("INSERT INTO code_search_fts (rowid, path, content, tokens) VALUES (?, ?, ?, ?)")
      : null,
    deleteFile: db.prepare("DELETE FROM code_search_files WHERE project_id = ? AND id = ?"),
    updateMtime: db.prepare("UPDATE code_search_files SET root_id = ?, mtime_ms = ? WHERE id = ?"),
    updateFile: db.prepare(
      "UPDATE code_search_files SET root_id = ?, sha256 = ?, mtime_ms = ?, content = ? WHERE id = ?",
    ),
    insertFile: db.prepare(
      "INSERT INTO code_search_files (project_id, root_id, path, sha256, mtime_ms, content) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    ),
    pathExists: db.prepare("SELECT 1 FROM code_search_files WHERE project_id = ? AND path = ?"),
    /** The row planned against still exists with the content hash we saw outside the lock. */
    isFresh(id: number, oldSha: string): boolean {
      const row = shaById.get(id) as { sha256: string } | undefined;
      return row !== undefined && row.sha256 === oldSha;
    },
  };
}

function normalizeBm25Score(bm25Value: number, exactMatch: boolean): number {
  const pos = Math.max(0, -bm25Value);
  const base = 0.25 + 0.65 * (pos / (1 + pos));
  return Math.min(1, exactMatch ? base + 0.1 : base);
}

export function queryLikeFallback(
  db: DatabaseSync,
  projectId: string,
  query: string,
  limit: number,
): CodeHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const qLower = trimmed.toLowerCase();
  const terms = [...new Set(tokenize(trimmed))];
  const likeTerms = terms.length > 0 ? terms : [qLower];

  const escapeLike = (s: string) =>
    s.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");

  const whereClauses = likeTerms.map(
    () => "(LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(path) LIKE ? ESCAPE '\\')",
  );
  const params: Array<string | number> = [projectId];
  for (const term of likeTerms) {
    const pattern = `%${escapeLike(term)}%`;
    params.push(pattern, pattern);
  }
  params.push(Math.max(limit * 4, 24));

  const rows = db
    .prepare(
      `SELECT path, content
       FROM code_search_files
       WHERE project_id = ? AND (${whereClauses.join(" OR ")})
       LIMIT ?`,
    )
    .all(...params) as Array<{ path: string; content: string }>;

  const hits: CodeHit[] = [];
  for (const row of rows) {
    const lowerContent = row.content.toLowerCase();
    const lowerPath = row.path.toLowerCase();
    let matchedCount = 0;
    for (const term of likeTerms) {
      if (lowerContent.includes(term) || lowerPath.includes(term)) {
        matchedCount += 1;
      }
    }
    if (matchedCount === 0) continue;
    const exactBoost =
      qLower.length >= 2 && (lowerContent.includes(qLower) || lowerPath.includes(qLower)) ? 0.2 : 0;
    const score = Math.min(1, 0.2 + 0.6 * (matchedCount / likeTerms.length) + exactBoost);
    hits.push({
      source: "code",
      ref: clipText(row.path, 200),
      title: clipText(row.path, 300),
      snippet: extractContextualSnippet(row.content, query, SNIPPET_MAX_LEN),
      score,
    });
  }

  hits.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref));
  return hits.slice(0, limit);
}

export function queryFtsIndex(
  db: DatabaseSync,
  projectId: string,
  query: string,
  limit: number,
): CodeHit[] {
  const ftsQuery = buildFtsMatchQuery(query);
  if (!ftsQuery) return [];
  const qLower = query.trim().toLowerCase();

  const rows = db
    .prepare(
      `SELECT f.path,
              f.content,
              bm25(code_search_fts, 2.0, 1.0, 1.5) AS rank,
              snippet(code_search_fts, 1, '[', ']', '…', 24) AS fts_snippet
       FROM code_search_fts
       JOIN code_search_files f ON f.id = code_search_fts.rowid
       WHERE f.project_id = ? AND code_search_fts MATCH ?
       ORDER BY rank, f.path
       LIMIT ?`,
    )
    .all(projectId, ftsQuery, limit) as Array<{
    path: string;
    content: string;
    rank: number;
    fts_snippet: string | null;
  }>;

  return rows.map((row) => {
    const exactMatch =
      qLower.length >= 2 &&
      (row.content.toLowerCase().includes(qLower) || row.path.toLowerCase().includes(qLower));
    const snippet = hasDirectLineMatch(row.content, query)
      ? extractContextualSnippet(row.content, query, SNIPPET_MAX_LEN)
      : clipText(
          row.fts_snippet?.trim() || extractContextualSnippet(row.content, query, SNIPPET_MAX_LEN),
          SNIPPET_MAX_LEN,
        );
    return {
      source: "code",
      ref: clipText(row.path, 200),
      title: clipText(row.path, 300),
      snippet,
      score: normalizeBm25Score(row.rank, exactMatch),
    };
  });
}
