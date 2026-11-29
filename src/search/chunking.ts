import { createHash } from "node:crypto";
import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RegisteredRoot } from "../workspace/roots.js";
import type { EmbeddingClient } from "./embeddings-client.js";

export type CodeHit = {
  source: "code";
  ref: string;
  title: string;
  snippet: string;
  score: number;
};

export type SearchLocalCodeOptions = {
  roots?: RegisteredRoot[];
  db?: DatabaseSync;
  projectId?: string;
  maxFileBytes?: number;
  /** Internal/test hook: force non-FTS5 SQLite fallback path. */
  disableFts5?: boolean;
  /** Optional embedding client for hybrid Vector + FTS5 RRF search. */
  embeddingClient?: EmbeddingClient;
  /** Optional timeout (ms) for query embedding generation before falling back to FTS5. */
  embeddingTimeoutMs?: number;
};

export type IndexCodeEmbeddingsOptions = {
  roots?: RegisteredRoot[];
  db?: DatabaseSync;
  projectId?: string;
  maxFileBytes?: number;
  disableFts5?: boolean;
  client: EmbeddingClient;
  batchSize?: number;
  /**
   * Runs a DB-writing critical section under the Catenext state lock. Used per batch so embedding
   * provider calls stay outside the lock. Defaults to running the section directly.
   */
  withWriteLock?: <T>(run: () => Promise<T> | T) => Promise<T>;
  /** Test seam: called before each root walk of the FTS sync (never under the write lock). */
  onSyncWalk?: () => void;
};

export type IndexCodeEmbeddingsResult = {
  indexed: number;
  skipped: number;
  deleted: number;
  totalChunks: number;
  model: string;
  provider: string;
};

export const STANDALONE_DB_REL = join(".catenext", "cache", "code-search.sqlite");
export const STANDALONE_PROJECT_ID = "__standalone__";
const CHUNK_SIZE = 4000;
const CHUNK_OVERLAP = 400;
export const SNIPPET_MAX_LEN = 480;
export const TEXT_EXT = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".md",
  ".mdx",
  ".json",
  ".yml",
  ".yaml",
  ".toml",
  ".css",
  ".scss",
  ".html",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".sql",
  ".sh",
  ".php",
  ".vue",
  ".svelte",
  ".astro",
  ".graphql",
  ".proto",
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_\u00c0-\u024f]+/i)
    .filter(Boolean);
}

export function splitIdentifierPart(word: string): string[] {
  const spaced = word
    .replaceAll("_", " ")
    .replace(/([a-z\u00e0-\u024f])([A-Z\u00c0-\u00de])/g, "$1 $2")
    .replace(/([A-Z\u00c0-\u00de]+)([A-Z\u00c0-\u00de][a-z\u00e0-\u024f])/g, "$1 $2")
    .replace(/([a-zA-Z\u00c0-\u024f])(\d)/g, "$1 $2")
    .replace(/(\d)([a-zA-Z\u00c0-\u024f])/g, "$1 $2");
  return spaced.toLowerCase().split(/\s+/).filter(Boolean);
}

export function buildSearchTokens(displayPath: string, content: string): string {
  const rawWords = `${displayPath}\n${content}`.match(/[a-zA-Z0-9_\u00c0-\u024f]+/g) ?? [];
  const out: string[] = [];
  for (const word of rawWords) {
    out.push(word.toLowerCase());
    const parts = splitIdentifierPart(word);
    if (parts.length > 1) {
      out.push(...parts);
    }
  }
  return out.join(" ");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function clipText(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 1) return value.slice(0, maxLen);
  return `${value.slice(0, maxLen - 1)}…`;
}

export function chunkText(text: string, maxChars = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  const lines = text.split(/\r?\n/);
  let current: string[] = [];
  let currentLen = 0;

  for (const line of lines) {
    if (line.length > maxChars) {
      if (current.length > 0) {
        chunks.push(current.join("\n"));
        current = [];
        currentLen = 0;
      }
      const step = Math.max(1, maxChars - overlap);
      for (let offset = 0; offset < line.length; offset += step) {
        chunks.push(line.slice(offset, offset + maxChars));
        if (offset + maxChars >= line.length) break;
      }
      continue;
    }

    const added = (current.length > 0 ? 1 : 0) + line.length;
    if (currentLen + added > maxChars && current.length > 0) {
      chunks.push(current.join("\n"));
      const overlapLines: string[] = [];
      let overlapLen = 0;
      for (let i = current.length - 1; i >= 0; i--) {
        const candidate = current[i] ?? "";
        const nextLen = overlapLen + (overlapLines.length > 0 ? 1 : 0) + candidate.length;
        if (nextLen > overlap) break;
        overlapLines.unshift(candidate);
        overlapLen = nextLen;
      }
      current = overlapLines;
      currentLen = overlapLen;
    }
    current.push(line);
    currentLen += (current.length > 1 ? 1 : 0) + line.length;
  }

  if (current.length > 0) {
    chunks.push(current.join("\n"));
  }
  return chunks.length > 0 ? chunks : [text];
}

