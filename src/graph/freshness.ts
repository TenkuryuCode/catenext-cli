import { type ExecFileSyncOptionsWithStringEncoding, execFileSync } from "node:child_process";
import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveBin } from "../core/bin-resolve.js";
import { cleanGitEnv, SAFE_GIT_ARGS } from "../core/git-parsers.js";
import { DEFAULT_MAX_FILE_BYTES, DEFAULT_SKIP_DIRS, isWithinRoot } from "../workspace/index.js";
import { computeNestedRootExcludesSync, isInsideAnyDir } from "../workspace/roots.js";
import { type GraphRootDirs, isGraphParserCurrent, withDatabase } from "./db-helpers.js";
import { INDEXABLE_EXT } from "./parser-constants.js";
import { safeRealpathSync, toRelInsideRoot } from "./resolvers/shared.js";

export type GraphFreshnessResult = {
  stale: boolean;
  reason?: string;
  checked_files?: number;
  modified_files?: string[];
  stale_files?: string[];
};

export const MICRO_REINDEX_MAX_FILES = 25;
const MAX_FRESHNESS_CHECK_FILES = 100;
const MAX_UNINDEXED_SCAN_DIRS = 64;
const MAX_UNINDEXED_SCAN_ENTRIES = 256;
const GIT_FRESHNESS_TIMEOUT_MS = process.platform === "win32" ? 6_000 : 2_000;

function hasAnyCodeFileBounded(absDir: string, excludeDirs: readonly string[] = []): boolean {
  let realRoot: string;
  try {
    const rootStat = lstatSync(absDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    realRoot = realpathSync(absDir);
  } catch {
    return false;
  }

  const queue: string[] = [realRoot];
  const visited = new Set<string>([realRoot]);
  let dirsChecked = 0;
  let entriesChecked = 0;

  while (queue.length > 0 && dirsChecked < MAX_UNINDEXED_SCAN_DIRS) {
    const dir = queue.shift();
    if (!dir) break;
    dirsChecked++;

    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entriesChecked >= MAX_UNINDEXED_SCAN_ENTRIES) return false;
      entriesChecked++;
      if (entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || DEFAULT_SKIP_DIRS.has(entry.name)) continue;

      const full = join(dir, entry.name);
      try {
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          if (isInsideAnyDir(full, excludeDirs)) continue;
          const realChild = realpathSync(full);
          if (isInsideAnyDir(realChild, excludeDirs)) continue;
          if (isWithinRoot(realRoot, realChild) && !visited.has(realChild)) {
            visited.add(realChild);
            queue.push(realChild);
          }
          continue;
        }
        if (lst.isFile() && INDEXABLE_EXT.has(extname(entry.name).toLowerCase())) {
          const realFile = realpathSync(full);
          if (isWithinRoot(realRoot, realFile)) return true;
        }
      } catch {
        // Ignore transient or unreadable entries
      }
    }
  }

  return false;
}

const DEFAULT_GRAPH_FRESHNESS_TTL_MS = 5_000;
const MAX_FRESHNESS_CACHE_ENTRIES = 100;

interface FreshnessCacheEntry {
  totalFiles: number;
  gitSignature: string;
  expiresAt: number;
  result: GraphFreshnessResult;
}

const freshnessCache = new Map<string, FreshnessCacheEntry>();

export function clearGraphFreshnessCache(projectId?: string): void {
  if (!projectId) {
    freshnessCache.clear();
    return;
  }
  const prefix = `${projectId}\0`;
  for (const key of freshnessCache.keys()) {
    if (key.startsWith(prefix)) freshnessCache.delete(key);
  }
}

