import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, open, rm, utimes, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { requireBin } from "../core/bin-resolve.js";
import { cleanGitEnv, SAFE_GIT_ARGS } from "../worktrees/git-parsers.js";

/**
 * Content fingerprint of a checkout: the Git tree id of every tracked, modified and untracked
 * (non-ignored) file. It ignores the commit, so committing the same content keeps it unchanged.
 *
 * Git works on a copy of the index with a throwaway object directory and no link to the real one,
 * so nothing in the repository is written (not even object mtimes).
 */

const GIT_TIMEOUT_MS = 120_000;
const TREE_ID = /^[0-9a-f]{40,64}$/;

/** Catenext's own state changes on every checkpoint, so it never counts as code. */
const LOCAL_STATE_PATHS = ["", "-wal", "-shm", "-journal", ".lock"].map(
  (suffix) => `.catenext/catenext.sqlite${suffix}`,
);

export interface GitRunOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
}

/** Run Git without hooks, fsmonitor, ambient `GIT_*` or a shell; rejects on a non-zero exit. */
export function runGit(
  cwd: string,
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<string> {
  const env = { ...cleanGitEnv(), ...options.env };
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      requireBin("git", { cwd, env }),
      [...SAFE_GIT_ARGS, "--no-replace-objects", "-c", `core.hooksPath=${devNull}`, ...args],
      {
        cwd,
        env,
        encoding: "utf8",
        shell: false,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => (error ? reject(error) : resolvePromise(stdout)),
    );
    // Git may exit before reading its input; the exit code already reports that.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });
}

export const splitNul = (raw: string): string[] => raw.split("\0").filter(Boolean);

/** True when `path` is one of `excluded` or inside it (all relative, `/`-separated). */
export function isExcluded(path: string, excluded: readonly string[]): boolean {
  return excluded.some((entry) => path === entry || path.startsWith(`${entry}/`));
}

/** Paths, relative to the project root, that are never treated as code. */
export function runtimeExclusions(extra: readonly string[] = []): string[] {
  return [...new Set([".catenext/runs", ...LOCAL_STATE_PATHS, ...extra])];
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Copy the index. The copy must not look newer than the original: Git re-hashes entries modified
 * at or after the index mtime, which is how it notices edits made within one timestamp tick.
 */
async function copyIndex(source: string, target: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(source, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return; // Nothing staged yet.
    throw error;
  }
  try {
    const { mtimeMs } = await handle.stat();
    await writeFile(target, await handle.readFile(), { mode: 0o600 });
    const seconds = Math.floor(mtimeMs / 1000);
    await utimes(target, seconds, seconds);
  } finally {
    await handle.close();
  }
}

/** A gitlink records only a commit, so uncommitted work inside it would go unnoticed. */
async function hasDirtyNestedRepo(top: string, entries: readonly string[]): Promise<boolean> {
  for (const entry of entries) {
    if (!entry.startsWith("160000 ")) continue;
    const path = join(top, entry.slice(entry.indexOf("\t") + 1));
    if (!(await exists(join(path, ".git")))) continue; // Submodule not checked out.
    const status = await runGit(path, ["status", "--porcelain", "-z", "--ignore-submodules=none"]);
    if (status) return true;
  }
  return false;
}

export interface FingerprintOptions {
  /** Paths left out, relative to the Git top level and `/`-separated. */
  exclude?: readonly string[];
}

/** Fingerprint of the checkout containing `root`, or null when it cannot be computed reliably. */
export async function computeCodeFingerprint(
  root: string,
  options: FingerprintOptions = {},
): Promise<string | null> {
  const exclude = options.exclude ?? runtimeExclusions();
  let temp: string | undefined;
  try {
    const top = (await runGit(root, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
    const index = (await runGit(top, ["rev-parse", "--git-path", "index"])).replace(/\r?\n$/, "");
    temp = await mkdtemp(join(tmpdir(), "catenext-fingerprint-"));
    const env = {
      GIT_INDEX_FILE: join(temp, "index"),
      GIT_OBJECT_DIRECTORY: join(temp, "objects"),
      GIT_NO_LAZY_FETCH: "1",
    };
    await mkdir(env.GIT_OBJECT_DIRECTORY);
    await copyIndex(resolve(top, index), env.GIT_INDEX_FILE);
    const git = (args: readonly string[], input?: string) =>
      runGit(
        top,
        [
          ...["core.splitIndex=false", "core.safecrlf=false", "core.compression=0"],
          ...["add.ignoreErrors=false", "protocol.allow=never"],
        ]
          .flatMap((setting) => ["-c", setting])
          .concat(args),
        { env, input },
      );

    // Flags that tell Git to ignore edits must not hide them here. Skip-worktree stays on files
    // that a sparse checkout left out, otherwise they would look deleted.
    const tagged = splitNul(await git(["ls-files", "-v", "-z"]));
    const assumed = tagged.filter((entry) => /^[a-z]/.test(entry)).map((entry) => entry.slice(2));
    const skipped: string[] = [];
    for (const entry of tagged) {
      const path = entry.slice(2);
      if (/^s/i.test(entry) && (await exists(join(top, path)))) skipped.push(path);
    }
    const unflag = async (flag: string, paths: readonly string[]) => {
      if (paths.length) await git(["update-index", flag, "-z", "--stdin"], paths.join("\0"));
    };
    await unflag("--no-assume-unchanged", assumed);
    await unflag("--no-skip-worktree", skipped);

    // `git add` fails when a pathspec names an ignored path, even to exclude it.
    const ignored = exclude.length
      ? await git(["check-ignore", "--no-index", "-z", "--stdin"], exclude.join("\0")).catch(
          (error: { code?: unknown }) => {
            if (error.code === 1) return ""; // Nothing is ignored.
            throw error;
          },
        )
      : "";
    const named = exclude.filter((path) => !splitNul(ignored).includes(path));
    await git([
      ...["add", "--all", "--", ":(top)"],
      ...named.map((path) => `:(top,exclude,literal)${path}`),
    ]);
    const entries = splitNul(await git(["ls-files", "--stage", "-z"]));
    await unflag(
      "--force-remove",
      entries
        .map((entry) => entry.slice(entry.indexOf("\t") + 1))
        .filter((path) => isExcluded(path, exclude)),
    );
    if (await hasDirtyNestedRepo(top, entries)) return null;
    // Objects of unchanged files are not in the temporary store, hence --missing-ok.
    const tree = (await git(["write-tree", "--missing-ok"])).trim();
    return TREE_ID.test(tree) ? tree : null;
  } catch {
    return null;
  } finally {
    if (temp) {
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
        () => undefined,
      );
    }
  }
}
