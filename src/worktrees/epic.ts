import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  type CatenextConfig,
  ClaimTaskInput,
  EpicWorktreeMarkerSchema,
  epicIntegrationBranch,
  ISOLATION_MIN_GIT_VERSION,
  type IsolationErrorCode,
} from "@catenext/shared";
import { z } from "zod";
import { requireBin } from "../core/bin-resolve.js";
import { isMissingFile } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { linkedAdmin } from "./create.js";
import {
  cleanGitEnv,
  customMergeDrivers,
  gitDir,
  readGitWorktreeRegistrations,
  SAFE_GIT_ARGS,
  samePath,
} from "./git-parsers.js";
import { assertNoSymlinkedDependencyDirs } from "./setup.js";
import { WorktreeError } from "./types.js";

/**
 * Epic isolation primitives (adr-isolation-per-epic). Library only: callers (claim/handoff/approve)
 * own leases and transactions. Never stash / reset --hard / clean -fd / -B / -C / --force.
 */

const exec = promisify(execFile);
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const EPIC_CREATION_GUARD = "catenext-epic-create.lock";
const MARKER = "catenext-worktree.json";
const MAX_REPORTED_PATHS = 50;

export const EpicMarkerFileSchema = EpicWorktreeMarkerSchema.extend({
  worktree_path: z.string().min(1),
  project_id: z.uuid(),
  repo: z.string().min(1),
}).strict();
export type EpicMarkerFile = z.output<typeof EpicMarkerFileSchema>;

export function isolationError(code: IsolationErrorCode, message: string, details?: unknown) {
  return new LocalServiceError(code, message, details);
}

interface GitResult {
  code: number;
  stdout: string;
}

