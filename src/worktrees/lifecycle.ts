import { execFile } from "node:child_process";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  type CatenextConfig,
  DEFAULT_SETUP_TIMEOUT_S,
  epicIntegrationBranch,
  epicTaskBranch,
} from "@catenext/shared";
import { requireBin } from "../core/bin-resolve.js";
import { isMissingFile, readConfig, stateFilePath } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { unlinkWithRetry } from "../core/fs-retry.js";
import { isWithin } from "../core/paths.js";
import type { LocalTask } from "../core/state.js";
import { loadProjectState } from "../db/project-codec.js";
import { isConsistent, LocalStore } from "../db/store.js";
import { readRun } from "../epic-run/store.js";
import { linkedAdmin, type Marker, readMarker } from "./create.js";
import {
  assertCleanCheckout,
  commitOf,
  deleteIntegratedEpicBranches,
  EPIC_CREATION_GUARD,
  epicAncestor,
  epicHead,
  epicReservationReason,
  lockEpicReservation,
  ownsEpicReservation,
  parkForEpicVerification,
  readEpicMarker,
  removeEpicCheckout,
  unlockEpicReservation,
} from "./epic.js";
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
import { setupEnv } from "./setup.js";
import type {
  GitWorktreeRegistration,
  WorktreeEntry,
  WorktreeInventoryOptions,
  WorktreeStatus,
} from "./types.js";

type CleanupConfig = WorktreeInventoryOptions["config"] &
  Pick<CatenextConfig, "cleanup" | "verify" | "cache" | "setup">;
type InventoryOptions = Omit<WorktreeInventoryOptions, "config"> & {
  config: CleanupConfig;
  registrations?: GitWorktreeRegistration[];
};
const exec = promisify(execFile);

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

function cleanupError(message: string): never {
  throw new LocalServiceError("epic_cleanup_refused", message);
}

function matchesEpicTaskBranch(epicId: string, taskId: string, branch: string) {
  const first = epicTaskBranch(epicId, taskId);
  return (
    branch === first ||
    (branch.startsWith(`${first}-r`) && /^[1-9]\d*$/.test(branch.slice(first.length + 2)))
  );
}

async function eligibleEpicSha(
  root: string,
  epicId: string,
  tasks: LocalTask[],
  signal?: AbortSignal,
) {
  const peers = tasks.filter((task) => task.epicId === epicId);
  if (!peers.length || peers.some((task) => task.status !== "DONE" || task.lease || task.stale))
    return;
  const branch = epicIntegrationBranch(epicId);
  const sha = await commitOf(root, branch, signal);
  let ownsIntegration = false;
  for (const { id, integrated_commit: proof, handoff } of peers) {
    if (!handoff || !(await epicAncestor(root, handoff.last_commit_hash, sha, signal))) return;
    if (proof?.branch === branch && matchesEpicTaskBranch(epicId, id, handoff.git_branch)) {
      if (!(await epicAncestor(root, proof.sha, sha, signal))) return;
      ownsIntegration = true;
    }
  }
  if (ownsIntegration) return { branch, sha, peers };
}

