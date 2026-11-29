import { execFile, execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { devNull } from "node:os";
import { promisify } from "node:util";
import type { ReviewChangedFile } from "@catenext/shared";
import { resolveBin } from "../core/bin-resolve.js";
import { isSafeRepoRelPath, normalizePath } from "./scope-drift.js";

const execFileAsync = promisify(execFile);

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;
const FULL_SHA_RE = /^[0-9a-f]{40,64}$/i;

function cleanGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
}

/** Absolute PATH git (never one planted in the reviewed checkout); null when git is missing. */
function gitBin(cwd: string, env: NodeJS.ProcessEnv): string | null {
  return resolveBin("git", { cwd, env, exclude: [cwd] });
}

function gitBaseArgs(args: readonly string[]): string[] {
  return [
    "--no-optional-locks",
    "--no-replace-objects",
    "-c",
    `core.hooksPath=${devNull}`,
    ...args,
  ];
}

export function isSafeGitRef(ref: string): boolean {
  if (!ref || ref.length > 255) return false;
  if (ref.startsWith("-") || ref.includes("..") || ref.includes("@{")) return false;
  return !/[\0\r\n\s~^:?*[\\]/.test(ref);
}

export function isValidHeadSha(sha: string): boolean {
  return HEX_SHA_RE.test(sha);
}

export function resolveGitRootSync(repoRoot: string): string | null {
  try {
    const realRoot = realpathSync(repoRoot);
    return statSync(realRoot).isDirectory() ? realRoot : null;
  } catch {
    return null;
  }
}

export async function resolveGitRootAsync(repoRoot: string): Promise<string | null> {
  try {
    const realRoot = await realpath(repoRoot);
    return (await stat(realRoot)).isDirectory() ? realRoot : null;
  } catch {
    return null;
  }
}

export function runGitReadOnly(cwd: string, args: string[]): string | null {
  const env = cleanGitEnv();
  const bin = gitBin(cwd, env);
  if (!bin) return null;
  try {
    return execFileSync(bin, gitBaseArgs(args), {
      cwd,
      env,
      encoding: "utf8",
      timeout: 1500,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

export async function runGitReadOnlyAsync(cwd: string, args: string[]): Promise<string | null> {
  const env = cleanGitEnv();
  const bin = gitBin(cwd, env);
  if (!bin) return null;
  try {
    const child = execFileAsync(bin, gitBaseArgs(args), {
      cwd,
      env,
      encoding: "utf8",
      timeout: 1500,
      maxBuffer: 1024 * 1024,
    });
    child.child.stdin?.end();
    const { stdout } = await child;
    return stdout;
  } catch {
    return null;
  }
}

function isSameCommitSha(sha: string, headSha: string): boolean {
  return sha === headSha || sha.toLowerCase().startsWith(headSha.toLowerCase());
}

export function resolveGitMergeBase(
  realRoot: string,
  baseBranch: string,
  headSha: string,
): string | null {
  if (!isSafeGitRef(baseBranch) || !isValidHeadSha(headSha)) return null;
  const localRef = `refs/heads/${baseBranch}`;
  const originRef = `refs/remotes/origin/${baseBranch}`;

  for (const ref of [localRef, originRef, baseBranch]) {
    const out = runGitReadOnly(realRoot, ["merge-base", "--end-of-options", ref, headSha]);
    const sha = out?.trim();
    if (!sha || !FULL_SHA_RE.test(sha)) continue;
    if (!isSameCommitSha(sha, headSha)) return sha;
    if (ref === localRef) {
      // Local baseBranch already resolved to headSha; bare baseBranch would resolve identically.
      // Only check origin/<baseBranch> in case local baseBranch has unpushed commits.
      const originOut = runGitReadOnly(realRoot, [
        "merge-base",
        "--end-of-options",
        originRef,
        headSha,
      ]);
      const originSha = originOut?.trim();
      if (originSha && FULL_SHA_RE.test(originSha) && !isSameCommitSha(originSha, headSha)) {
        return originSha;
      }
      return null;
    }
  }
  return null;
}

export async function resolveGitMergeBaseAsync(
  realRoot: string,
  baseBranch: string,
  headSha: string,
): Promise<string | null> {
  if (!isSafeGitRef(baseBranch) || !isValidHeadSha(headSha)) return null;
  const localRef = `refs/heads/${baseBranch}`;
  const originRef = `refs/remotes/origin/${baseBranch}`;

  for (const ref of [localRef, originRef, baseBranch]) {
    const out = await runGitReadOnlyAsync(realRoot, [
      "merge-base",
      "--end-of-options",
      ref,
      headSha,
    ]);
    const sha = out?.trim();
    if (!sha || !FULL_SHA_RE.test(sha)) continue;
    if (!isSameCommitSha(sha, headSha)) return sha;
    if (ref === localRef) {
      const originOut = await runGitReadOnlyAsync(realRoot, [
        "merge-base",
        "--end-of-options",
        originRef,
        headSha,
      ]);
      const originSha = originOut?.trim();
      if (originSha && FULL_SHA_RE.test(originSha) && !isSameCommitSha(originSha, headSha)) {
        return originSha;
      }
      return null;
    }
  }
  return null;
}

export function buildGitDiffArgs(mergeBase: string | null, headSha: string): string[] {
  return mergeBase
    ? [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--raw",
        "--numstat",
        "-z",
        "-M",
        "--end-of-options",
        mergeBase,
        headSha,
        "--",
      ]
    : [
        "diff-tree",
        "--no-commit-id",
        "-r",
        "--root",
        "--no-ext-diff",
        "--no-textconv",
        "--raw",
        "--numstat",
        "-z",
        "-M",
        "--end-of-options",
        headSha,
        "--",
      ];
}

function statusFromGitCode(code: string): ReviewChangedFile["status"] {
  const letter = code[0]?.toUpperCase();
  switch (letter) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "T":
      return "typechange";
    default:
      return "modified";
  }
}

export function parseGitDiffZ(
  combinedOut: string,
  realRoot?: string,
): {
  files: ReviewChangedFile[];
  additions: number;
  deletions: number;
} {
  const statusByPath = new Map<
    string,
    { status: ReviewChangedFile["status"]; previous_path?: string }
  >();
  const files: ReviewChangedFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  const tokens = combinedOut.split("\0");
  for (let i = 0; i < tokens.length; ) {
    const token = tokens[i];
    if (!token) {
      i += 1;
      continue;
    }

    if (token.startsWith(":")) {
      const lastSpace = token.lastIndexOf(" ");
      const statusCode = lastSpace === -1 ? "" : token.slice(lastSpace + 1).trim();
      const status = statusFromGitCode(statusCode);
      if (statusCode.startsWith("R") || statusCode.startsWith("C")) {
        const oldPath = tokens[i + 1];
        const newPath = tokens[i + 2];
        i += 3;
        if (newPath) {
          statusByPath.set(newPath, {
            status,
            ...(oldPath ? { previous_path: oldPath } : {}),
          });
        }
      } else {
        const path = tokens[i + 1];
        i += 2;
        if (path) statusByPath.set(path, { status });
      }
      continue;
    }

    const tab1 = token.indexOf("\t");
    if (tab1 === -1) {
      i += 1;
      continue;
    }
    const tab2 = token.indexOf("\t", tab1 + 1);
    if (tab2 === -1) {
      i += 1;
      continue;
    }
    const addRaw = token.slice(0, tab1).trim();
    const delRaw = token.slice(tab1 + 1, tab2).trim();
    const pathPart = token.slice(tab2 + 1);

    let filePath = pathPart;
    let previousPath: string | undefined;
    if (pathPart === "") {
      previousPath = tokens[i + 1];
      filePath = tokens[i + 2] ?? "";
      i += 3;
    } else {
      i += 1;
    }
    if (!filePath) continue;

    const statusInfo = statusByPath.get(filePath);
    const prevRaw = previousPath ?? statusInfo?.previous_path;
    const safePath = realRoot ? isSafeRepoRelPath(realRoot, filePath) : normalizePath(filePath);
    if (!safePath) continue;
    const safePrev = prevRaw
      ? realRoot
        ? isSafeRepoRelPath(realRoot, prevRaw)
        : normalizePath(prevRaw)
      : undefined;

    const binary = addRaw === "-" || delRaw === "-";
    const additions = binary ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delRaw, 10) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;

    files.push({
      path: safePath,
      status: statusInfo?.status ?? (safePrev ? "renamed" : "modified"),
      additions,
      deletions,
      ...(binary ? { binary: true } : {}),
      ...(safePrev ? { previous_path: safePrev } : {}),
    });
  }

  return { files, additions: totalAdditions, deletions: totalDeletions };
}
