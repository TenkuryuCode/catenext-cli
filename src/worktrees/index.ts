export { createClaimWorktree, readManagedWorktree } from "./create.js";
export {
  parseGitDiffNameOnly,
  parseGitStatusPorcelain,
  parseMergeTreeConflicts,
  parseWorktreeListPorcelain,
  readGitWorktreeRegistrations,
} from "./git-parsers.js";
export {
  countPrunableWorktrees,
  type PruneOptions,
  type PruneSkip,
  pruneWorktrees,
  readWorktreeInventory,
} from "./lifecycle.js";
export {
  plannedOverlapsForTasks,
  readPlannedScopeOverlaps,
  snapshotWorktreeLeases,
  WORKTREE_HINT_TIMEOUT_MS,
} from "./overlap.js";
export {
  formatWorktreeStatus,
  readWorktreeOverlapHint,
  readWorktreeStatus,
} from "./status.js";
export {
  type ActiveWorktreeLease,
  type CreateWorktreeOptions,
  type WorktreeEntry,
  WorktreeError,
  type WorktreeFileOverlap,
  type WorktreeInventoryOptions,
  type WorktreeMergeConflict,
  type WorktreeStatus,
  type WorktreeStatusEntry,
  type WorktreeStatusLease,
  type WorktreeStatusResult,
} from "./types.js";