function resolveGitDir(startDir: string): string | undefined {
  let current = resolve(startDir);
  for (;;) {
    const dotGit = join(current, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        const raw = readFileSync(dotGit, "utf8");
        const match = raw.match(/^gitdir:\s*(.+)\s*$/m);
        if (match?.[1]) return resolve(current, match[1].trim());
      }
    } catch {
      // Not at this level
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function statMtimeMs(path: string): number {
  try {
    return Math.floor(statSync(path).mtimeMs);
  } catch {
    return -1;
  }
}

export function readGitStateMtimes(rootDirs: GraphRootDirs): {
  hasGit: boolean;
  signature: string;
} {
  const gitDirs = new Set<string>();
  for (const rootDir of rootDirs) {
    const gitDir = resolveGitDir(rootDir.dir);
    if (gitDir) gitDirs.add(gitDir);
  }
  if (gitDirs.size === 0) return { hasGit: false, signature: "" };
  const parts = [...gitDirs].sort().map((gitDir) => {
    const indexMtime = statMtimeMs(join(gitDir, "index"));
    const headMtime = statMtimeMs(join(gitDir, "HEAD"));
    return `${gitDir}:${indexMtime}:${headMtime}`;
  });
  return { hasGit: true, signature: parts.join("|") };
}

function sanitizeRootPrefix(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "root";
}

function buildRootPrefixMap(
  db: DatabaseSync,
  projectId: string,
  rootDirs: GraphRootDirs,
): Map<string | null, string> {
  const map = new Map<string | null, string>();
  map.set(null, "");
  const rows = db
    .prepare("SELECT id, path, label FROM workspace_roots WHERE project_id = ? ORDER BY path")
    .all(projectId) as Array<{ id: string; path: string; label: string | null }>;
  const used = new Set<string>();
  for (const ws of rows) {
    const base = sanitizeRootPrefix(ws.label || basename(resolve(ws.path)) || ws.id.slice(0, 8));
    let prefix = `@${base}`;
    if (used.has(prefix)) prefix = `@${base}-${ws.id.slice(0, 8)}`;
    used.add(prefix);
    map.set(ws.id, prefix);
  }
  for (const r of rootDirs) {
    if (r.rootId !== null && !map.has(r.rootId)) {
      const base = sanitizeRootPrefix(basename(resolve(r.dir)) || r.rootId.slice(0, 8));
      let prefix = `@${base}`;
      if (used.has(prefix)) prefix = `@${base}-${r.rootId.slice(0, 8)}`;
      used.add(prefix);
      map.set(r.rootId, prefix);
    }
  }
  return map;
}

function isCandidateRelSafe(relInRoot: string): boolean {
  const segments = relInRoot.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg.startsWith(".")) return false;
    if (i < segments.length - 1 && DEFAULT_SKIP_DIRS.has(seg)) return false;
  }
  return true;
}

