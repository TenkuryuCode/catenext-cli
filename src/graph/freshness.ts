import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_SKIP_DIRS, isWithinRoot } from "../workspace/index.js";
import { type GraphRootDirs, isGraphParserCurrent, withDatabase } from "./db-helpers.js";
import { CODE_EXT } from "./parser-constants.js";
import { safeRealpathSync, toRelInsideRoot } from "./resolvers/shared.js";

export type GraphFreshnessResult = {
  stale: boolean;
  reason?: string;
  checked_files?: number;
  modified_files?: string[];
};

export const MICRO_REINDEX_MAX_FILES = 10;
const MAX_FRESHNESS_CHECK_FILES = 100;
const MAX_UNINDEXED_SCAN_DIRS = 64;
const MAX_UNINDEXED_SCAN_ENTRIES = 256;

function hasAnyCodeFileBounded(absDir: string): boolean {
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
          const realChild = realpathSync(full);
          if (isWithinRoot(realRoot, realChild) && !visited.has(realChild)) {
            visited.add(realChild);
            queue.push(realChild);
          }
          continue;
        }
        if (lst.isFile() && CODE_EXT.has(extname(entry.name).toLowerCase())) {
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

function readGitStateMtimes(rootDirs: GraphRootDirs): {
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

export function checkGraphFreshness(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rootDirs: GraphRootDirs,
  options?: { ttlMs?: number },
): GraphFreshnessResult {
  return withDatabase(dbOrPath, (db) => {
    const totalFiles = (
      db.prepare("SELECT COUNT(*) AS c FROM files WHERE project_id = ?").get(projectId) as {
        c: number;
      }
    ).c;

    if (totalFiles === 0) {
      for (const rootDir of rootDirs) {
        if (hasAnyCodeFileBounded(resolve(rootDir.dir))) {
          return { stale: true, reason: "not_indexed", checked_files: 0 };
        }
      }
      return { stale: false, checked_files: 0 };
    }

    const gitState = readGitStateMtimes(rootDirs);
    const ttlMs = options?.ttlMs ?? (gitState.hasGit ? DEFAULT_GRAPH_FRESHNESS_TTL_MS : 0);
    const cacheKey = `${projectId}\0${rootDirs
      .map((r) => `${r.rootId ?? ""}:${resolve(r.dir)}`)
      .sort()
      .join("|")}`;

    if (ttlMs > 0) {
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

    const rootById = new Map<string | null, { absDir: string; realDir: string }>();
    for (const rootDir of rootDirs) {
      const absDir = resolve(rootDir.dir);
      const realDir = safeRealpathSync(absDir);
      rootById.set(rootDir.rootId, { absDir, realDir });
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
    const modifiedFiles: string[] = [];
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
      let diskMtimeMs: number;
      try {
        const lst = lstatSync(candidate);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return { stale: true, reason: "missing_files", checked_files: checked };
        }
        const realCandidate = realpathSync(candidate);
        if (!isWithinRoot(rootEntry.realDir, realCandidate)) {
          return { stale: true, reason: "missing_files", checked_files: checked };
        }
        diskMtimeMs = Math.floor(lst.mtimeMs);
      } catch {
        return { stale: true, reason: "missing_files", checked_files: checked };
      }

      if (row.mtime_ms === null || diskMtimeMs !== row.mtime_ms) {
        modifiedFiles.push(row.path);
        if (modifiedFiles.length > MICRO_REINDEX_MAX_FILES) {
          return { stale: true, reason: "modified_files", checked_files: checked };
        }
      }
    }

    if (modifiedFiles.length > 0) {
      return {
        stale: true,
        reason: "modified_files",
        checked_files: checked,
        modified_files: modifiedFiles,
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
