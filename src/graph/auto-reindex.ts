import type { DatabaseSync } from "node:sqlite";
import type { GraphIndexResult, GraphRootDirs } from "./db-helpers.js";
import { type GraphFreshnessResult, MICRO_REINDEX_MAX_FILES } from "./freshness.js";
import { indexProjectGraph } from "./indexer.js";
import { microReindexModifiedFiles } from "./micro-reindex.js";

/** Set to any non-empty value to disable brief/hook auto-reindex (falls back to the stale hint). */
export const AUTO_REINDEX_DISABLE_ENV = "CATENEXT_NO_AUTO_REINDEX";

export function isAutoReindexDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[AUTO_REINDEX_DISABLE_ENV];
  return raw !== undefined && raw !== "" && raw !== "0" && raw.toLowerCase() !== "false";
}

export type StaleGraphReindexOutcome = {
  /** `micro`: only the dirty files were reparsed; `incremental`: full walk, reparsing changed hashes. */
  mode: "micro" | "incremental";
  reason: string;
  /** Files reparsed by the micro path (undefined for the incremental walk). */
  reindexed?: number;
  counts: GraphIndexResult;
};

/**
 * Refresh a stale graph without a manual `catenext index`.
 * Small dirty sets use the micro path; otherwise the hash-incremental walk reparses only files whose
 * content hash changed. Parser upgrades (full reparse) and never-indexed projects are left to the
 * explicit command unless `allowFullReparse` is set. Returns null when nothing was done.
 */
export async function reindexStaleGraph(
  db: DatabaseSync,
  projectId: string,
  rootDirs: GraphRootDirs,
  freshness: GraphFreshnessResult,
  options: { allowFullReparse?: boolean } = {},
): Promise<StaleGraphReindexOutcome | null> {
  if (!freshness.stale) return null;
  const reason = freshness.reason ?? "changed";
  if ((reason === "parser_version" || reason === "not_indexed") && !options.allowFullReparse) {
    return null;
  }
  const dirty = freshness.modified_files;
  if (
    (reason === "modified_files" || reason === "missing_files") &&
    dirty &&
    dirty.length > 0 &&
    dirty.length <= MICRO_REINDEX_MAX_FILES
  ) {
    const micro = await microReindexModifiedFiles(db, projectId, rootDirs, dirty);
    if (micro.applied) {
      return { mode: "micro", reason, reindexed: micro.reindexed, counts: micro.counts };
    }
  }
  const primary = rootDirs.find((rootDir) => rootDir.rootId === null);
  if (!primary) return null;
  const counts = await indexProjectGraph(db, projectId, primary.dir);
  return { mode: "incremental", reason, counts };
}
