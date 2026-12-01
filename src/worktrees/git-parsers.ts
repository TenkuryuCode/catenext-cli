import { execFile } from "node:child_process";
import { access, readFile, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { requireBin } from "../core/bin-resolve.js";
import {
  type GitRunner,
  type GitWorktreeRegistration,
  type RawGitWorktree,
  WorktreeError,
} from "./types.js";

const exec = promisify(execFile);

export const line = (value: string) => value.replace(/\r?\n$/, "");

/** Process env without any `GIT_*` key (case-insensitive: Windows env names are case-insensitive). */
export function cleanGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
}

/**
 * Global options for every service-spawned Git: no optional locks and no fsmonitor hook
 * (`core.fsmonitor` in repo config can name an arbitrary command).
 */
export const SAFE_GIT_ARGS = ["--no-optional-locks", "-c", "core.fsmonitor=false"] as const;

/** `merge.<name>.driver` keys from effective Git config (includes followed). */
export async function customMergeDrivers(
  runner: (cwd: string, args: string[]) => Promise<string>,
  cwd: string,
): Promise<string[]> {
  let raw: string;
  try {
    raw = await runner(cwd, [
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^merge\\..+\\.driver$",
    ]);
  } catch (error) {
    // Exit 1: no matching key. Anything else is unknown config state.
    if ((error as { code?: unknown }).code === 1) return [];
    throw error;
  }
  return raw.split("\0").filter(Boolean);
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return gitAbortable(undefined, cwd, ...args);
}

/** Like `git`, but SIGKILLs the child when `signal` aborts so no process outlives its caller. */
export async function gitAbortable(
  signal: AbortSignal | undefined,
  cwd: string,
  ...args: string[]
): Promise<string> {
  signal?.throwIfAborted();
  // Ambient overrides must not redirect Git to a different checkout or index.
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) {
    delete env[key];
  }
  // Absolute path from PATH (never cwd/repo) and no shell: a planted git.exe/git.cmd cannot run.
  const result = await exec(
    requireBin("git", { cwd, env }),
    [...SAFE_GIT_ARGS, "-c", `core.hooksPath=${devNull}`, ...args],
    {
      cwd,
      env,
      shell: false,
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
      ...(signal ? { signal, killSignal: "SIGKILL" as const } : {}),
    },
  );
  return result.stdout;
}

export async function runGit(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const env = cleanGitEnv();
  const child = exec(requireBin("git", { cwd, env }), [...SAFE_GIT_ARGS, ...args], {
    cwd,
    env,
    shell: false,
    encoding: "utf8",
    ...(signal ? { signal, killSignal: "SIGKILL" } : { timeout: 5000 }),
    // Bound parsing and file bookkeeping per command for best-effort hints only.
    maxBuffer: signal ? 256 * 1024 : 8 * 1024 * 1024,
  });
  child.child.stdin?.end();
  const { stdout } = await child;
  signal?.throwIfAborted();
  return stdout;
}

export function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function samePath(a: string, b: string): boolean {
  return relative(a, b) === "";
}

export async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

