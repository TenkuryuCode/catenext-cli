import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { requireBin } from "../core/bin-resolve.js";
import { scrubText } from "../core/scrubber.js";
import { checkpointWalAndClose, openDatabaseAt } from "../db/open.js";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_SKIP_DIRS,
  isWithinRoot,
  readBoundedUtf8File,
  walkWorkspaceFiles,
} from "../workspace/index.js";
import { collectRootTargets, isInsideAnyDir } from "../workspace/roots.js";
import {
  type CodeHit,
  cleanupLegacyCodeCache,
  clipText,
  extractContextualSnippet,
  type SearchLocalCodeOptions,
  STANDALONE_DB_REL,
  STANDALONE_PROJECT_ID,
  TEXT_EXT,
} from "./chunking.js";
import { queryVectorHits } from "./embeddings.js";
import { queryFtsIndex, queryLikeFallback, syncCodeSearchIndex } from "./fts-index.js";

const execFileAsync = promisify(execFile);

function escapeRgGlob(segment: string): string {
  return segment.replace(/[\\*?[\]{}!]/g, (ch) => `\\${ch}`);
}

/** rg `-g !<rel>/**` exclusions for nested sub-roots owned by another target. */
function nestedRootExcludeGlobs(realRoot: string, absRoot: string, excludeDirs: readonly string[]) {
  const rels = new Set<string>();
  for (const dir of excludeDirs) {
    for (const base of [realRoot, absRoot]) {
      const rel = relative(base, dir).replaceAll("\\", "/");
      if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
      rels.add(rel);
    }
  }
  const globs: string[] = [];
  for (const rel of [...rels].sort()) {
    globs.push("-g", `!${rel.split("/").map(escapeRgGlob).join("/")}/**`);
  }
  return globs;
}

const RRF_K = 60;

function normalizeCodeHit(hit: CodeHit): CodeHit {
  return {
    ...hit,
    snippet: hit.snippet.replace(/\s+/g, " ").trim(),
    score: Number(hit.score.toFixed(3)),
  };
}

function fuseRrfHits(
  ftsHits: readonly CodeHit[],
  vectorHits: readonly CodeHit[],
  limit: number,
): CodeHit[] {
  const rrfScores = new Map<string, number>();
  const hitByRef = new Map<string, CodeHit>();

  for (let i = 0; i < ftsHits.length; i++) {
    const hit = ftsHits[i];
    if (!hit) continue;
    hitByRef.set(hit.ref, hit);
    rrfScores.set(hit.ref, (rrfScores.get(hit.ref) ?? 0) + 1 / (RRF_K + i + 1));
  }

  for (let i = 0; i < vectorHits.length; i++) {
    const hit = vectorHits[i];
    if (!hit) continue;
    if (!hitByRef.has(hit.ref)) {
      hitByRef.set(hit.ref, hit);
    }
    rrfScores.set(hit.ref, (rrfScores.get(hit.ref) ?? 0) + 1 / (RRF_K + i + 1));
  }

  const maxRrf = 2 / (RRF_K + 1);
  const fused: CodeHit[] = [];
  for (const [ref, rrf] of rrfScores) {
    const base = hitByRef.get(ref);
    if (!base) continue;
    fused.push({
      ...base,
      score: Math.min(1, rrf / maxRrf),
    });
  }

  fused.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref));
  return fused.slice(0, limit).map(normalizeCodeHit);
}

/** Incremental local code index backed by SQLite FTS5 with optional hybrid Vector+BM25 RRF and safe fallback. */
export async function searchLocalCode(
  root: string,
  query: string,
  limit = 8,
  options: SearchLocalCodeOptions = {},
): Promise<{ hits: CodeHit[]; degraded: boolean; reranked: boolean; note?: string }> {
  await cleanupLegacyCodeCache(root);

  const safeLimit = Math.max(0, Math.floor(limit));
  const trimmed = query.trim();
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const roots = options.roots ?? [];
  const projectId = options.projectId ?? STANDALONE_PROJECT_ID;

  let ownedDb: DatabaseSync | undefined;
  let db = options.db;
  if (!db) {
    const dbPath = join(root, STANDALONE_DB_REL);
    await mkdir(join(root, ".catenext", "cache"), { recursive: true, mode: 0o700 });
    ownedDb = openDatabaseAt(dbPath);
    db = ownedDb;
  }

  try {
    const ftsEnabled = await syncCodeSearchIndex(
      db,
      projectId,
      root,
      roots,
      maxFileBytes,
      !options.disableFts5,
    );

    if (safeLimit === 0 || !trimmed) {
      return {
        hits: [],
        degraded: !ftsEnabled,
        reranked: false,
        note: ftsEnabled
          ? "Pencarian kode memakai SQLite FTS5."
          : "Pencarian kode memakai fallback SQLite tanpa FTS5.",
      };
    }

    const candidateLimit = options.embeddingClient ? Math.max(safeLimit * 3, 20) : safeLimit;
    let ftsHits: CodeHit[] = [];
    let degraded = false;
    let note = "Pencarian kode memakai SQLite FTS5.";

    if (ftsEnabled) {
      try {
        ftsHits = queryFtsIndex(db, projectId, trimmed, candidateLimit);
        if (ftsHits.length === 0 && trimmed.length >= 2) {
          ftsHits = queryLikeFallback(db, projectId, trimmed, candidateLimit);
        }
      } catch {
        ftsHits = queryLikeFallback(db, projectId, trimmed, candidateLimit);
        degraded = true;
        note = "FTS5 gagal dijalankan; memakai fallback SQLite LIKE.";
      }
    } else {
      ftsHits = queryLikeFallback(db, projectId, trimmed, candidateLimit);
      degraded = true;
      note = "FTS5 tidak tersedia; memakai fallback SQLite LIKE.";
    }

    if (options.embeddingClient) {
      try {
        const vectorHits = await queryVectorHits(
          db,
          projectId,
          trimmed,
          candidateLimit,
          options.embeddingClient,
          ftsHits,
          options.embeddingTimeoutMs,
        );
        if (vectorHits && vectorHits.length > 0) {
          return {
            hits: fuseRrfHits(ftsHits, vectorHits, safeLimit),
            degraded,
            reranked: true,
            note: "Pencarian kode memakai Hybrid RRF (Vector Cosine + FTS5 BM25).",
          };
        }
      } catch {
        // Graceful fallback to FTS5/LIKE when embedding provider is offline, unconfigured, or times out.
      }
    }

    return {
      hits: ftsHits.slice(0, safeLimit).map(normalizeCodeHit),
      degraded,
      reranked: false,
      note,
    };
  } finally {
    if (ownedDb) {
      checkpointWalAndClose(ownedDb);
    }
  }
}

