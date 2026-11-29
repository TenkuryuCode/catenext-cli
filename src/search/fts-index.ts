import type { DatabaseSync } from "node:sqlite";
import { scrubText } from "../core/scrubber.js";
import { hasCodeSearchFts, tryEnableCodeSearchFts } from "../db/migrate.js";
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

export async function syncCodeSearchIndex(
  db: DatabaseSync,
  projectId: string,
  root: string,
  roots: RegisteredRoot[],
  maxFileBytes: number,
  useFts: boolean,
): Promise<boolean> {
  const targets = await collectRootTargets(root, roots);
  const existingRows = db
    .prepare(
      "SELECT id, root_id, path, sha256, mtime_ms FROM code_search_files WHERE project_id = ?",
    )
    .all(projectId) as ExistingCodeFile[];
  const existingByPath = new Map(existingRows.map((row) => [row.path, row]));

  const activePaths = new Set<string>();
  const mtimeOnlyUpdates: Array<{ id: number; rootId: string | null; mtimeMs: number }> = [];
  const inserts: PendingSearchDoc[] = [];
  const updates: Array<PendingSearchDoc & { id: number }> = [];

  for (const target of targets) {
    const { realRoot, files } = await walkWorkspaceFiles(target.absRoot, {
      extensions: TEXT_EXT,
      skipDirs: DEFAULT_SKIP_DIRS,
      skipDotEntries: false,
      maxFileBytes,
      honorGitignore: true,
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
        mtimeOnlyUpdates.push({ id: existing.id, rootId: target.rootId, mtimeMs: file.mtimeMs });
        continue;
      }

      const sanitized = scrubText(rawText);
      const tokens = buildSearchTokens(displayPath, sanitized);
      if (!existing) {
        inserts.push({
          rootId: target.rootId,
          displayPath,
          sha: rawSha,
          mtimeMs: file.mtimeMs,
          content: sanitized,
          tokens,
        });
      } else {
        updates.push({
          id: existing.id,
          rootId: target.rootId,
          displayPath,
          sha: rawSha,
          mtimeMs: file.mtimeMs,
          content: sanitized,
          tokens,
        });
      }
    }
  }

  const deletedIds: number[] = [];
  for (const row of existingRows) {
    if (!activePaths.has(row.path)) deletedIds.push(row.id);
  }

  let ftsEnabled = useFts;
  if (ftsEnabled && !hasCodeSearchFts(db)) {
    ftsEnabled = tryEnableCodeSearchFts(db);
  }

  runInTx(db, "code_search_sync", () => {
    db.prepare(
      "INSERT INTO projects (id, created_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING",
    ).run(projectId, new Date().toISOString());

    const deleteFtsRow = ftsEnabled
      ? db.prepare("DELETE FROM code_search_fts WHERE rowid = ?")
      : null;
    const insertFtsRow = ftsEnabled
      ? db.prepare("INSERT INTO code_search_fts (rowid, path, content, tokens) VALUES (?, ?, ?, ?)")
      : null;

    const deleteFile = db.prepare("DELETE FROM code_search_files WHERE project_id = ? AND id = ?");
    const updateMtime = db.prepare(
      "UPDATE code_search_files SET root_id = ?, mtime_ms = ? WHERE id = ?",
    );
    const updateFile = db.prepare(
      "UPDATE code_search_files SET root_id = ?, sha256 = ?, mtime_ms = ?, content = ? WHERE id = ?",
    );
    const insertFile = db.prepare(
      "INSERT INTO code_search_files (project_id, root_id, path, sha256, mtime_ms, content) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    );

    for (const id of deletedIds) {
      deleteFtsRow?.run(id);
      deleteFile.run(projectId, id);
    }

    for (const item of mtimeOnlyUpdates) {
      updateMtime.run(item.rootId, item.mtimeMs, item.id);
    }

    for (const item of inserts) {
      const row = insertFile.get(
        projectId,
        item.rootId,
        item.displayPath,
        item.sha,
        item.mtimeMs,
        item.content,
      ) as { id: number };
      insertFtsRow?.run(row.id, item.displayPath, item.content, item.tokens);
    }

    for (const item of updates) {
      updateFile.run(item.rootId, item.sha, item.mtimeMs, item.content, item.id);
      deleteFtsRow?.run(item.id);
      insertFtsRow?.run(item.id, item.displayPath, item.content, item.tokens);
    }

    if (ftsEnabled && insertFtsRow) {
      const missingFts = db
        .prepare(
          `SELECT f.id, f.path, f.content
           FROM code_search_files f
           LEFT JOIN code_search_fts fts ON fts.rowid = f.id
           WHERE f.project_id = ? AND fts.rowid IS NULL`,
        )
        .all(projectId) as Array<{ id: number; path: string; content: string }>;
      for (const row of missingFts) {
        insertFtsRow.run(row.id, row.path, row.content, buildSearchTokens(row.path, row.content));
      }
    }
  });

  return ftsEnabled;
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
