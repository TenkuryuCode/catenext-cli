export { createClaimWorktree, readManagedCheckout, readManagedWorktree } from "./create.js";
export {
  assertCleanCheckout,
  assertGitVersion,
  type EnsureEpicWorktreeOptions,
  type EnsureEpicWorktreeResult,
  type EpicMarkerFile,
  ensureEpicWorktree,
  type IntegrateTaskShaOptions,
  type IntegrateTaskShaResult,
  integrateTaskSha,
  readEpicMarker,
  switchToBranch,
  switchToNewTaskBranch,
} from "./epic.js";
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
  type DetectedInstall,
  detectInstallArgv,
  detectLockfile,
  hashLockfile,
  type RunSetupOptions,
  runSetup,
  setupEnv,
} from "./setup.js";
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
