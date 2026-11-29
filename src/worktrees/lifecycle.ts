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
  gitAbortable,
  gitDir,
  readGitWorktreeRegistrations,
  resolveDefaultBaseRef,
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

async function isDirty(path: string, admin: string, signal?: AbortSignal) {
  try {
    // Gitignored files (node_modules, dist) are rebuildable and do not count as dirty. Fail closed
    // for sparse/assume-unchanged indexes and operations that keep important state under the admin directory instead.
    const files = await gitAbortable(signal, path, "ls-files", "-v", "-z");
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
      (await gitAbortable(
        signal,
        path,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      )) !== ""
    );
  } catch {
    return null;
  }
}

interface DefaultRef {
  ref: string;
  /** Short branch name of the default ref, never deletable. */
  name: string;
}

async function isMerged(
  root: string,
  branch: string | null,
  base: DefaultRef | null,
  signal?: AbortSignal,
) {
  if (!branch || !base) return null;
  try {
    await gitAbortable(
      signal,
      root,
      "merge-base",
      "--is-ancestor",
      `refs/heads/${branch}`,
      base.ref,
    );
    return true;
  } catch (error) {
    // Exit code 1 means "not an ancestor"; anything else (missing ref, timeout) is unknown.
    return (error as { code?: unknown }).code === 1 ? false : null;
  }
}

function ineligibleReason(
  entry: WorktreeEntry,
  merged: boolean | undefined,
  base: DefaultRef | null,
): string | null {
  if (entry.current) return "current working directory is inside this worktree";
  if (entry.locked) return "worktree is locked";
  if (entry.dirty === null) return "could not inspect worktree state";
  if (entry.dirty) return "has uncommitted or untracked (non-ignored) changes";
  if (entry.status === "active") return "has an active task lease";
  if (entry.status === "unavailable") return "worktree state is unavailable";
  if (entry.status === "stale" || entry.status === "orphaned") return null;
  if (!merged) {
    return entry.status === "reserved"
      ? "awaiting review (use --merged once its branch is merged)"
      : "not created by catenext";
  }
  if (!entry.managed) return "not created by catenext";
  if (entry.merged === true) return null;
  return entry.merged === null
    ? "cannot determine merge state"
    : `branch is not merged into ${base?.name ?? "the default branch"}`;
}

async function describeTree(
  tree: GitWorktreeRegistration,
  primary: boolean,
  context: {
    current: string;
    common: string;
    records: Snapshot | null;
    config: WorktreeInventoryOptions["config"];
    root: string;
    base: DefaultRef | null;
    merged?: boolean;
    signal?: AbortSignal;
  },
): Promise<WorktreeEntry> {
  context.signal?.throwIfAborted();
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
    merged: null,
    eligible: false,
    reason: null,
  };
  if (primary) return { ...entry, status: "primary" };
  if (tree.prunable) return { ...entry, reason: "checkout directory is missing" };
  const admin = await linkedAdmin(path, context.common).catch(() => null);
  if (!admin) return { ...entry, reason: "not a valid linked worktree" };
  let marker = await readMarker(admin, path, tree.branch);
  if (
    marker &&
    (marker.project_id !== context.config.project_id || marker.repo !== context.config.repo_name)
  )
    marker = null;
  const status = leaseStatus(tree, marker, context.records, context.config.repo_name);
  const dirty = await isDirty(path, admin, context.signal);
  const merged = await isMerged(context.root, tree.branch, context.base, context.signal);
  const described: WorktreeEntry = { ...entry, managed: marker !== null, status, dirty, merged };
  const reason = ineligibleReason(described, context.merged, context.base);
  return { ...described, eligible: reason === null, reason };
}

async function defaultRef(
  root: string,
  primaryBranch: string | null,
  signal?: AbortSignal,
): Promise<DefaultRef | null> {
  const resolved = await resolveDefaultBaseRef(
    async (cwd, args) => gitAbortable(signal, cwd, ...args),
    root,
    primaryBranch,
  );
  if (!resolved) return null;
  const name = resolved.ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, "");
  return { ref: resolved.ref, name };
}