/** Recheck the DB and Git identities under the same lock used by claim, handoff and release. */
async function inspectEpicCleanup(
  db: DatabaseSync,
  opts: InventoryOptions,
  path: string,
  expectedEpic?: string,
  reason?: string,
) {
  const { root, config } = opts;
  const [primary, ...linked] = await readGitWorktreeRegistrations(root);
  const tree = linked.find((item) => samePath(item.path, path));
  if (
    !primary ||
    !samePath(primary.path, root) ||
    !tree ||
    tree.prunable ||
    tree.branch ||
    isWithin(path, root) ||
    isWithin(root, path) ||
    isWithin(await realpath(opts.cwd ?? process.cwd()), path) ||
    linked.some(
      (entry) =>
        !samePath(entry.path, path) && (isWithin(entry.path, path) || isWithin(path, entry.path)),
    )
  ) {
    cleanupError("Epic checkout is not a removable detached worktree.");
  }
  const common = await gitDir(root, "--git-common-dir");
  const admin = await linkedAdmin(path, common);
  const marker = await readEpicMarker(admin, path);
  if (
    !marker ||
    marker.project_id !== config.project_id ||
    marker.repo !== config.repo_name ||
    (expectedEpic && marker.epic_id !== expectedEpic) ||
    marker.integration_branch !== epicIntegrationBranch(marker.epic_id)
  ) {
    cleanupError("Epic checkout identity changed.");
  }
  const matches = await Promise.all(
    linked
      .filter((entry) => !samePath(entry.path, path) && !entry.prunable)
      .map(async (entry) => {
        const other = await linkedAdmin(entry.path, common)
          .then((dir) => readEpicMarker(dir, entry.path))
          .catch(() => null);
        return (
          other?.epic_id === marker.epic_id &&
          other.project_id === config.project_id &&
          other.repo === config.repo_name
        );
      }),
  );
  if (
    matches.some(Boolean) ||
    [primary, ...linked].some((entry) => entry.branch === marker.integration_branch)
  ) {
    cleanupError("Epic checkout is ambiguous or its integration ref is checked out.");
  }
  if (
    (reason ? !(await ownsEpicReservation(path, common, reason)) : tree.locked) ||
    (await lstat(join(common, EPIC_CREATION_GUARD)).then(
      () => true,
      (error) => {
        if (isMissingFile(error)) return false;
        throw error;
      },
    ))
  )
    cleanupError("Epic checkout has a conflicting or interrupted reservation.");
  const run = readRun(db, config.project_id, marker.epic_id);
  if (run && run.status !== "CLOSED") cleanupError("Epic run is active.");
  const records = await snapshot(db, opts);
  if (
    !records ||
    records.some(
      ({ task, paths }) =>
        task.lease &&
        ((task.epicId === marker.epic_id && task.lease.repo === config.repo_name) ||
          paths.some((p) => samePath(p, path)) ||
          (task.lease.repo === config.repo_name && !task.lease.worktree)),
    )
  )
    cleanupError("Epic checkout has an unreleased lease or unavailable state.");
  const proof = await eligibleEpicSha(
    root,
    marker.epic_id,
    records.map(({ task }) => task),
  );
  if (!proof) return;
  if ((await isDirty(path, admin)) !== false)
    cleanupError("Epic checkout is dirty or cannot be inspected.");
  if (!(await epicAncestor(root, await epicHead(path), proof.sha))) {
    cleanupError("Detached checkout contains commits not in integration.");
  }
  return { ...proof, common, epicId: marker.epic_id, marker };
}