function readGitPorcelainForRoot(realDir: string): string[] {
  try {
    const env = cleanGitEnv();
    const git = resolveBin("git", { cwd: realDir, env, exclude: [realDir] });
    if (!git) return [];
    const options: ExecFileSyncOptionsWithStringEncoding = {
      cwd: realDir,
      env,
      encoding: "utf8",
      timeout: GIT_FRESHNESS_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    };
    // Porcelain paths are repository-relative. Strip Git's own prefix before resolving
    // against the native root so Git's absolute path spelling cannot affect scope checks.
    const prefix = execFileSync(
      git,
      [...SAFE_GIT_ARGS, "rev-parse", "--show-prefix"],
      options,
    ).replace(/\r?\n$/, "");
    const raw = execFileSync(
      git,
      [...SAFE_GIT_ARGS, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."],
      options,
    );
    const tokens = raw.split("\0");
    const paths: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const p = entry.slice(3);
      if (p) paths.push(p);
      if (
        (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") &&
        i + 1 < tokens.length
      ) {
        const orig = tokens[++i];
        if (orig) paths.push(orig);
      }
    }
    return paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
  } catch {
    return [];
  }
}

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function readGitCommitFilesForRoot(realDir: string, commitSha: string): string[] {
  if (!COMMIT_SHA_RE.test(commitSha)) return [];
  try {
    const env = cleanGitEnv();
    const git = resolveBin("git", { cwd: realDir, env, exclude: [realDir] });
    if (!git) return [];
    const options: ExecFileSyncOptionsWithStringEncoding = {
      cwd: realDir,
      env,
      encoding: "utf8",
      timeout: GIT_FRESHNESS_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    };
    const prefix = execFileSync(
      git,
      [...SAFE_GIT_ARGS, "rev-parse", "--show-prefix"],
      options,
    ).replace(/\r?\n$/, "");
    const raw = execFileSync(
      git,
      [
        ...SAFE_GIT_ARGS,
        "diff-tree",
        "--root",
        "--no-commit-id",
        "--name-only",
        "-r",
        "-z",
        commitSha,
      ],
      options,
    );
    return raw
      .split("\0")
      .filter((path) => path.length > 0 && path.startsWith(prefix))
      .map((path) => path.slice(prefix.length));
  } catch {
    return [];
  }
}

export function checkGraphFreshness(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rootDirs: GraphRootDirs,
  options?: {
    ttlMs?: number;
    includeStaleFiles?: boolean;
    candidateFiles?: readonly string[];
    commitSha?: string;
  },
): GraphFreshnessResult {
  return withDatabase(dbOrPath, (db) => {
    const totalFiles = (
      db.prepare("SELECT COUNT(*) AS c FROM files WHERE project_id = ?").get(projectId) as {
        c: number;
      }
    ).c;

    const nestedExcludes = computeNestedRootExcludesSync(rootDirs);

    if (totalFiles === 0) {
      for (const rootDir of rootDirs) {
        if (hasAnyCodeFileBounded(resolve(rootDir.dir), nestedExcludes.get(rootDir.rootId))) {
          return { stale: true, reason: "not_indexed", checked_files: 0 };
        }
      }
      return { stale: false, checked_files: 0 };
    }

    const candidateFiles = options?.candidateFiles ?? [];
    const commitSha = options?.commitSha;
    const hasCandidates = candidateFiles.length > 0 || Boolean(commitSha);
    const gitState = readGitStateMtimes(rootDirs);
    const ttlMs = options?.ttlMs ?? (gitState.hasGit ? DEFAULT_GRAPH_FRESHNESS_TTL_MS : 0);
    const cacheKey = `${projectId}\0${rootDirs
      .map((r) => `${r.rootId ?? ""}:${resolve(r.dir)}`)
      .sort()
      .join("|")}`;

    if (ttlMs > 0 && !hasCandidates) {
      const cached = freshnessCache.get(cacheKey);
      if (
        cached &&
        cached.totalFiles === totalFiles &&
        cached.gitSignature === gitState.signature &&
        Date.now() < cached.expiresAt
      ) {
        return cached.result;
      }
    }

    if (!isGraphParserCurrent(db, projectId)) {
      return { stale: true, reason: "parser_version", checked_files: 0 };
    }

    const rootById = new Map<
      string | null,
      { absDir: string; realDir: string; excludeDirs: string[] }
    >();
    for (const rootDir of rootDirs) {
      const absDir = resolve(rootDir.dir);
      const realDir = safeRealpathSync(absDir);
      const excludeDirs = nestedExcludes.get(rootDir.rootId) ?? [];
      rootById.set(rootDir.rootId, { absDir, realDir, excludeDirs });
    }

    const dirtySet = new Set<string>();
    let hasMissing = false;
    let hasModifiedOrAdded = false;

    if (gitState.hasGit || hasCandidates) {
      const prefixByRootId = buildRootPrefixMap(db, projectId, rootDirs);
      const lookupFileStmt = db.prepare(
        "SELECT id, mtime_ms FROM files WHERE project_id = ? AND path = ?",
      );
      const checkCandidate = (rootId: string | null, rawRel: string): void => {
        const rootEntry = rootById.get(rootId);
        if (!rootEntry) return;
        const prefix = prefixByRootId.get(rootId) ?? "";
        const absCandidate = resolve(rootEntry.realDir, rawRel);
        // Files owned by a nested sub-root are tracked under that root's prefix instead.
        if (isInsideAnyDir(absCandidate, rootEntry.excludeDirs)) return;
        const relInRoot = toRelInsideRoot(rootEntry.realDir, absCandidate);
        if (!relInRoot || !isCandidateRelSafe(relInRoot)) return;
        const displayPath = prefix ? `${prefix}/${relInRoot}` : relInRoot;
        if (dirtySet.has(displayPath)) return;
        const existing = lookupFileStmt.get(projectId, displayPath) as
          | { id: number; mtime_ms: number | null }
          | undefined;
        if (existing) {
          try {
            const lst = lstatSync(absCandidate);
            if (lst.isSymbolicLink() || !lst.isFile()) {
              hasMissing = true;
              dirtySet.add(displayPath);
              return;
            }
            const realCand = realpathSync(absCandidate);
            if (!isWithinRoot(rootEntry.realDir, realCand)) {
              hasMissing = true;
              dirtySet.add(displayPath);
              return;
            }
            if (existing.mtime_ms === null || Math.floor(lst.mtimeMs) !== existing.mtime_ms) {
              hasModifiedOrAdded = true;
              dirtySet.add(displayPath);
            }
          } catch {
            hasMissing = true;
            dirtySet.add(displayPath);
          }
        } else {
          const ext = extname(relInRoot).toLowerCase();
          if (!INDEXABLE_EXT.has(ext)) return;
          try {
            const lst = lstatSync(absCandidate);
            if (lst.isSymbolicLink() || !lst.isFile() || lst.size > DEFAULT_MAX_FILE_BYTES) {
              return;
            }
            const realCand = realpathSync(absCandidate);
            if (!isWithinRoot(rootEntry.realDir, realCand)) return;
            hasModifiedOrAdded = true;
            dirtySet.add(displayPath);
          } catch {
            // Ignore vanished untracked entry
          }
        }
      };

      if (gitState.hasGit) {
        for (const rootDir of rootDirs) {
          const rootEntry = rootById.get(rootDir.rootId);
          if (!rootEntry) continue;
          for (const gitRel of readGitPorcelainForRoot(rootEntry.realDir)) {
            checkCandidate(rootDir.rootId, gitRel);
          }
          if (commitSha) {
            for (const commitRel of readGitCommitFilesForRoot(rootEntry.realDir, commitSha)) {
              checkCandidate(rootDir.rootId, commitRel);
            }
          }
        }
      }

      if (hasCandidates) {
        const rootIdByPrefix = new Map<string, string>();
        for (const [rootId, prefix] of prefixByRootId) {
          if (rootId !== null && prefix) rootIdByPrefix.set(prefix, rootId);
        }
        const primaryEntry = rootById.get(null);
        for (const rawCandidate of candidateFiles) {
          const candidate = rawCandidate.trim().replaceAll("\\", "/");
          if (!candidate) continue;
          if (candidate.startsWith("@")) {
            const slashIdx = candidate.indexOf("/");
            if (slashIdx > 1) {
              const matchedRootId = rootIdByPrefix.get(candidate.slice(0, slashIdx));
              if (matchedRootId !== undefined) {
                checkCandidate(matchedRootId, candidate.slice(slashIdx + 1));
                continue;
              }
            }
          }
          if (!primaryEntry) continue;
          const absFromPrimary = resolve(primaryEntry.realDir, candidate);
          if (isInsideAnyDir(absFromPrimary, primaryEntry.excludeDirs)) {
            for (const r of rootDirs) {
              if (r.rootId === null) continue;
              const sub = rootById.get(r.rootId);
              if (!sub || isInsideAnyDir(absFromPrimary, sub.excludeDirs)) continue;
              const relInSub = toRelInsideRoot(sub.realDir, absFromPrimary);
              if (relInSub) checkCandidate(r.rootId, relInSub);
            }
          } else {
            checkCandidate(null, candidate);
          }
        }
      }
    }

    type FreshnessRow = {
      id: number;
      root_id: string | null;
      path: string;
      mtime_ms: number | null;
    };

    let sampleRows: FreshnessRow[];
    if (totalFiles <= MAX_FRESHNESS_CHECK_FILES) {
      sampleRows = db
        .prepare(
          "SELECT id, root_id, path, mtime_ms FROM files WHERE project_id = ? ORDER BY id LIMIT ?",
        )
        .all(projectId, MAX_FRESHNESS_CHECK_FILES) as FreshnessRow[];
    } else {
      const half = Math.floor(MAX_FRESHNESS_CHECK_FILES / 2);
      const recentRows = db
        .prepare(
          "SELECT id, root_id, path, mtime_ms FROM files WHERE project_id = ? ORDER BY COALESCE(mtime_ms, 0) DESC, id ASC LIMIT ?",
        )
        .all(projectId, half) as FreshnessRow[];
      const spreadRows = db
        .prepare(
          "SELECT id, root_id, path, mtime_ms FROM files WHERE project_id = ? ORDER BY COALESCE(hash, ''), id ASC LIMIT ?",
        )
        .all(projectId, MAX_FRESHNESS_CHECK_FILES) as FreshnessRow[];
      const byId = new Map<number, FreshnessRow>();
      for (const row of recentRows) byId.set(row.id, row);
      for (const row of spreadRows) {
        if (byId.size >= MAX_FRESHNESS_CHECK_FILES) break;
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      sampleRows = [...byId.values()];
    }

    let checked = 0;
    for (const row of sampleRows) {
      const rootEntry = rootById.get(row.root_id);
      if (!rootEntry) continue;

      let relInRoot = row.path;
      if (row.root_id !== null && relInRoot.startsWith("@")) {
        const slashIdx = relInRoot.indexOf("/");
        if (slashIdx !== -1) relInRoot = relInRoot.slice(slashIdx + 1);
      }

      const candidate = resolve(rootEntry.absDir, relInRoot);
      if (!toRelInsideRoot(rootEntry.absDir, candidate)) continue;

      checked++;
      // Legacy duplicate: indexed under the parent root but owned by a nested sub-root.
      if (isInsideAnyDir(candidate, rootEntry.excludeDirs)) {
        if (dirtySet.size === 0 && !options?.includeStaleFiles) {
          return { stale: true, reason: "missing_files", checked_files: checked };
        }
        hasMissing = true;
        dirtySet.add(row.path);
        continue;
      }
      let diskMtimeMs: number;
      try {
        const lst = lstatSync(candidate);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          if (dirtySet.size === 0 && !options?.includeStaleFiles) {
            return { stale: true, reason: "missing_files", checked_files: checked };
          }
          hasMissing = true;
          dirtySet.add(row.path);
          continue;
        }
        const realCandidate = realpathSync(candidate);
        if (!isWithinRoot(rootEntry.realDir, realCandidate)) {
          if (dirtySet.size === 0 && !options?.includeStaleFiles) {
            return { stale: true, reason: "missing_files", checked_files: checked };
          }
          hasMissing = true;
          dirtySet.add(row.path);
          continue;
        }
        diskMtimeMs = Math.floor(lst.mtimeMs);
      } catch {
        if (dirtySet.size === 0 && !options?.includeStaleFiles) {
          return { stale: true, reason: "missing_files", checked_files: checked };
        }
        hasMissing = true;
        dirtySet.add(row.path);
        continue;
      }

      if (row.mtime_ms === null || diskMtimeMs !== row.mtime_ms) {
        hasModifiedOrAdded = true;
        dirtySet.add(row.path);
        if (!options?.includeStaleFiles && dirtySet.size > MICRO_REINDEX_MAX_FILES) {
          return { stale: true, reason: "modified_files", checked_files: checked };
        }
      }
    }

    if (dirtySet.size > 0) {
      const dirtyFiles = [...dirtySet].sort();
      const reason = hasMissing && !hasModifiedOrAdded ? "missing_files" : "modified_files";
      if (dirtyFiles.length <= MICRO_REINDEX_MAX_FILES) {
        return {
          stale: true,
          reason,
          checked_files: checked,
          modified_files: dirtyFiles,
          ...(options?.includeStaleFiles ? { stale_files: dirtyFiles } : {}),
        };
      }
      return {
        stale: true,
        reason,
        checked_files: checked,
        ...(options?.includeStaleFiles ? { stale_files: dirtyFiles } : {}),
      };
    }

    const result: GraphFreshnessResult = { stale: false, checked_files: checked };
    if (ttlMs > 0) {
      if (freshnessCache.size >= MAX_FRESHNESS_CACHE_ENTRIES) {
        const oldestKey = freshnessCache.keys().next().value;
        if (oldestKey !== undefined) freshnessCache.delete(oldestKey);
      }
      freshnessCache.set(cacheKey, {
        totalFiles,
        gitSignature: gitState.signature,
        expiresAt: Date.now() + ttlMs,
        result,
      });
    }
    return result;
  });
}

export type GraphFastPathState = {
  indexed_files: number;
  stale: boolean;
  reason?: string;
  modified_files?: string[];
};

export function getGraphIndexFastPathState(
  dbPath: string,
  projectId: string,
  rootDirs: GraphRootDirs,
): GraphFastPathState {
  return withDatabase(dbPath, (db) => {
    const indexed_files = (
      db.prepare("SELECT COUNT(*) AS c FROM files WHERE project_id = ?").get(projectId) as {
        c: number;
      }
    ).c;

    const freshness = checkGraphFreshness(db, projectId, rootDirs);
    return {
      indexed_files,
      stale: freshness.stale,
      ...(freshness.reason ? { reason: freshness.reason } : {}),
      ...(freshness.modified_files ? { modified_files: freshness.modified_files } : {}),
    };
  });
}