function scoreLineMatch(lineLower: string, qLower: string, terms: readonly string[]): number {
  let score = 0;
  if (qLower.length >= 2 && lineLower.includes(qLower)) score += 10;
  if (terms.length > 0) {
    const lineTokens = new Set(tokenize(lineLower));
    for (const term of terms) {
      if (lineTokens.has(term)) score += 2;
      else if (lineLower.includes(term)) score += 1;
    }
  }
  return score;
}

export function extractContextualSnippet(
  scrubbedText: string,
  query: string,
  maxLen = SNIPPET_MAX_LEN,
): string {
  const lines = scrubbedText.split(/\r?\n/);
  if (lines.length === 0) return "";
  const qLower = query.trim().toLowerCase();
  const terms = [...new Set(tokenize(query))];

  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i++) {
    const lineLower = (lines[i] ?? "").toLowerCase();
    const score = scoreLineMatch(lineLower, qLower, terms);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  const formatLine = (idx: number) => `L${idx + 1}: ${(lines[idx] ?? "").trimEnd()}`;
  const centerLine = formatLine(bestIdx);
  if (centerLine.length > maxLen) {
    const rawLine = lines[bestIdx] ?? "";
    const lowerRaw = rawLine.toLowerCase();
    let matchOffset = qLower.length >= 2 ? lowerRaw.indexOf(qLower) : -1;
    if (matchOffset === -1) {
      for (const term of terms) {
        const idx = lowerRaw.indexOf(term);
        if (idx !== -1 && (matchOffset === -1 || idx < matchOffset)) matchOffset = idx;
      }
    }
    const prefix = `L${bestIdx + 1}: `;
    const budget = Math.max(16, maxLen - prefix.length);
    const sliceStart = matchOffset > 0 ? Math.max(0, matchOffset - Math.floor(budget / 3)) : 0;
    const body = rawLine.slice(sliceStart, sliceStart + budget).trim();
    return clipText(`${prefix}${sliceStart > 0 ? "…" : ""}${body}`, maxLen);
  }

  const chosen = new Set<number>([bestIdx]);
  let totalLen = centerLine.length;
  for (let delta = 1; delta <= 2; delta++) {
    for (const candidate of [bestIdx - delta, bestIdx + delta]) {
      if (candidate < 0 || candidate >= lines.length) continue;
      const lineText = formatLine(candidate);
      const nextLen = totalLen + 1 + lineText.length;
      if (nextLen <= maxLen) {
        chosen.add(candidate);
        totalLen = nextLen;
      }
    }
  }

  const ordered = [...chosen].sort((a, b) => a - b);
  return clipText(ordered.map((idx) => formatLine(idx)).join("\n"), maxLen);
}

export function hasDirectLineMatch(scrubbedText: string, query: string): boolean {
  const qLower = query.trim().toLowerCase();
  const terms = [...new Set(tokenize(query))];
  for (const line of scrubbedText.split(/\r?\n/)) {
    if (scoreLineMatch(line.toLowerCase(), qLower, terms) > 0) return true;
  }
  return false;
}

export function runInTx(db: DatabaseSync, name: string, fn: () => void): void {
  const useSavepoint = db.isTransaction;
  db.exec(useSavepoint ? `SAVEPOINT ${name}` : "BEGIN IMMEDIATE");
  try {
    fn();
    db.exec(useSavepoint ? `RELEASE SAVEPOINT ${name}` : "COMMIT");
  } catch (error) {
    db.exec(useSavepoint ? `ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}` : "ROLLBACK");
    throw error;
  }
}

/**
 * Safely remove legacy per-file JSON code-search cache under `.catenext/cache/`.
 * Never follows symlinks and preserves non-JSON state (e.g. `cli-session-id`, `*.sqlite*`).
 */
export async function cleanupLegacyCodeCache(root: string): Promise<void> {
  const cacheDir = join(root, ".catenext", "cache");
  const legacyDir = join(cacheDir, "code-embeddings");

  try {
    const legacyStat = await lstat(legacyDir);
    if (!legacyStat.isSymbolicLink() && legacyStat.isDirectory()) {
      const entries = await readdir(legacyDir, { withFileTypes: true });
      await Promise.all(
        entries
          .filter(
            (entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".json"),
          )
          .map((entry) => unlink(join(legacyDir, entry.name)).catch(() => {})),
      );
      await rmdir(legacyDir).catch(() => {});
    }
  } catch {
    // ignore missing legacy cache dir
  }

  try {
    const cacheStat = await lstat(cacheDir);
    if (!cacheStat.isSymbolicLink() && cacheStat.isDirectory()) {
      const entries = await readdir(cacheDir, { withFileTypes: true });
      await Promise.all(
        entries
          .filter(
            (entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".json"),
          )
          .map((entry) => unlink(join(cacheDir, entry.name)).catch(() => {})),
      );
    }
  } catch {
    // ignore missing cache dir
  }
}
