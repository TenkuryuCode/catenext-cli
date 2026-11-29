import { isAbsolute } from "node:path";
import { findPlannedScopeOverlaps, type ScopeFileOverlap } from "@catenext/shared";
import { findProjectRoot, readConfig, stateFilePath } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { scrubText } from "../core/scrubber.js";
import type { LocalTask } from "../core/state.js";
import { loadProjectState } from "../db/project-codec.js";
import { isConsistent, LocalStore } from "../db/store.js";
import { samePath } from "./git-parsers.js";
import type { ActiveWorktreeLease, WorktreeFileOverlap } from "./types.js";

export const WORKTREE_HINT_TIMEOUT_MS = 250;

export async function readActiveWorktreeLeases(
  cwd: string,
  primaryPath?: string,
): Promise<ActiveWorktreeLease[]> {
  let root = await findProjectRoot(cwd, { managedWorktree: true });
  if (!root && primaryPath) {
    root = await findProjectRoot(primaryPath, { managedWorktree: true });
  }
  if (!root) return [];

  const config = await readConfig(root);
  const dbPath = stateFilePath(root, config);

  return (
    (await new LocalStore(dbPath).inspect((db) => {
      const { exists, project } = loadProjectState(db, config.project_id);
      if (!exists) return [];
      if (!isConsistent(project)) {
        throw new LocalServiceError("corrupt_state", "SQLite state tidak konsisten.");
      }
      return snapshotWorktreeLeases(project.tasks, config.repo_name);
    })) ?? []
  );
}

/** Read-only planned scope_files overlaps from SQLite state; empty when no project state. */
export async function readPlannedScopeOverlaps(
  cwd: string,
  primaryPath?: string,
): Promise<ScopeFileOverlap[]> {
  let root = await findProjectRoot(cwd, { managedWorktree: true });
  if (!root && primaryPath) {
    root = await findProjectRoot(primaryPath, { managedWorktree: true });
  }
  if (!root) return [];
  const config = await readConfig(root);
  const dbPath = stateFilePath(root, config);
  return (
    (await new LocalStore(dbPath).inspect((db) => {
      const { exists, project } = loadProjectState(db, config.project_id);
      if (!exists) return [];
      if (!isConsistent(project)) {
        throw new LocalServiceError("corrupt_state", "SQLite state tidak konsisten.");
      }
      return plannedOverlapsForTasks(project.tasks, config.repo_name);
    })) ?? []
  );
}

export function plannedOverlapsForTasks(tasks: LocalTask[], repo: string): ScopeFileOverlap[] {
  return findPlannedScopeOverlaps(
    tasks.map((t) => ({
      id: t.id,
      status: t.status,
      target_repo: t.target,
      dependencies: t.dependencies,
      scope_files: t.scope_files ?? [],
      archived_at: t.archived_at ?? null,
    })),
    { repo },
  ).map((o) => ({ ...o, path: scrubText(o.path) }));
}

/** Copy only lease metadata used by worktree status; no filesystem access or lease tokens. */
export function snapshotWorktreeLeases(tasks: LocalTask[], repo: string): ActiveWorktreeLease[] {
  return tasks.flatMap((task) => {
    if (!task.lease) return [];
    const worktreePaths = [task.lease.worktree?.worktree_path, task.branch?.worktree_path].filter(
      (p): p is string => typeof p === "string" && isAbsolute(p),
    );
    const branch = task.branch?.repo === repo ? task.branch.name : null;
    if (!worktreePaths.length && !branch) return [];
    return [
      {
        task_id: task.id,
        persona: task.lease.alias ?? task.persona ?? null,
        branch,
        baseBranch: task.lease.worktree?.base_branch ?? null,
        worktreePaths,
      },
    ];
  });
}

export function matchLeaseRecord(
  wtPath: string,
  wtBranch: string | null,
  leases: ActiveWorktreeLease[],
): ActiveWorktreeLease | undefined {
  const byPath = leases.find((lease) => lease.worktreePaths.some((p) => samePath(p, wtPath)));
  if (byPath) return byPath;
  if (wtBranch) {
    const byBranch = leases.find((lease) => lease.branch !== null && lease.branch === wtBranch);
    if (byBranch) return byBranch;
  }
  return undefined;
}

export function computeFileOverlaps(
  inspected: ReadonlyArray<{
    path: string;
    allDirtyFiles: readonly string[];
    allAheadFiles: readonly string[];
  }>,
): WorktreeFileOverlap[] {
  const fileToWorktrees = new Map<string, string[]>();
  for (const entry of inspected) {
    const touchedFiles = new Set([...entry.allDirtyFiles, ...entry.allAheadFiles]);
    for (const file of touchedFiles) {
      const list = fileToWorktrees.get(file);
      if (list) list.push(entry.path);
      else fileToWorktrees.set(file, [entry.path]);
    }
  }

  const overlaps: WorktreeFileOverlap[] = [];
  for (const [file, worktrees] of fileToWorktrees.entries()) {
    if (worktrees.length >= 2) {
      overlaps.push({
        file: scrubText(file),
        worktrees: worktrees.map((worktreePath) => scrubText(worktreePath)),
      });
    }
  }
  overlaps.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return overlaps;
}