/** Absolute PATH git, GIT_* scrubbed, hooks disabled, no shell. Non-zero exit only allowed if listed. */
async function gitRun(
  cwd: string,
  args: string[],
  options: { allow?: number[]; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<GitResult> {
  const env = cleanGitEnv();
  try {
    const { stdout } = await exec(
      requireBin("git", { cwd, env, exclude: [cwd] }),
      [...SAFE_GIT_ARGS, "--no-replace-objects", "-c", `core.hooksPath=${devNull}`, ...args],
      {
        cwd,
        env,
        signal: options.signal,
        killSignal: "SIGKILL",
        shell: false,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: unknown };
    if (typeof failed.code === "number" && options.allow?.includes(failed.code)) {
      return { code: failed.code, stdout: typeof failed.stdout === "string" ? failed.stdout : "" };
    }
    throw new LocalServiceError("run_git", `Local Git command failed (${args[0]}).`);
  }
}

async function gitOut(cwd: string, ...args: string[]): Promise<string> {
  return (await gitRun(cwd, args)).stdout.replace(/\r?\n$/, "");
}

async function refExists(cwd: string, branch: string): Promise<boolean> {
  const result = await gitRun(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    allow: [1],
  });
  return result.code === 0;
}

export async function commitOf(cwd: string, branch: string, signal?: AbortSignal): Promise<string> {
  const sha = (
    await gitRun(cwd, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], { signal })
  ).stdout.trim();
  if (!SHA.test(sha)) throw new LocalServiceError("run_git", "Invalid Git commit ID.");
  return sha;
}

/** Same rules as worktrees/create.ts checkBranch: shared claim branch schema + check-ref-format. */
export async function assertBranchName(cwd: string, name: string, label = "branch") {
  const schema = ClaimTaskInput.shape.worktree.unwrap().shape.branch;
  if (schema.safeParse(name).success) {
    const ok = await gitRun(cwd, ["check-ref-format", `refs/heads/${name}`], { allow: [1] });
    if (ok.code === 0) return;
  }
  throw new LocalServiceError("invalid_input", `${label} is not a valid branch name.`);
}

// --- git version -------------------------------------------------------------

export function parseGitVersion(raw: string): [number, number, number] | null {
  const match = raw.match(/git version (\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export function gitVersionAtLeast(raw: string, min: string = ISOLATION_MIN_GIT_VERSION): boolean {
  const have = parseGitVersion(raw);
  const want = parseGitVersion(`git version ${min}`);
  if (!have || !want) return false;
  for (let i = 0; i < 3; i++) {
    if ((have[i] ?? 0) !== (want[i] ?? 0)) return (have[i] ?? 0) > (want[i] ?? 0);
  }
  return true;
}

/** `merge-tree --write-tree` needs git >= 2.38 (else `git_too_old`). */
export async function assertGitVersion(cwd: string): Promise<string> {
  const raw = await gitOut(cwd, "--version");
  if (!gitVersionAtLeast(raw)) {
    throw isolationError(
      "git_too_old",
      `Epic isolation needs git >= ${ISOLATION_MIN_GIT_VERSION}; found "${raw.trim()}".`,
    );
  }
  return raw.trim();
}

// --- epic worktree -----------------------------------------------------------

export interface EnsureEpicWorktreeOptions {
  epicId: string;
  config: Pick<CatenextConfig, "project_id" | "repo_name">;
  /** Local default branch the integration branch starts from. */
  baseBranch: string;
  /** Absolute target checkout path (parent must exist). */
  path: string;
  /** Service claim creates the checkout detached and atomically marked locked. */
  claimLockReason?: string;
  /** Committed service approval evidence, never caller input. */
  retainedIntegrationSha?: string;
}

export interface EnsureEpicWorktreeResult {
  path: string;
  integrationBranch: string;
  created: boolean;
  marker: EpicMarkerFile;
  /** Branch currently checked out in the epic worktree (integration or a task branch). */
  branch: string | null;
}

export async function readEpicMarker(admin: string, path: string): Promise<EpicMarkerFile | null> {
  try {
    const file = join(admin, MARKER);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return null;
    const parsed = EpicMarkerFileSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success &&
      isAbsolute(parsed.data.worktree_path) &&
      samePath(parsed.data.worktree_path, path)
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}

async function pathMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissingFile(error)) return true;
    throw error;
  }
}

/**
 * Create (or reuse) the epic worktree: `git worktree add -b <integ> -- <path> <default_sha>`.
 * Reuse only when a registered linked checkout at `path` carries a matching epic marker.
 */
export async function ensureEpicWorktree(
  root: string,
  options: EnsureEpicWorktreeOptions,
): Promise<EnsureEpicWorktreeResult> {
  const integrationBranch = epicIntegrationBranch(options.epicId);
  await assertBranchName(root, integrationBranch, "integration branch");
  await assertBranchName(root, options.baseBranch, "base branch");
  if (!isAbsolute(options.path) || Array.from(options.path).some((c) => c < " " || c === "\x7f")) {
    throw new LocalServiceError("invalid_input", "Epic worktree path must be absolute.");
  }
  let parent: string;
  try {
    parent = await realpath(dirname(options.path));
  } catch {
    throw new WorktreeError("Parent folder of the epic worktree path must exist.");
  }
  const path = join(parent, basename(options.path));
  const common = await gitDir(root, "--git-common-dir");
  const registrations = await readGitWorktreeRegistrations(root);
  const [, ...linked] = registrations;

  const existing = linked.find((tree) => samePath(tree.path, path));
  if (existing) {
    if (existing.prunable) throw new WorktreeError("Epic worktree is registered but missing.");
    const marker = await readEpicMarker(await linkedAdmin(path, common), path);
    if (
      !marker ||
      marker.epic_id !== options.epicId ||
      marker.project_id !== options.config.project_id ||
      marker.repo !== options.config.repo_name ||
      marker.integration_branch !== integrationBranch
    ) {
      throw new WorktreeError("Path is a checkout not managed for this epic.");
    }
    if (marker.base_branch !== options.baseBranch) {
      throw new WorktreeError(
        `Epic worktree base branch mismatch: expected "${marker.base_branch}", got "${options.baseBranch}". Use base branch "${marker.base_branch}" or clean up the epic worktree before switching base.`,
      );
    }
    return { path, integrationBranch, created: false, marker, branch: existing.branch };
  }
  if (registrations.some((tree) => tree.branch === integrationBranch)) {
    throw new WorktreeError("Integration branch is checked out in another worktree.");
  }
  const retained = await refExists(root, integrationBranch);
  const retainedSha = retained ? await commitOf(root, integrationBranch) : undefined;
  if (
    retainedSha &&
    (!options.claimLockReason ||
      !options.retainedIntegrationSha ||
      !(await epicAncestor(root, options.retainedIntegrationSha, retainedSha)))
  ) {
    throw new WorktreeError(
      "Integration branch already exists without its epic worktree or approval evidence.",
    );
  }
  if (!(await pathMissing(path))) throw new WorktreeError("Epic worktree path must not exist.");
  if (!(await refExists(root, options.baseBranch))) {
    throw new WorktreeError(
      `Base branch "${options.baseBranch}" does not exist locally. Fetch or create it (e.g. \`git fetch origin ${options.baseBranch}:${options.baseBranch}\`) or pass a valid local --base branch.`,
    );
  }

  const baseSha = await commitOf(root, options.baseBranch);
  const marker = EpicMarkerFileSchema.parse({
    kind: "epic",
    project_id: options.config.project_id,
    repo: options.config.repo_name,
    epic_id: options.epicId,
    integration_branch: integrationBranch,
    base_branch: options.baseBranch,
    base_sha: baseSha,
    worktree_path: path,
  });
  if (options.claimLockReason) {
    // Create only; never reset an existing integration ref or check it out. Register the
    // checkout lock before populating files so Git prune cannot race initial creation.
    if (!retained) await gitRun(root, ["branch", integrationBranch, baseSha]);
    await gitRun(
      root,
      [
        "worktree",
        "add",
        "--detach",
        "--lock",
        "--reason",
        options.claimLockReason,
        "--",
        path,
        retainedSha ?? baseSha,
      ],
      {
        timeoutMs: 120_000,
      },
    );
  } else {
    // -b (never -B): an existing branch is never moved or reused.
    await gitRun(root, ["worktree", "add", "-b", integrationBranch, "--", path, baseSha], {
      timeoutMs: 120_000,
    });
  }
  const admin = await linkedAdmin(path, common);
  await writeFile(join(admin, MARKER), JSON.stringify(marker), { flag: "wx", mode: 0o600 });
  return {
    path,
    integrationBranch,
    created: true,
    marker,
    branch: options.claimLockReason ? null : integrationBranch,
  };
}

/** Both claim and handoff must acquire this Git guard under the local state write lock. */
export function epicReservationReason(operation: "claim" | "handoff" | "cleanup"): string {
  return `catenext: epic ${operation} in progress (${randomUUID()})`;
}

export async function lockEpicReservation(root: string, path: string, reason: string) {
  await gitRun(root, ["worktree", "lock", "--reason", reason, "--", path]).catch(() => {
    throw isolationError("epic_busy", "Could not reserve the epic checkout.");
  });
}

export async function ownsEpicReservation(
  path: string,
  common: string,
  reason: string,
): Promise<boolean> {
  try {
    const file = join(await linkedAdmin(path, common), "locked");
    const stat = await lstat(file);
    return (
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.size < 256 &&
      (await readFile(file, "utf8")).trimEnd() === reason
    );
  } catch {
    return false;
  }
}

/** No best-effort cleanup of stale/unrelated locks. Never mask a committed response. */
export async function unlockEpicReservation(
  root: string,
  path: string,
  common: string,
  reason: string,
) {
  if (await ownsEpicReservation(path, common, reason)) {
    await gitRun(root, ["worktree", "unlock", "--", path]).catch(() => undefined);
  }
}

// --- clean gate --------------------------------------------------------------

const GIT_OP_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "BISECT_START",
  "sequencer",
  "rebase-merge",
  "rebase-apply",
] as const;

/**
 * Clean gate: no in-progress merge/rebase/cherry-pick/revert/bisect (`git_op_in_progress`),
 * HEAD on `expectedBranch`, and `status --porcelain=v1 --untracked-files=all` empty
 * (`checkout_dirty`, details.paths).
 */
export async function assertCleanCheckout(
  path: string,
  expectedBranch: string | null,
  options?: { ignorePath?: (p: string) => boolean },
): Promise<void> {
  const admin = await gitDir(path, "--absolute-git-dir");
  const ops: string[] = [];
  for (const name of GIT_OP_MARKERS) {
    if (!(await pathMissing(join(admin, name)))) ops.push(name);
  }
  if (ops.length) {
    throw isolationError("git_op_in_progress", "A Git operation is in progress in the checkout.", {
      ops,
    });
  }
  const head = await gitRun(path, ["symbolic-ref", "--quiet", "HEAD"], { allow: [1] });
  const branch = head.code === 0 ? head.stdout.trim().replace(/^refs\/heads\//, "") : null;
  if (branch !== expectedBranch) {
    throw isolationError("checkout_dirty", "Checkout HEAD is not on the expected branch.", {
      expected: expectedBranch,
      actual: branch,
    });
  }
  const status = await gitOut(
    path,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  );
  if (status.length) {
    const rawPaths = status
      .split("\0")
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3));
    const paths = (
      options?.ignorePath ? rawPaths.filter((p) => !options.ignorePath?.(p)) : rawPaths
    ).slice(0, MAX_REPORTED_PATHS);
    if (paths.length) {
      throw isolationError("checkout_dirty", "Checkout has uncommitted or untracked changes.", {
        paths,
      });
    }
  }
}