export async function canonicalPath(path: string): Promise<string> {
  const abs = resolve(path);
  try {
    return await realpath(abs);
  } catch {
    const parent = dirname(abs);
    if (parent !== abs) {
      try {
        return join(await realpath(parent), basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

export async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

export async function gitDir(
  path: string,
  kind: "--absolute-git-dir" | "--git-common-dir",
  signal?: AbortSignal,
) {
  return realpath(
    line(await gitAbortable(signal, path, "rev-parse", "--path-format=absolute", kind)),
  );
}

/** Read Git registrations without opening SQLite or inspecting checkout contents. */
export async function readGitWorktreeRegistrations(
  cwd: string,
  signal?: AbortSignal,
): Promise<GitWorktreeRegistration[]> {
  let raw: string;
  try {
    raw = await gitAbortable(signal, cwd, "worktree", "list", "--porcelain", "-z");
  } catch {
    throw new WorktreeError("Tidak bisa membaca daftar worktree Git.");
  }
  const trees: GitWorktreeRegistration[] = [];
  let tree: GitWorktreeRegistration | undefined;
  for (const field of raw.split("\0")) {
    if (field.startsWith("worktree ")) {
      tree = { path: field.slice(9), branch: null, locked: false, prunable: false };
      trees.push(tree);
    } else if (tree && field.startsWith("branch refs/heads/")) {
      tree.branch = field.slice(18);
    } else if (tree && (field === "locked" || field.startsWith("locked "))) {
      tree.locked = true;
    } else if (tree && (field === "prunable" || field.startsWith("prunable "))) {
      tree.prunable = true;
    }
  }
  if (!trees.length || trees.some((entry) => !isAbsolute(entry.path))) {
    throw new WorktreeError("Daftar worktree Git tidak valid.");
  }
  return trees;
}

/**
 * Parse `git worktree list --porcelain [-z]`. With `-z` (NUL in `raw`) fields end in NUL and
 * stanzas in an extra NUL, so paths containing spaces or newlines stay intact. Without it the
 * legacy newline format is parsed. Pure function: callers own spawning git.
 */
export function parseWorktreeListPorcelain(raw: string): RawGitWorktree[] {
  const entries: RawGitWorktree[] = [];
  let current: RawGitWorktree | null = null;

  const flush = () => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };

  for (const l of raw.includes("\0") ? raw.split("\0") : raw.split(/\r?\n/)) {
    if (l === "") {
      flush();
      continue;
    }
    if (l.startsWith("worktree ")) {
      flush();
      current = {
        path: l.slice(9),
        head: null,
        branch: null,
        bare: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (l.startsWith("HEAD ")) {
      current.head = l.slice(5) || null;
    } else if (l.startsWith("branch ")) {
      const ref = l.slice(7);
      current.branch = ref.startsWith("refs/heads/") ? ref.slice(11) : ref || null;
    } else if (l === "detached") {
      current.branch = null;
    } else if (l === "bare") {
      current.bare = true;
    } else if (l === "prunable" || l.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  flush();
  return entries;
}

export function parseGitStatusPorcelain(raw: string): string[] {
  if (!raw) return [];
  const files: string[] = [];
  const seen = new Set<string>();

  if (raw.includes("\0")) {
    const tokens = raw.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i++];
      if (!token || token.length < 4) continue;
      const x = token[0];
      const y = token[1];
      const filePath = token.slice(3);
      if (filePath && !seen.has(filePath)) {
        seen.add(filePath);
        files.push(filePath);
      }
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        i++;
      }
    }
    return files;
  }

  for (const l of raw.split(/\r?\n/)) {
    if (l.length < 4) continue;
    const x = l[0];
    const y = l[1];
    let filePath = l.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const arrow = filePath.indexOf(" -> ");
      if (arrow !== -1) filePath = filePath.slice(arrow + 4);
    }
    if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath && !seen.has(filePath)) {
      seen.add(filePath);
      files.push(filePath);
    }
  }
  return files;
}

export function parseGitDiffNameOnly(raw: string): string[] {
  if (!raw) return [];
  const files: string[] = [];
  const seen = new Set<string>();
  const tokens = raw.includes("\0") ? raw.split("\0") : raw.split(/\r?\n/);
  for (const token of tokens) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    files.push(token);
  }
  return files;
}

export function isValidCommitSha(sha: string): boolean {
  return /^[0-9a-f]{40,64}$/i.test(sha);
}

export function isValidGitRef(ref: string): boolean {
  if (!ref || ref.length > 255) return false;
  if (ref.startsWith("-") || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
    return false;
  }
  if (/[\s~^:?*[\\]/.test(ref)) return false;
  return !Array.from(ref).some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}

export function parseMergeTreeConflicts(raw: string): string[] {
  if (!raw) return [];
  const tokens = raw.includes("\0") ? raw.split("\0") : raw.split(/\r?\n/);
  const files: string[] = [];
  const seen = new Set<string>();
  let index = 0;
  if (tokens[0] && isValidCommitSha(tokens[0].trim())) {
    index = 1;
  }
  for (; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token || seen.has(token)) continue;
    seen.add(token);
    files.push(token);
  }
  return files;
}

export async function verifyCommitRef(
  runner: GitRunner,
  cwd: string,
  ref: string,
): Promise<string | null> {
  if (!isValidGitRef(ref)) return null;
  try {
    const out = (
      await runner(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])
    ).trim();
    return isValidCommitSha(out) ? out : null;
  } catch {
    return null;
  }
}

export async function resolveDefaultBaseRef(
  runner: GitRunner,
  cwd: string,
  primaryBranch: string | null,
): Promise<{ ref: string; commit: string } | null> {
  const candidates: string[] = [];
  try {
    const remoteHead = (
      await runner(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
    ).trim();
    const prefix = "refs/remotes/origin/";
    if (remoteHead.startsWith(prefix)) {
      const name = remoteHead.slice(prefix.length);
      if (name) {
        candidates.push(`refs/heads/${name}`, remoteHead);
      }
    }
  } catch {
    // No origin/HEAD configured.
  }
  candidates.push("refs/heads/main", "refs/heads/master");
  if (primaryBranch) {
    candidates.push(`refs/heads/${primaryBranch}`);
  }

  for (const ref of new Set(candidates)) {
    const commit = await verifyCommitRef(runner, cwd, ref);
    if (commit) return { ref, commit };
  }
  return null;
}

export async function readMarkerBaseBranch(
  runner: GitRunner,
  wtPath: string,
  branch: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!branch) return null;
  try {
    const gitDirRaw = (await runner(wtPath, ["rev-parse", "--git-dir"])).trim();
    if (!gitDirRaw) return null;
    const adminDir = isAbsolute(gitDirRaw) ? gitDirRaw : resolve(wtPath, gitDirRaw);
    const markerPath = join(adminDir, "catenext-worktree.json");
    const parsed = JSON.parse(await readFile(markerPath, { encoding: "utf8", signal })) as {
      branch?: unknown;
      base_branch?: unknown;
    };
    if (
      parsed.branch === branch &&
      typeof parsed.base_branch === "string" &&
      isValidGitRef(parsed.base_branch)
    ) {
      return parsed.base_branch;
    }
    return null;
  } catch {
    return null;
  }
}

export function shortRefName(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice(11);
  if (ref.startsWith("refs/remotes/")) return ref.slice(13);
  return ref;
}
