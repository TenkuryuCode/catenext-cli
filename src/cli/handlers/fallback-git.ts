import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { IdSchema } from "@catenext/shared";
import { resolveBin } from "../../core/bin-resolve.js";
import { isMissingFile } from "../../core/config.js";

const exec = promisify(execFile);

/** Absolute PATH git, never one planted in `cwd`; null (tolerated) when git is missing. */
function gitBin(cwd: string): string | null {
  return resolveBin("git", { cwd, exclude: [cwd] });
}

export async function git(args: string[], cwd: string): Promise<string | null> {
  const bin = gitBin(cwd);
  if (!bin) return null;
  try {
    const { stdout } = await exec(bin, args, { cwd });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function gitRaw(args: string[], cwd: string): Promise<string | null> {
  const bin = gitBin(cwd);
  if (!bin) return null;
  try {
    const { stdout } = await exec(bin, args, { cwd });
    return stdout.replace(/[\r\n]+$/, "");
  } catch {
    return null;
  }
}

function parsePorcelainPaths(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .map((line) => {
      const entry = line.slice(3).trim();
      const renamed = entry.includes(" -> ") ? (entry.split(" -> ").pop() ?? entry) : entry;
      return renamed.replace(/^"(.*)"$/, "$1");
    })
    .filter(Boolean);
}

export async function readOrCreateCliSessionId(root: string = process.cwd()): Promise<string> {
  const file = join(root, ".catenext", "cache", "cli-session-id");
  try {
    const existing = (await readFile(file, "utf8")).trim();
    if (IdSchema.safeParse(existing).success) return existing;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  const id = randomUUID();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${id}\n`, "utf8");
  return id;
}

export async function detectBaseBranch(
  cwd: string,
  currentBranch: string,
): Promise<string | undefined> {
  const originHead = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
  if (originHead) {
    const base = originHead.replace(/^origin\//, "");
    if (base && base !== currentBranch) return base;
  }
  for (const candidate of ["main", "master"]) {
    const exists = await git(["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], cwd);
    if (exists !== null && candidate !== currentBranch) return candidate;
  }
  return undefined;
}

export interface GitState {
  branch: string | null;
  commit: string | null;
  /** File yang berubah di commit terakhir + perubahan yang belum di-commit. */
  changedFiles: string[];
  /** Perubahan belum di-commit dari `git status --porcelain` atau diff vs `HEAD`. */
  dirtyFiles?: string[];
}

export async function readGitState(cwd: string = process.cwd()): Promise<GitState> {
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const commit = await git(["rev-parse", "HEAD"], cwd);
  const lastCommit = (await git(["show", "--name-only", "--format=", "HEAD"], cwd)) ?? "";
  const dirty = (await git(["diff", "--name-only", "HEAD"], cwd)) ?? "";
  const porcelain = (await gitRaw(["status", "--porcelain"], cwd)) ?? "";
  const dirtyFiles = [
    ...new Set([...dirty.split(/\r?\n/).filter(Boolean), ...parsePorcelainPaths(porcelain)]),
  ];
  const changedFiles = [
    ...new Set([...dirty.split(/\r?\n/), ...lastCommit.split(/\r?\n/)].filter(Boolean)),
  ];
  return { branch, commit, changedFiles, ...(dirtyFiles.length ? { dirtyFiles } : {}) };
}