/** Fallback keyword bila indeks gagal: ripgrep dengan fallback Node.js bila `rg` tidak tersedia. */
export async function keywordFallback(
  root: string,
  query: string,
  limit = 8,
  options: SearchLocalCodeOptions = {},
): Promise<CodeHit[]> {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const targets = await collectRootTargets(root, options.roots ?? []);
  const hits: CodeHit[] = [];
  const qLower = query.trim().toLowerCase();
  if (!qLower || limit <= 0) return [];

  for (const target of targets) {
    if (hits.length >= limit) break;
    let realRoot: string;
    try {
      realRoot = await realpath(target.absRoot);
    } catch {
      continue;
    }

    try {
      // Absolute rg from PATH, never the searched root; missing rg throws ENOENT -> Node fallback.
      const rg = requireBin("rg", { cwd: realRoot, exclude: [target.absRoot] });
      const { stdout } = await execFileAsync(
        rg,
        [
          "-l",
          "--max-count",
          "1",
          "-i",
          "-F",
          "--no-follow",
          "-g",
          "!.catenext/**",
          "-g",
          "!.git/**",
          "-g",
          "!node_modules/**",
          "-g",
          "!dist/**",
          "-g",
          "!.next/**",
          "-g",
          "!target/**",
          "-g",
          "!.venv/**",
          "-g",
          "!.nuxt/**",
          "-g",
          "!out/**",
          ...nestedRootExcludeGlobs(realRoot, target.absRoot, target.excludeDirs),
          "--",
          query,
          ".",
        ],
        { cwd: realRoot, maxBuffer: 5e6, shell: false },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const rel = line.trim().replace(/^\.\//, "").replaceAll("\\", "/");
        if (!rel) continue;
        const abs = join(realRoot, rel);
        if (isInsideAnyDir(abs, target.excludeDirs)) continue;
        const content = await readBoundedUtf8File(abs, realRoot, maxFileBytes);
        if (content === null) continue;
        const cleanText = scrubText(content);
        if (!cleanText.toLowerCase().includes(qLower)) continue;
        const displayPath = target.prefix ? `${target.prefix}/${rel}` : rel;
        hits.push({
          source: "code",
          ref: clipText(displayPath, 200),
          title: clipText(displayPath, 300),
          snippet: extractContextualSnippet(cleanText, query),
          score: 0.1,
        });
        if (hits.length >= limit) break;
      }
    } catch (err) {
      const code = (err as { code?: number | string } | undefined)?.code;
      if (code === 1 || code === "1") continue;
      const { files } = await walkWorkspaceFiles(realRoot, {
        extensions: TEXT_EXT,
        skipDirs: DEFAULT_SKIP_DIRS,
        skipDotEntries: false,
        maxFileBytes,
        honorGitignore: true,
        excludeAbsDirs: target.excludeDirs,
      });
      for (const file of files) {
        if (hits.length >= limit) break;
        const realFile = await realpath(file.full).catch(() => null);
        if (!realFile || !isWithinRoot(realRoot, realFile)) continue;
        const text = await readBoundedUtf8File(file.full, realRoot, maxFileBytes);
        if (text === null) continue;
        const cleanText = scrubText(text);
        if (!cleanText.toLowerCase().includes(qLower)) continue;
        const normalizedRel = relative(realRoot, realFile).replaceAll("\\", "/");
        const displayPath = target.prefix ? `${target.prefix}/${normalizedRel}` : normalizedRel;
        hits.push({
          source: "code",
          ref: clipText(displayPath, 200),
          title: clipText(displayPath, 300),
          snippet: extractContextualSnippet(cleanText, query),
          score: 0.1,
        });
      }
    }
  }
  return hits.slice(0, limit).map(normalizeCodeHit);
}
