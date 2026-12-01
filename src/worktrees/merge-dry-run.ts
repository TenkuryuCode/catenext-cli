import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveBin } from "../core/bin-resolve.js";
import { scrubText } from "../core/scrubber.js";
import {
  cleanGitEnv,
  customMergeDrivers,
  isValidCommitSha,
  parseMergeTreeConflicts,
  runGit,
  SAFE_GIT_ARGS,
  shortRefName,
} from "./git-parsers.js";
import type { WorktreeMergeConflict } from "./types.js";

const exec = promisify(execFile);
const MAX_MERGE_DRY_RUN_PAIRS = 20;
const MERGE_DRY_RUN_TIMEOUT_MS = process.platform === "win32" ? 10_000 : 5_000;
const MAX_REPORTED_CONFLICTS = 50;

export async function runMergeTreeDryRun(
  cwd: string,
  commitA: string,
  commitB: string,
  signal?: AbortSignal,
): Promise<string[] | null> {
  if (!isValidCommitSha(commitA) || !isValidCommitSha(commitB)) return null;
  signal?.throwIfAborted();
  const env = cleanGitEnv();
  // Missing git keeps the old "no dry-run result" behaviour instead of throwing.
  const git = resolveBin("git", { cwd, env, exclude: [cwd] });
  if (!git) return null;
  const timeout = AbortSignal.timeout(MERGE_DRY_RUN_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  // Custom merge drivers are arbitrary commands from repo config: no dry-run result.
  try {
    if ((await customMergeDrivers((c, a) => runGit(c, a, combinedSignal), cwd)).length) return null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
  const child = exec(
    git,
    [
      ...SAFE_GIT_ARGS,
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      "--end-of-options",
      commitA,
      commitB,
    ],
    {
      cwd,
      env,
      shell: false,
      encoding: "utf8",
      signal: combinedSignal,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
    },
  );
  child.child.stdin?.end();
  try {
    await child;
    return [];
  } catch (error) {
    signal?.throwIfAborted();
    const err = error as { code?: unknown; stdout?: unknown };
    if (err.code === 1 && typeof err.stdout === "string") {
      return parseMergeTreeConflicts(err.stdout);
    }
    return null;
  }
}

export async function collectMergeConflicts(
  primaryPath: string,
  inspected: ReadonlyArray<{
    branch: string | null;
    head: string | null;
    prunable: boolean;
    bare: boolean;
    resolvedBaseRef: string | null;
    resolvedBaseCommit: string | null;
  }>,
  signal?: AbortSignal,
): Promise<WorktreeMergeConflict[]> {
  const mergeConflicts: WorktreeMergeConflict[] = [];
  const seenPairs = new Set<string>();
  const pairs: Array<{
    source: string;
    target: string;
    commitA: string;
    commitB: string;
  }> = [];

  const activeHeads = inspected.filter(
    (entry): entry is typeof entry & { head: string } =>
      !entry.prunable && !entry.bare && entry.head !== null && isValidCommitSha(entry.head),
  );

  const addPair = (source: string, target: string, commitA: string, commitB: string) => {
    if (pairs.length >= MAX_MERGE_DRY_RUN_PAIRS) return;
    if (commitA === commitB) return;
    const key = commitA < commitB ? `${commitA}:${commitB}` : `${commitB}:${commitA}`;
    if (seenPairs.has(key)) return;
    seenPairs.add(key);
    pairs.push({ source, target, commitA, commitB });
  };

  for (const entry of activeHeads) {
    const label = entry.branch ?? `(detached:${entry.head.slice(0, 7)})`;
    if (
      entry.resolvedBaseRef &&
      entry.resolvedBaseCommit &&
      entry.resolvedBaseCommit !== entry.head &&
      entry.resolvedBaseRef !== (entry.branch ? `refs/heads/${entry.branch}` : null)
    ) {
      addPair(label, shortRefName(entry.resolvedBaseRef), entry.head, entry.resolvedBaseCommit);
    }
  }

  for (const [i, a] of activeHeads.entries()) {
    const labelA = a.branch ?? `(detached:${a.head.slice(0, 7)})`;
    for (const b of activeHeads.slice(i + 1)) {
      const labelB = b.branch ?? `(detached:${b.head.slice(0, 7)})`;
      addPair(labelA, labelB, a.head, b.head);
    }
  }

  for (const pair of pairs) {
    signal?.throwIfAborted();
    const conflicts = await runMergeTreeDryRun(primaryPath, pair.commitA, pair.commitB, signal);
    if (conflicts && conflicts.length > 0) {
      mergeConflicts.push({
        source: scrubText(pair.source),
        target: scrubText(pair.target),
        conflicts: conflicts.slice(0, MAX_REPORTED_CONFLICTS).map((c) => scrubText(c)),
        conflict_count: conflicts.length,
      });
    }
  }

  return mergeConflicts;
}