async function verifyEpic(path: string, config: CleanupConfig) {
  const [program, ...args] = config.verify?.integrate ?? [];
  if (!program) return;
  // Same allowlist as setup: verify runs integrated task code, never with service secrets.
  const env = setupEnv(config.cache, config.verify);
  try {
    const binary = isAbsolute(program)
      ? program
      : requireBin(program, { cwd: path, env, exclude: [path] });
    const child = exec(binary, args, {
      cwd: path,
      env,
      shell: false,
      timeout: (config.setup?.timeout_s ?? DEFAULT_SETUP_TIMEOUT_S) * 1000,
      maxBuffer: 8 * 1024 * 1024,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    child.child.stdin?.end();
    await child;
  } catch {
    cleanupError("Integration verification failed; epic checkout kept.");
  }
}

async function cleanupEpicCheckout(
  opts: InventoryOptions,
  path: string,
  deleteBranches: boolean,
  expectedEpic?: string,
) {
  const store = inspectStore(opts);
  const reason = epicReservationReason("cleanup");
  const reserved = await store.inspect(
    async (db) => {
      const candidate = await inspectEpicCleanup(db, opts, path, expectedEpic);
      if (!candidate) return;
      await lockEpicReservation(opts.root, path, reason);
      return candidate;
    },
    { lock: true },
  );
  if (!reserved) return;

  let switchUncertain = false;
  try {
    switchUncertain = true;
    await parkForEpicVerification(path, reserved.sha, reserved.common, reason);
    switchUncertain = false;
    await verifyEpic(path, opts.config);

    const result = await store.inspect(
      async (db) => {
        if (expectedEpic) {
          const fresh = await readConfig(opts.root);
          if (
            fresh.cleanup?.after !== "integrate" ||
            fresh.project_id !== opts.config.project_id ||
            fresh.repo_name !== opts.config.repo_name ||
            JSON.stringify(fresh.verify?.integrate) !==
              JSON.stringify(opts.config.verify?.integrate) ||
            !samePath(stateFilePath(opts.root, fresh), stateFilePath(opts.root, opts.config))
          ) {
            cleanupError("Automatic cleanup authorization changed during verification.");
          }
        }
        const candidate = await inspectEpicCleanup(db, opts, path, reserved.epicId, reason);
        if (
          !candidate ||
          candidate.sha !== reserved.sha ||
          JSON.stringify(candidate.marker) !== JSON.stringify(reserved.marker) ||
          (await epicHead(path)) !== reserved.sha
        ) {
          cleanupError("Integration or checkout changed during verification.");
        }
        await assertCleanCheckout(path, null);
        const checkedOut = new Set(
          (await readGitWorktreeRegistrations(opts.root)).map((tree) => tree.branch),
        );
        const refs = deleteBranches
          ? (
              await git(
                opts.root,
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                `refs/heads/catenext/epic/${reserved.epicId}/`,
              )
            )
              .trim()
              .split("\n")
          : [];
        const branches: { branch: string; sha: string }[] = [];
        for (const ref of refs) {
          const [fullRef, sha] = ref.split(" ");
          const branch = fullRef?.replace(/^refs\/heads\//, "");
          if (
            !branch ||
            !sha ||
            checkedOut.has(branch) ||
            !candidate.peers.some(({ id }) => matchesEpicTaskBranch(reserved.epicId, id, branch)) ||
            !(await epicAncestor(opts.root, sha, reserved.sha))
          )
            continue;
          branches.push({ branch, sha });
        }
        if (
          (await commitOf(opts.root, reserved.branch)) !== reserved.sha ||
          !(await ownsEpicReservation(path, reserved.common, reason))
        ) {
          cleanupError("Cleanup reservation or integration tip changed.");
        }
        // Git refuses removal while locked. Unlock only our guard while still holding the state
        // write lock, so claim/handoff cannot acquire it before removal. Git still checks dirt.
        const removalGuard = join(reserved.common, EPIC_CREATION_GUARD);
        await writeFile(removalGuard, reason, { flag: "wx", mode: 0o600 });
        try {
          await unlockEpicReservation(opts.root, path, reserved.common, reason);
          await removeEpicCheckout(opts.root, path);
          try {
            await deleteIntegratedEpicBranches(opts.root, reserved.branch, reserved.sha, branches);
          } catch {
            return {
              deleted: [],
              warning: "Epic checkout removed; task branch cleanup failed. Inspect local refs.",
            };
          }
          return { deleted: branches.map(({ branch }) => branch) };
        } finally {
          await unlinkWithRetry(removalGuard);
        }
      },
      { lock: true },
    );
    if (!result) cleanupError("Could not recheck cleanup after verification.");
    return result;
  } finally {
    if (!switchUncertain) {
      await store
        .inspect(() => unlockEpicReservation(opts.root, path, reserved.common, reason), {
          lock: true,
        })
        .catch(() => undefined);
    }
  }
}

/** Approval is already durable. Do not mask it with a subsequent cleanup failure. */
export async function cleanupAfterEpicApproval(
  root: string,
  config: CleanupConfig,
  approval: { path: string; epicId: string },
) {
  if (config.cleanup?.after !== "integrate") return;
  try {
    const fresh = await readConfig(root);
    if (
      fresh.project_id !== config.project_id ||
      fresh.repo_name !== config.repo_name ||
      !samePath(stateFilePath(root, fresh), stateFilePath(root, config))
    ) {
      return "Approval recorded. Epic cleanup skipped because project configuration changed.";
    }
    if (fresh.cleanup?.after !== "integrate") return;
    return (
      await cleanupEpicCheckout({ root, config: fresh }, approval.path, true, approval.epicId)
    )?.warning;
  } catch {
    return "Approval recorded. Epic cleanup skipped or failed; inspect the checkout and integration before retrying prune.";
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
  const epic = await readEpicMarker(admin, path);
  if (epic) {
    const managed =
      epic.project_id === context.config.project_id &&
      epic.repo === context.config.repo_name &&
      epic.integration_branch === epicIntegrationBranch(epic.epic_id);
    const dirty = await isDirty(path, admin, context.signal);
    const proof =
      managed && context.records && !current && !tree.locked && !tree.branch && dirty === false
        ? await eligibleEpicSha(
            context.root,
            epic.epic_id,
            context.records.map(({ task }) => task),
            context.signal,
          )
            .then(async (candidate) =>
              candidate &&
              (await epicAncestor(
                context.root,
                await epicHead(path, context.signal),
                candidate.sha,
                context.signal,
              ))
                ? candidate
                : undefined,
            )
            .catch(() => undefined)
        : undefined;
    return {
      ...entry,
      managed,
      status: managed ? (proof ? "stale" : "reserved") : "unmanaged",
      dirty,
      merged: Boolean(proof),
      eligible: Boolean(proof),
      reason: proof ? null : "epic checkout not eligible for cleanup",
    };
  }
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
export async function readWorktreeInventory(options: InventoryOptions): Promise<WorktreeEntry[]> {
  const [trees, common, current, records] = await Promise.all([
    options.registrations
      ? Promise.resolve(options.registrations)
      : readGitWorktreeRegistrations(options.root, options.signal),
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
  options: InventoryOptions,
  applyOrOptions: boolean | PruneOptions = false,
) {
  const flags: PruneOptions =
    typeof applyOrOptions === "boolean" ? { apply: applyOrOptions } : applyOrOptions;
  const apply = Boolean(flags.apply);
  const opts: InventoryOptions = { ...options, ...(flags.merged ? { merged: true } : {}) };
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
      if (entry.branch === null) {
        // Legacy markers always record a checked-out branch; this eligible entry is epic.
        try {
          const result = await cleanupEpicCheckout(opts, entry.path, Boolean(flags.deleteBranch));
          if (!result) cleanupError("Epic is no longer eligible for cleanup.");
          removed.push(entry.path);
          branches_deleted.push(...result.deleted);
          if (result.warning)
            branches_kept.push({ path: entry.path, branch: null, reason: result.warning });
        } catch (error) {
          skipped.push(entry.path);
          skip_reasons.push({
            path: entry.path,
            branch: null,
            reason: error instanceof LocalServiceError ? error.message : "Epic cleanup failed.",
          });
        }
        continue;
      }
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
export async function countPrunableWorktrees(options: InventoryOptions) {
  // Cheap pre-check (one Git call): with no linked worktrees there is nothing to scan, so the
  // heavier per-tree Git + SQLite inventory never starts.
  options.signal?.throwIfAborted();
  const trees =
    options.registrations ?? (await readGitWorktreeRegistrations(options.root, options.signal));
  if (trees.length <= 1) return 0;
  options.signal?.throwIfAborted();
  const entries = await readWorktreeInventory({ ...options, merged: true, registrations: trees });
  return entries.filter((entry) => entry.eligible).length;
}
