import type { CatenextConfig, ScopeFileOverlap } from "@catenext/shared";

export class WorktreeError extends Error {}

export interface GitWorktreeRegistration {
  path: string;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

export interface RawGitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  prunable: boolean;
}

export interface CreateWorktreeOptions {
  branch?: string;
  base?: string;
  path?: string;
}

export type WorktreeStatus =
  | "primary"
  | "active"
  | "reserved"
  | "stale"
  | "orphaned"
  | "unmanaged"
  | "unavailable";

export interface WorktreeEntry extends GitWorktreeRegistration {
  primary: boolean;
  current: boolean;
  managed: boolean;
  status: WorktreeStatus;
  dirty: boolean | null;
  /** Branch tip is an ancestor of the default branch; null when unknown (no branch/default ref). */
  merged: boolean | null;
  eligible: boolean;
  /** Why this linked worktree is not eligible for prune; null when eligible or primary. */
  reason: string | null;
}

export interface WorktreeInventoryOptions {
  /** Configured root; SQLite state_file resolves against this path, not cwd. */
  root: string;
  config: Pick<CatenextConfig, "project_id" | "repo_name" | "state_file">;
  cwd?: string;
  /** Also treat clean managed worktrees whose branch is merged into the default branch as eligible. */
  merged?: boolean;
  /** Aborting kills any in-flight Git child and stops the scan (best-effort hints must not leak processes). */
  signal?: AbortSignal;
}

export interface WorktreeStatusLease {
  task_id: string;
  persona: string | null;
}

export interface WorktreeStatusEntry {
  path: string;
  branch: string | null;
  head: string | null;
  prunable: boolean;
  dirty_count: number;
  modified_files: string[];
  ahead_count: number;
  ahead_files: string[];
  lease?: WorktreeStatusLease;
  /** Branch tip is already merged into the local default branch (ahead files ignored). */
  merged?: boolean;
}

export interface WorktreeFileOverlap {
  file: string;
  worktrees: string[];
}

export interface WorktreeMergeConflict {
  source: string;
  target: string;
  conflicts: string[];
  conflict_count: number;
}

export interface WorktreeStatusResult {
  worktrees: WorktreeStatusEntry[];
  overlaps: WorktreeFileOverlap[];
  merge_conflicts?: WorktreeMergeConflict[];
  /** Planned scope_files overlaps across TODO/REVISION_REQUESTED/IN_PROGRESS tasks (`--planned`). */
  planned_overlaps?: ScopeFileOverlap[];
}

export interface ActiveWorktreeLease extends WorktreeStatusLease {
  branch: string | null;
  baseBranch: string | null;
  worktreePaths: string[];
}

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;