// --- branch switches ---------------------------------------------------------

/** Clean gate on `fromBranch` (default integration), then `git switch -c <task> <verified integration SHA>`. */
export async function switchToNewTaskBranch(
  path: string,
  options: {
    taskBranch: string;
    integrationBranch: string;
    fromBranch?: string | null;
    integrationSha?: string;
  },
): Promise<string> {
  await assertBranchName(path, options.taskBranch, "task branch");
  await assertBranchName(path, options.integrationBranch, "integration branch");
  await assertCleanCheckout(
    path,
    options.fromBranch === undefined ? options.integrationBranch : options.fromBranch,
  );
  const integrationSha = await commitOf(path, options.integrationBranch);
  if (options.integrationSha !== undefined && options.integrationSha !== integrationSha) {
    throw isolationError(
      "integration_moved",
      `Integration changed before checkout; inspect \`git log ${options.integrationBranch}\`, restore \`refs/heads/${options.integrationBranch}\` to ${options.integrationSha} if unintended, and retry.`,
    );
  }
  if (await refExists(path, options.taskBranch)) {
    throw new WorktreeError("Task branch already exists; switch to it instead.");
  }
  await gitRun(path, ["switch", "--no-guess", "-c", options.taskBranch, integrationSha]);
  return commitOf(path, options.taskBranch);
}