/** Read-only Git and SQLite inventory; never runs Git prune or migrates/creates SQLite state. */
export async function readWorktreeInventory(
  options: WorktreeInventoryOptions,
): Promise<WorktreeEntry[]> {
  const [trees, common, current, records] = await Promise.all([
    readGitWorktreeRegistrations(options.root, options.signal),
    gitDir(options.root, "--git-common-dir", options.signal),
    realpath(options.cwd ?? process.cwd()),
    inspectStore(options).inspect((db) => snapshot(db, options)),
  ]);
  options.signal?.throwIfAborted();
  const base = await defaultRef(options.root, trees[0]?.branch ?? null, options.signal).catch(
    () => null,
  );
  const entries: WorktreeEntry[] = [];
  for (const [index, tree] of trees.entries()) {
    entries.push(
      await describeTree(tree, index === 0, {
        common,
        current,
        records,
        config: options.config,
        root: options.root,
        base,
        ...(options.merged ? { merged: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    );
  }
  return entries;
}

export interface PruneOptions {
  apply?: boolean;
  /** Also prune clean managed worktrees whose branch is merged into the default branch. */
  merged?: boolean;
  /** After removing a worktree, delete its branch if (and only if) it is merged into the default branch. */
  deleteBranch?: boolean;
}

export interface PruneSkip {
  path: string;
  branch: string | null;
  reason: string;
}

/** Delete a branch only when it is an ancestor of the default branch and not the default itself. */
async function deleteMergedBranch(root: string, branch: string | null, base: DefaultRef | null) {
  if (!branch || !base || branch === base.name || ["main", "master"].includes(branch))
    return "branch is the default branch or unknown";
  if ((await isMerged(root, branch, base)) !== true) return "branch is not merged";
  const [primary] = await readGitWorktreeRegistrations(root);
  if (primary?.branch === branch) return "branch is checked out in the primary worktree";
  try {
    // Re-verified as an ancestor above, so -D cannot lose commits; -d would compare against HEAD.
    await git(root, "branch", "-D", "--", branch);
    return null;
  } catch {
    return "branch is checked out elsewhere or could not be deleted";
  }
}

export async function pruneWorktrees(
  options: WorktreeInventoryOptions,
  applyOrOptions: boolean | PruneOptions = false,
) {
  const flags: PruneOptions =
    typeof applyOrOptions === "boolean" ? { apply: applyOrOptions } : applyOrOptions;
  const apply = Boolean(flags.apply);
  const opts: WorktreeInventoryOptions = { ...options, ...(flags.merged ? { merged: true } : {}) };
  const worktrees = await readWorktreeInventory(opts);
  const removed: string[] = [];
  const skipped: string[] = [];
  const skip_reasons: PruneSkip[] = worktrees
    .filter((tree) => !tree.primary && !tree.eligible)
    .map((tree) => ({ path: tree.path, branch: tree.branch, reason: tree.reason ?? "ineligible" }));
  const branches_deleted: string[] = [];
  const branches_kept: PruneSkip[] = [];
  if (apply) {
    const store = inspectStore(opts);
    for (const entry of worktrees.filter((tree) => tree.eligible)) {
      let failure = "re-check failed: worktree changed, became active, or is no longer eligible";
      const result = await store.inspect(
        async (db) => {
          // Re-read leases and Git metadata under the same lock that claim and renew use.
          const [primary, ...linked] = await readGitWorktreeRegistrations(opts.root);
          if (!primary || samePath(await canonical(primary.path), entry.path)) return false;
          const tree = linked.find((item) => samePath(item.path, entry.path));
          if (!tree || tree.branch !== entry.branch) return false;
          const base = await defaultRef(opts.root, primary.branch).catch(() => null);
          const refreshed = await describeTree(tree, false, {
            common: await gitDir(opts.root, "--git-common-dir"),
            current: await realpath(opts.cwd ?? process.cwd()),
            records: await snapshot(db, opts),
            config: opts.config,
            root: opts.root,
            base,
            ...(opts.merged ? { merged: true } : {}),
          });
          if (!refreshed.eligible) return false;
          try {
            await git(opts.root, "worktree", "remove", "--", entry.path);
          } catch {
            failure = "git refused to remove the worktree (concurrent change or submodules)";
            return false;
          }
          if (flags.deleteBranch) {
            const why = await deleteMergedBranch(opts.root, entry.branch, base);
            if (why) branches_kept.push({ path: entry.path, branch: entry.branch, reason: why });
            else if (entry.branch) branches_deleted.push(entry.branch);
          }
          return true;
        },
        { lock: true },
      );
      if (result) removed.push(entry.path);
      else {
        skipped.push(entry.path);
        skip_reasons.push({ path: entry.path, branch: entry.branch, reason: failure });
      }
    }
  }
  return { apply, worktrees, removed, skipped, skip_reasons, branches_deleted, branches_kept };
}

/** Count worktrees prunable with `--merged`; used for list and brief hints. */
export async function countPrunableWorktrees(options: WorktreeInventoryOptions) {
  // Cheap pre-check (one Git call): with no linked worktrees there is nothing to scan, so the
  // heavier per-tree Git + SQLite inventory never starts.
  const trees = await readGitWorktreeRegistrations(options.root, options.signal);
  if (trees.length <= 1) return 0;
  options.signal?.throwIfAborted();
  const entries = await readWorktreeInventory({ ...options, merged: true });
  return entries.filter((entry) => entry.eligible).length;
}
