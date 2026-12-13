import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { pathEntries, requireBin } from "../core/bin-resolve.js";
import { LocalServiceError } from "../core/errors.js";
import { isWithin, posixRelative, samePath } from "../core/paths.js";
import { isSafeRepoRelPath, matchesScopePattern } from "../review/scope-drift.js";
import { isExcluded, runGit, splitNul } from "./fingerprint.js";
import type { StepLog } from "./log-store.js";

// --- exit_code: run a command ---------------------------------------------------------------

export interface CommandSpec {
  argv: string[];
  /** Directory relative to the project root, `/`-separated. Default: the root. */
  cwd?: string;
  timeout_s: number;
}

export interface CommandOutcome {
  exit_code: number | null;
  timed_out: boolean;
}

interface Invocation {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Command line for a Windows `.cmd` shim (pnpm, npm, yarn), which only cmd.exe can run. Every
 * argument is quoted, which makes `& | < > ^ ( )` literal; characters that keep a meaning inside
 * quotes are refused, so no argument can inject a command.
 */
export function cmdShimInvocation(
  shim: string,
  args: readonly string[],
  systemRoot: string,
): Invocation {
  const quoted = [shim, ...args].map((arg) => {
    if (/["%!\r\n\0]/.test(arg)) {
      throw new LocalServiceError(
        "invalid_input",
        `Argument cannot be passed safely to a Windows .cmd program: ${JSON.stringify(arg)}`,
      );
    }
    return `"${arg.replace(/\\+$/, "$&$&")}"`;
  });
  return {
    file: win32.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", `"${quoted.join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

function windowsRoot(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "SYSTEMROOT");
  return (key && env[key]) || "C:\\Windows";
}

/** Find the program outside the checkout, so a task branch cannot supply its own binary. */
function resolveInvocation(
  [program = "", ...args]: readonly string[],
  root: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Invocation {
  const windows = process.platform === "win32";
  if (isAbsolute(program)) {
    if (isWithin(program, root) || isWithin(dirname(program), root)) {
      throw new LocalServiceError("invalid_input", "The program is inside the checkout.");
    }
    return windows && /\.(?:cmd|bat)$/i.test(program)
      ? cmdShimInvocation(program, args, windowsRoot(env))
      : { file: program, args };
  }
  if (/[\\/]/.test(program)) {
    throw new LocalServiceError(
      "invalid_input",
      "The program must be a name on PATH; run repository scripts through their interpreter.",
    );
  }
  const dirs = pathEntries(env, process.platform);
  const exclude = dirs.filter((dir) => isWithin(dir, root));
  try {
    return { file: requireBin(program, { cwd, env, exclude }), args };
  } catch (error) {
    const shim = windows
      ? dirs
          .filter((dir) => !exclude.includes(dir) && !samePath(dir, process.cwd()))
          .map((dir) => join(dir, `${program}.cmd`))
          .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile())
      : undefined;
    if (shim) return cmdShimInvocation(shim, args, windowsRoot(env));
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new LocalServiceError(
      "not_found",
      `Program ${JSON.stringify(program)} was not found on PATH outside the checkout.`,
    );
  }
}

function killTree(child: ChildProcess, env: NodeJS.ProcessEnv): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync(
      win32.join(windowsRoot(env), "System32", "taskkill.exe"),
      ["/pid", String(child.pid), "/t", "/f"],
      { stdio: "ignore", timeout: 10_000, windowsHide: true },
    );
  } else {
    try {
      process.kill(-child.pid, "SIGKILL"); // The child leads its own process group.
    } catch {
      // Already gone.
    }
  }
  child.kill("SIGKILL");
}

/** How long to wait for output still held open by background processes once the step has ended. */
const PIPE_GRACE_MS = 2000;

/** Run one command without a shell, streaming its output to `log`. Problems to start it are notes. */
export async function runCommand(
  spec: CommandSpec,
  options: { root: string; env: NodeJS.ProcessEnv; log: StepLog; signal?: AbortSignal },
): Promise<CommandOutcome> {
  const { root, log, signal } = options;
  // Stops cmd.exe from looking for programs in the checkout first; ignored elsewhere.
  const env = { ...options.env, NoDefaultCurrentDirectoryInExePath: "1" };
  signal?.throwIfAborted();
  let child: ChildProcess;
  try {
    const cwd = realpathSync(join(root, spec.cwd ?? ""));
    if (!isWithin(cwd, root)) {
      throw new LocalServiceError(
        "invalid_input",
        "The working directory is outside the checkout.",
      );
    }
    const { file, args, ...rest } = resolveInvocation(spec.argv, root, cwd, env);
    child = spawn(file, args, {
      ...rest,
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    log.note(`Could not start the command: ${(error as Error).message}`);
    return { exit_code: null, timed_out: false };
  }
  return await new Promise((resolvePromise) => {
    let timedOut = false;
    let exitCode: number | null = null;
    let grace: NodeJS.Timeout | undefined;
    const closePipes = () => {
      grace ??= setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, PIPE_GRACE_MS);
    };
    const kill = () => {
      killTree(child, env);
      closePipes();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, spec.timeout_s * 1000);
    // The child has its own process group, so it would otherwise outlive an exiting runner.
    process.once("exit", kill);
    signal?.addEventListener("abort", kill, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => log.write("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => log.write("stderr", chunk));
    child.on("error", (error) => log.note(`Could not run the command: ${error.message}`));
    child.on("exit", (code) => {
      exitCode = code;
      closePipes();
    });
    child.on("close", () => {
      clearTimeout(timer);
      clearTimeout(grace);
      process.off("exit", kill);
      signal?.removeEventListener("abort", kill);
      resolvePromise({ exit_code: timedOut ? null : exitCode, timed_out: timedOut });
    });
  });
}

// --- git_scope: changed files stay inside scope_files ---------------------------------------

export interface GitScopeSpec {
  /** Commit the task started from; null when unknown. */
  base: string | null;
  scope_files: string[];
  /** Scopes of other tasks that share this checkout. */
  ignored_scopes: string[];
}

export interface ChangedFile {
  /** Relative to the project root; starts with `../` when outside it. */
  path: string;
  deleted: boolean;
}

/**
 * Last commit on the current branch that is not newer than `claimedAt`. Returns the empty tree
 * when the history starts later, and null when the history is cut off (shallow clone).
 */
export async function baseBeforeClaim(root: string, claimedAt: string): Promise<string | null> {
  const seconds = Math.floor(Date.parse(claimedAt) / 1000);
  if (!Number.isFinite(seconds)) return null;
  const hasCommits = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
    () => true,
    () => false,
  );
  if (hasCommits) {
    const base = await runGit(root, [
      ...["rev-list", "--first-parent", "-1", `--min-age=${seconds}`, "HEAD", "--"],
    ]);
    if (base.trim()) return base.trim();
    if ((await runGit(root, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
      return null;
    }
  }
  return (await runGit(root, ["hash-object", "-t", "tree", "--stdin"])).trim();
}

const DIFF_ARGS = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative"];

/** Committed, staged, unstaged and untracked changes since `base`. */
export async function collectChanges(
  root: string,
  base: string,
  exclude: readonly string[],
): Promise<ChangedFile[]> {
  const top = (await runGit(root, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
  const prefix = posixRelative(realpathSync.native(top), realpathSync.native(root));
  const nameStatus = [...DIFF_ARGS, "--name-status", "-z"];
  const deleted = new Map<string, boolean>();
  const add = (raw: string) => {
    const fields = raw.split("\0");
    for (let i = 0; i + 1 < fields.length; i += 2) {
      deleted.set(fields[i + 1] as string, fields[i] === "D");
    }
  };
  // Commits first: the working tree is the newer state of the same file.
  add(await runGit(top, [...nameStatus, base, "HEAD", "--"]).catch(() => ""));
  add(await runGit(top, [...nameStatus, base, "--"]));
  for (const path of splitNul(
    await runGit(top, ["ls-files", "--others", "--exclude-standard", "-z"]),
  )) {
    deleted.set(path.replace(/\/$/, ""), false);
  }
  return [...deleted]
    .filter(([path]) => !isExcluded(path, exclude))
    .map(([path, gone]) => ({
      path: prefix ? posixRelative(`/${prefix}`, `/${path}`) : path,
      deleted: gone,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

export interface ScopeOutcome {
  ok: boolean;
  out_of_scope: string[];
  /** Out of scope for this task but inside the scope of a task sharing the checkout. */
  ignored: string[];
}

export function checkGitScope(spec: GitScopeSpec, changes: readonly ChangedFile[]): ScopeOutcome {
  const matches = (scopes: readonly string[], path: string) =>
    scopes.some((scope) => matchesScopePattern(path, scope));
  const outside = changes
    .map(({ path }) => path)
    .filter((path) => !matches(spec.scope_files, path));
  const ignored = outside.filter((path) => matches(spec.ignored_scopes, path));
  const out_of_scope = outside.filter((path) => !ignored.includes(path));
  return { ok: out_of_scope.length === 0, out_of_scope, ignored };
}

// --- file_exists ----------------------------------------------------------------------------

/** True when `path` is an existing file inside `root` (symlinks leading outside do not count). */
export function checkFileExists(root: string, path: string): boolean {
  const safe = isSafeRepoRelPath(realpathSync(root), path);
  if (!safe) return false;
  try {
    const real = realpathSync(join(root, safe));
    return isWithin(real, root) && statSync(real).isFile();
  } catch {
    return false;
  }
}

// --- honesty signal: changed tests ----------------------------------------------------------

export interface TaskRunWarning {
  kind: string;
  message: string;
  files?: string[];
}

const TEST_FILE =
  /(?:^|\/)(?:(?:__tests__|__snapshots__)\/.*|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.(?:py|go))$/;
const TEST_CASE = /^\s*(?:(?:it|test|describe)(?:\.\w+)*\s*\(|def test_|func Test)/;
const SKIPPED_CASE =
  /^\s*(?:(?:it|test|describe)(?:\.\w+)*\.(?:skip|only|todo)\b|x(?:it|describe)\s*\()/;
const MAX_WARNING_FILES = 20;

function fileWarning(kind: string, message: string, files: string[]): TaskRunWarning[] {
  if (!files.length) return [];
  return [
    { kind, message: `${message} (${files.length})`, files: files.slice(0, MAX_WARNING_FILES) },
  ];
}

/** Non-blocking notes about edited, deleted or weakened tests, for the human reviewer. */
export async function testChangeWarnings(
  root: string,
  base: string,
  changes: readonly ChangedFile[],
): Promise<TaskRunWarning[]> {
  const tests = changes.filter(({ path }) => TEST_FILE.test(path));
  const fewer: string[] = [];
  const skipped: string[] = [];
  for (const { path } of tests.filter((file) => !file.deleted).slice(0, 100)) {
    const diff = await runGit(root, [
      ...[...DIFF_ARGS, "--unified=0", base, "--", `:(literal)${path}`],
    ]).catch(() => "");
    let cases = 0;
    let disabled = 0;
    for (const line of diff.split("\n")) {
      const delta = line.startsWith("+") ? 1 : line.startsWith("-") ? -1 : 0;
      if (delta === 0) continue;
      if (TEST_CASE.test(line.slice(1))) cases += delta;
      if (SKIPPED_CASE.test(line.slice(1))) disabled += delta;
    }
    if (cases < 0) fewer.push(path);
    if (disabled > 0) skipped.push(path);
  }
  const names = (deleted: boolean) =>
    tests.filter((file) => file.deleted === deleted).map(({ path }) => path);
  return [
    ...fileWarning("test_files_deleted", "Test files were deleted", names(true)),
    ...fileWarning("test_cases_removed", "Test files have fewer test cases", fewer),
    ...fileWarning("test_cases_disabled", "Test files gained skip/only/todo cases", skipped),
    ...fileWarning("test_files_changed", "Test files were added or changed", names(false)),
  ];
}