/** Clean gate on `fromBranch`, then `git switch <branch>` (existing local branch only). */
export async function switchToBranch(
  path: string,
  options: { branch: string; fromBranch: string | null },
): Promise<string> {
  await assertBranchName(path, options.branch);
  await assertCleanCheckout(path, options.fromBranch);
  if (options.branch !== options.fromBranch) {
    if (!(await refExists(path, options.branch))) {
      throw new WorktreeError("Target branch does not exist locally.");
    }
    await gitRun(path, ["switch", "--no-guess", options.branch]);
  }
  return commitOf(path, options.branch);
}

/** Verify exact handoff state and detach at a captured integration commit, never its branch. */
export async function parkEpicCheckout(
  path: string,
  options: {
    taskBranch: string;
    handoffSha: string;
    integrationBranch: string;
    beforeSwitch: () => Promise<void>;
  },
): Promise<void> {
  const { taskBranch, integrationBranch, handoffSha } = options;
  await assertBranchName(path, taskBranch, "task branch");
  await assertBranchName(path, integrationBranch, "integration branch");
  await assertNoSymlinkedDependencyDirs(path);
  await assertCleanCheckout(path, taskBranch);
  const head = await gitOut(path, "rev-parse", "--verify", "HEAD^{commit}");
  const tip = await commitOf(path, taskBranch);
  if (!SHA.test(handoffSha) || head !== handoffSha || tip !== handoffSha) {
    const shortHandoff = SHA.test(handoffSha)
      ? handoffSha.slice(0, 8)
      : String(handoffSha || "<empty>");
    throw new LocalServiceError(
      "handoff_head_mismatch",
      `Handoff SHA (${shortHandoff}) does not match checkout HEAD (${head.slice(0, 8)}) and claimed branch ${taskBranch} tip (${tip.slice(0, 8)}). Commit your changes on ${taskBranch} and re-run handoff with ${head}.`,
      { handoff_sha: handoffSha, head, branch_tip: tip, branch: taskBranch },
    );
  }
  const integrationSha = await commitOf(path, integrationBranch);
  await options.beforeSwitch();
  if ((await commitOf(path, integrationBranch)) !== integrationSha) {
    throw isolationError(
      "integration_moved",
      "Integration changed before parking the epic checkout.",
    );
  }
  await gitRun(path, ["switch", "--detach", "--no-guess", "--no-overwrite-ignore", integrationSha]);
  await assertCleanCheckout(path, null);
  if (
    (await gitOut(path, "rev-parse", "--verify", "HEAD^{commit}")) !== integrationSha ||
    (await commitOf(path, integrationBranch)) !== integrationSha
  ) {
    throw isolationError(
      "integration_moved",
      "Integration changed while parking the epic checkout.",
    );
  }
  if ((await commitOf(path, taskBranch)) !== handoffSha) {
    throw new LocalServiceError(
      "handoff_head_mismatch",
      "Reserved task branch moved during handoff.",
    );
  }
}

