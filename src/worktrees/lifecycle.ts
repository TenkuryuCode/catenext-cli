import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isMissingFile, stateFilePath } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import type { LocalTask } from "../core/state.js";
import { loadProjectState } from "../db/project-codec.js";
import { isConsistent, LocalStore } from "../db/store.js";
import { linkedAdmin, type Marker, readMarker } from "./create.js";
import {
  canonical,
  contains,
  git,
  gitDir,
  readGitWorktreeRegistrations,
  samePath,
} from "./git-parsers.js";
import type {
  GitWorktreeRegistration,
  WorktreeEntry,
  WorktreeInventoryOptions,
  WorktreeStatus,
} from "./types.js";

type Snapshot = Array<{ task: LocalTask; paths: string[] }>;

function inspectStore(options: WorktreeInventoryOptions) {
  return new LocalStore(stateFilePath(options.root, options.config));
}

async function snapshot(
  db: DatabaseSync,
  options: WorktreeInventoryOptions,
): Promise<Snapshot | null> {
  const { exists, project } = loadProjectState(db, options.config.project_id);
  if (!exists) return null;
  if (!isConsistent(project))
    throw new LocalServiceError("corrupt_state", "SQLite state tidak konsisten.");
  return Promise.all(
    project.tasks.map(async (task) => ({
      task,
      paths: await Promise.all(
        [task.branch?.worktree_path, task.lease?.worktree?.worktree_path]
          .filter((path): path is string => typeof path === "string" && isAbsolute(path))
          .map(canonical),
      ),
    })),
  );
}

function leaseStatus(
  tree: GitWorktreeRegistration,
  marker: Marker | null,
  records: Snapshot | null,
  repo: string,
): WorktreeStatus {
  if (!records) return "unavailable";
  const now = Date.now();
  let reserved = false;
  let stale = false;
  for (const { task, paths } of records) {
    const sameBranch = task.branch?.repo === repo && task.branch.name === tree.branch;
    const related =
      sameBranch || paths.some((path) => samePath(path, tree.path)) || task.id === marker?.task_id;
    const lease = task.lease;
    if (
      lease &&
      !(Date.parse(lease.expiresAt) <= now) &&
      (related || (lease.repo === repo && !lease.worktree))
    ) {
      return "active";
    }
    if (!related) continue;
    if (
      task.status === "NEEDS_REVIEW" ||
      task.status === "REVISION_REQUESTED" ||
      (task.status === "BLOCKED" && task.handoff)
    )
      reserved = true;
    if (lease || task.status === "DONE") stale = true;
  }
  if (reserved) return "reserved";
  if (!marker) return "unmanaged";
  return stale ? "stale" : "orphaned";
}

async function isDirty(path: string, admin: string) {
  try {
    // Git may otherwise remove ignored or hidden files. Fail closed for sparse/assume-unchanged
    // indexes and operations that keep important state under the admin directory instead.
    const files = await git(path, "ls-files", "-v", "-z");
    if (/(?:^|\0)[a-zS] /.test(files)) return true;
    for (const name of [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "BISECT_START",
      "sequencer",
      "rebase-apply",
      "rebase-merge",
    ]) {
      if (
        await lstat(join(admin, name)).catch((error: unknown) => {
          if (isMissingFile(error)) return null;
          throw error;
        })
      )
        return true;
    }
    return (
      (await git(
        path,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=none",
      )) !== ""
    );
  } catch {
    return null;
  }
}

async function describeTree(
  tree: GitWorktreeRegistration,
  primary: boolean,
  context: {
    current: string;
    common: string;
    records: Snapshot | null;
    config: WorktreeInventoryOptions["config"];
  },
): Promise<WorktreeEntry> {
  const path = await canonical(tree.path);
  tree = { ...tree, path };
  const current = contains(path, context.current);
  const entry: WorktreeEntry = {
    ...tree,
    primary,
    current,
    managed: false,
    status: "unavailable",
    dirty: null,
    eligible: false,
  };
  if (primary) return { ...entry, status: "primary" };
  if (tree.prunable) return entry;
  const admin = await linkedAdmin(path, context.common).catch(() => null);
  if (!admin) return entry;
  let marker = await readMarker(admin, path, tree.branch);
  if (
    marker &&
    (marker.project_id !== context.config.project_id || marker.repo !== context.config.repo_name)
  )
    marker = null;
  const status = leaseStatus(tree, marker, context.records, context.config.repo_name);
  const dirty = await isDirty(path, admin);
  return {
    ...entry,
    managed: marker !== null,
    status,
    dirty,
    eligible:
      !current && !tree.locked && dirty === false && (status === "stale" || status === "orphaned"),
  };
}

/** Read-only Git and SQLite inventory; never runs Git prune or migrates/creates SQLite state. */
export async function readWorktreeInventory(
  options: WorktreeInventoryOptions,
): Promise<WorktreeEntry[]> {
  const [trees, common, current, records] = await Promise.all([
    readGitWorktreeRegistrations(options.root),
    gitDir(options.root, "--git-common-dir"),
    realpath(options.cwd ?? process.cwd()),
    inspectStore(options).inspect((db) => snapshot(db, options)),
  ]);
  const entries: WorktreeEntry[] = [];
  for (const [index, tree] of trees.entries()) {
    entries.push(
      await describeTree(tree, index === 0, { common, current, records, config: options.config }),
    );
  }
  return entries;
}

export async function pruneWorktrees(options: WorktreeInventoryOptions, apply = false) {
  const worktrees = await readWorktreeInventory(options);
  const removed: string[] = [];
  const skipped: string[] = [];
  if (apply) {
    const store = inspectStore(options);
    for (const entry of worktrees.filter((tree) => tree.eligible)) {
      const result = await store.inspect(
        async (db) => {
          // Re-read leases and Git metadata under the same lock that claim and renew use.
          const [primary, ...linked] = await readGitWorktreeRegistrations(options.root);
          if (!primary || samePath(await canonical(primary.path), entry.path)) return false;
          const tree = linked.find((item) => samePath(item.path, entry.path));
          if (!tree || tree.branch !== entry.branch) return false;
          const refreshed = await describeTree(tree, false, {
            common: await gitDir(options.root, "--git-common-dir"),
            current: await realpath(options.cwd ?? process.cwd()),
            records: await snapshot(db, options),
            config: options.config,
          });
          if (!refreshed.eligible) return false;
          try {
            await git(options.root, "worktree", "remove", "--", entry.path);
            return true;
          } catch {
            return false; // Git may also refuse due to a concurrent change or submodules.
          }
        },
        { lock: true },
      );
      (result ? removed : skipped).push(entry.path);
    }
  }
  return { apply, worktrees, removed, skipped };
}