// --- integration via plumbing ------------------------------------------------

export interface IntegrateTaskShaOptions {
  integrationBranch: string;
  taskBranch: string;
  /** Exact handoff SHA; must equal the task branch tip. */
  sha: string;
  message: string;
  /**
   * Last approved integrated SHA for the epic (or marker base_sha before the first integration).
   * When set, integration must still be there; anything else fails closed with
   * `integration_moved`, except Catenext's own merge of exactly this SHA (DB commit lost).
   */
  expectedIntegrationSha?: string;
  /** Test seam: runs after commit-tree, before the CAS update-ref. */
  beforeUpdateRef?: () => Promise<void>;
}

export type IntegrateTaskShaResult =
  | { status: "already_integrated"; integration_sha: string }
  | { status: "merged"; integration_sha: string; previous_sha: string; tree: string };

/** Parse `merge-tree --write-tree --name-only --no-messages -z` output. */
export function parseMergeTreeNameOnly(raw: string): { tree: string; paths: string[] } {
  const [tree = "", ...rest] = raw.split("\0");
  const paths: string[] = [];
  for (const entry of rest) {
    if (!entry) break;
    if (!paths.includes(entry)) paths.push(entry);
  }
  return { tree: tree.trim(), paths };
}

export async function epicAncestor(root: string, sha: string, tip: string, signal?: AbortSignal) {
  if (!SHA.test(sha) || !SHA.test(tip)) return false;
  return (
    (await gitRun(root, ["merge-base", "--is-ancestor", sha, tip], { allow: [1], signal })).code ===
    0
  );
}

/**
 * Integrated SHA of the latest committed approval for this integration branch (approve events
 * survive revisions and history compaction). `undefined` before the first integration.
 */
export function lastApprovedIntegrationSha(
  db: DatabaseSync,
  projectId: string,
  integrationBranch: string,
): string | undefined {
  const row = db
    .prepare(`
      SELECT json_extract(detail_json, '$.integrated_commit.sha') AS sha
      FROM task_events
      WHERE project_id = ? AND event = 'approve' AND json_valid(detail_json)
        AND json_extract(detail_json, '$.integrated_commit.branch') = ?
      ORDER BY id DESC LIMIT 1
    `)
    .get(projectId, integrationBranch) as { sha?: unknown } | undefined;
  return typeof row?.sha === "string" && SHA.test(row.sha) ? row.sha : undefined;
}

export type IntegrationTipStatus = "expected" | "recovered" | "moved";

/**
 * Classify integration tip `tip` against the expected (last approved) SHA. `recovered`: tip is
 * the two-parent merge `expected + sha` that approval writes before its DB commit, or `sha`
 * itself fast-forwarded from `expected`. Any other move (including manual fast-forwards) is `moved`.
 */
export async function integrationTipStatus(
  root: string,
  tip: string,
  expected: string,
  sha: string | undefined,
  signal?: AbortSignal,
): Promise<IntegrationTipStatus> {
  if (!SHA.test(tip) || !SHA.test(expected)) return "moved";
  if (tip === expected) return "expected";
  if (!sha || !SHA.test(sha)) return "moved";
  // Fast-forward to exactly the reviewed handoff SHA adds no foreign commits.
  if (tip === sha) return (await epicAncestor(root, expected, tip, signal)) ? "recovered" : "moved";
  const parents = (
    await gitRun(root, ["rev-list", "--parents", "-n1", tip, "--"], { signal })
  ).stdout
    .trim()
    .split(" ");
  return parents.length === 3 && parents[0] === tip && parents[1] === expected && parents[2] === sha
    ? "recovered"
    : "moved";
}

/** One Git ref transaction rechecks both tips. Synchronous for SQLite's final write hook. */
function applyEpicRefs(root: string, commands: string[]) {
  const env = cleanGitEnv();
  try {
    execFileSync(
      requireBin("git", { cwd: root, env, exclude: [root] }),
      [
        ...SAFE_GIT_ARGS,
        "--no-replace-objects",
        "-c",
        `core.hooksPath=${devNull}`,
        "update-ref",
        "--no-deref",
        "-m",
        "catenext: epic isolation",
        "--stdin",
      ],
      {
        cwd: root,
        env,
        input: `${commands.join("\n")}\n`,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
    );
  } catch {
    throw isolationError("integration_moved", "Epic refs changed or Git could not lock them.");
  }
}

/**
 * Merge the exact handoff SHA into the integration branch without touching any checkout:
 * rev-parse I0; tip(task)==H; ancestor skip; merge-tree (conflict → `integration_conflict`);
 * commit-tree -p I0 -p H; update-ref CAS (mismatch → `integration_moved`).
 */
export async function prepareEpicIntegration(
  root: string,
  options: IntegrateTaskShaOptions,
): Promise<{ result: IntegrateTaskShaResult; apply: () => void }> {
  await assertBranchName(root, options.integrationBranch, "integration branch");
  await assertBranchName(root, options.taskBranch, "task branch");
  if (!SHA.test(options.sha)) throw new LocalServiceError("invalid_input", "Expected a full SHA.");
  const i0 = await commitOf(root, options.integrationBranch);
  const tip = await commitOf(root, options.taskBranch);
  if (tip !== options.sha) {
    throw new LocalServiceError(
      "invalid_input",
      `Task branch ${options.taskBranch} tip does not match handoff SHA (tip ${tip.slice(0, 8)}, handoff ${options.sha.slice(0, 8)}). Do not commit or reset ${options.taskBranch} after handoff; revise the task and re-handoff with the current tip.`,
      {
        expected: options.sha,
        actual: tip,
        branch: options.taskBranch,
      },
    );
  }
  if (
    options.expectedIntegrationSha !== undefined &&
    (await integrationTipStatus(root, i0, options.expectedIntegrationSha, options.sha)) === "moved"
  ) {
    const manualFf = i0 === options.sha;
    throw isolationError(
      "integration_moved",
      manualFf
        ? `Integration branch ${options.integrationBranch} was manually fast-forwarded to ${i0.slice(0, 8)} instead of using Catenext merge integration from ${options.expectedIntegrationSha}; restore \`refs/heads/${options.integrationBranch}\` to ${options.expectedIntegrationSha} with \`git update-ref refs/heads/${options.integrationBranch} ${options.expectedIntegrationSha}\` and re-run approval.`
        : `Integration branch ${options.integrationBranch} is not at the last approved SHA (${options.expectedIntegrationSha}); inspect \`git log ${options.integrationBranch}\`, restore \`refs/heads/${options.integrationBranch}\` to ${options.expectedIntegrationSha} with \`git update-ref\` if unintended, and re-run approval.`,
      { expected: options.expectedIntegrationSha, actual: i0 },
    );
  }
  const verifyTask = `verify refs/heads/${options.taskBranch} ${tip}`;
  const ref = `refs/heads/${options.integrationBranch}`;
  if (await epicAncestor(root, tip, i0)) {
    return {
      result: { status: "already_integrated", integration_sha: i0 },
      apply: () => applyEpicRefs(root, [verifyTask, `verify ${ref} ${i0}`]),
    };
  }

  const drivers = await customMergeDrivers(async (cwd, args) => {
    const out = await gitRun(cwd, args, { allow: [1] });
    if (out.code === 1) throw Object.assign(new Error("no merge drivers"), { code: 1 });
    return out.stdout;
  }, root);
  if (drivers.length) {
    // Repo config could run arbitrary commands via .gitattributes merge= during merge-tree.
    const sample = drivers[0] ?? "merge.<name>.driver";
    throw isolationError(
      "integration_conflict",
      `Custom Git merge drivers are configured (${drivers.slice(0, 3).join(", ")}); unset \`merge.<name>.driver\` (e.g. \`git config --unset ${sample}\`) or integrate manually.`,
      { merge_drivers: drivers.slice(0, MAX_REPORTED_PATHS) },
    );
  }
  const merged = await gitRun(
    root,
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", i0, options.sha],
    { allow: [1], timeoutMs: 120_000 },
  );
  const { tree, paths } = parseMergeTreeNameOnly(merged.stdout);
  if (merged.code === 1) {
    throw isolationError("integration_conflict", "Task changes conflict with integration.", {
      paths: paths.slice(0, MAX_REPORTED_PATHS),
    });
  }
  if (!SHA.test(tree)) throw new LocalServiceError("run_git", "Invalid merge tree ID.");
  const commit = await gitOut(
    root,
    "commit-tree",
    tree,
    "-p",
    i0,
    "-p",
    options.sha,
    "-m",
    options.message,
  );
  if (!SHA.test(commit)) throw new LocalServiceError("run_git", "Invalid Git commit ID.");
  return {
    result: { status: "merged", integration_sha: commit, previous_sha: i0, tree },
    apply: () => applyEpicRefs(root, [verifyTask, `update ${ref} ${commit} ${i0}`]),
  };
}

export async function integrateTaskSha(
  root: string,
  options: IntegrateTaskShaOptions,
): Promise<IntegrateTaskShaResult> {
  const prepared = await prepareEpicIntegration(root, options);
  if (prepared.result.status === "merged") await options.beforeUpdateRef?.();
  prepared.apply();
  return prepared.result;
}

/** Delete only the exact local tips proven merged into the captured integration tip. */
export async function deleteIntegratedEpicBranches(
  root: string,
  integration: string,
  sha: string,
  branches: { branch: string; sha: string }[],
) {
  if (!branches.length) return;
  await assertBranchName(root, integration);
  if (!SHA.test(sha)) throw new LocalServiceError("invalid_input", "Invalid integration SHA.");
  for (const tip of branches) {
    await assertBranchName(root, tip.branch);
    if (tip.branch === integration || !(await epicAncestor(root, tip.sha, sha))) {
      throw isolationError("integration_moved", "Task branch is not integrated.");
    }
  }
  const registrations = await readGitWorktreeRegistrations(root);
  if (registrations.some((t) => branches.some((tip) => tip.branch === t.branch))) {
    throw isolationError("epic_busy", "An integrated task branch is still checked out.");
  }
  applyEpicRefs(root, [
    `verify refs/heads/${integration} ${sha}`,
    ...branches.map((tip) => `delete refs/heads/${tip.branch} ${tip.sha}`),
  ]);
}

export async function parkForEpicVerification(
  path: string,
  sha: string,
  common: string,
  reason: string,
) {
  if (!SHA.test(sha)) throw new LocalServiceError("invalid_input", "Invalid integration SHA.");
  await assertCleanCheckout(path, null);
  if (
    !(await epicAncestor(path, await epicHead(path), sha)) ||
    !(await ownsEpicReservation(path, common, reason))
  ) {
    throw isolationError(
      "epic_busy",
      "Detached checkout changed or contains unintegrated commits.",
    );
  }
  await gitRun(path, ["switch", "--detach", "--no-guess", "--no-overwrite-ignore", sha]);
  await assertCleanCheckout(path, null);
  if ((await epicHead(path)) !== sha)
    throw isolationError("integration_moved", "Checkout HEAD changed.");
}

export async function epicHead(path: string, signal?: AbortSignal) {
  return (await gitRun(path, ["rev-parse", "--verify", "HEAD^{commit}"], { signal })).stdout.trim();
}

export interface EnsureInplaceEpicBranchResult {
  branch: string;
  head: string;
  switched: boolean;
}

/**
 * Ensure the root checkout is on `catenext/epic/<epic_id>/integration` for inplace mode.
 * - Non-Git directories or unborn HEADs return `null` gracefully.
 * - Already on the target branch: returns immediately without checkout or cleanliness check so
 *   parallel tasks on the same epic can claim even while uncommitted changes exist.
 * - On another branch (or detached HEAD): enforces clean checkout (`git_op_in_progress` /
 *   `checkout_dirty`), then creates or checks out the epic integration branch.
 */
export async function ensureInplaceEpicBranch(
  root: string,
  epicId: string,
): Promise<EnsureInplaceEpicBranchResult | null> {
  const inside = await gitRun(root, ["rev-parse", "--is-inside-work-tree"], { allow: [128] });
  if (inside.code !== 0 || inside.stdout.trim() !== "true") return null;

  const headResult = await gitRun(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    allow: [1, 128],
  });
  const currentHead = headResult.stdout.trim();
  if (headResult.code !== 0 || !SHA.test(currentHead)) return null;

  const branch = epicIntegrationBranch(epicId);
  await assertBranchName(root, branch, "integration branch");

  const sym = await gitRun(root, ["symbolic-ref", "--quiet", "HEAD"], { allow: [1] });
  const currentBranch = sym.code === 0 ? sym.stdout.trim().replace(/^refs\/heads\//, "") : null;
  if (currentBranch === branch) {
    return { branch, head: currentHead, switched: false };
  }

  await assertCleanCheckout(root, currentBranch, {
    ignorePath: (p) => /^\.catenext\/.*\.sqlite(?:-wal|-shm|\.lock)?$/.test(p),
  });
  if (await refExists(root, branch)) {
    await gitRun(root, ["checkout", branch]);
  } else {
    await gitRun(root, ["checkout", "-b", branch]);
  }
  const head = await commitOf(root, branch);
  return { branch, head, switched: true };
}

export async function removeEpicCheckout(root: string, path: string) {
  await gitRun(root, ["worktree", "remove", "--", path]);
}
