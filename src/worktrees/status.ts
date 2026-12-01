import { isAbsolute } from "node:path";
import type { ScopeFileOverlap } from "@catenext/shared";
import { readConfig } from "../core/config.js";
import { scrubText } from "../core/scrubber.js";
import { checkBadge, createStyler, renderTable, type Styler } from "../ui/index.js";
import { readManagedCheckout } from "./create.js";
import {
  canonicalPath,
  exists,
  isValidGitRef,
  parseGitDiffNameOnly,
  parseGitStatusPorcelain,
  parseWorktreeListPorcelain,
  readMarkerBaseBranch,
  resolveDefaultBaseRef,
  runGit,
  verifyCommitRef,
} from "./git-parsers.js";
import { collectMergeConflicts } from "./merge-dry-run.js";
import {
  computeFileOverlaps,
  matchLeaseRecord,
  readActiveWorktreeLeases,
  WORKTREE_HINT_TIMEOUT_MS,
} from "./overlap.js";
import {
  type ActiveWorktreeLease,
  type GitRunner,
  WorktreeError,
  type WorktreeFileOverlap,
  type WorktreeStatusEntry,
  type WorktreeStatusLease,
  type WorktreeStatusResult,
} from "./types.js";

const MAX_MODIFIED_FILES = 50;
type StatusEntry = WorktreeStatusEntry & { kind?: "epic" | "task" };
type StatusResult = Omit<WorktreeStatusResult, "worktrees"> & { worktrees: StatusEntry[] };

/** Full CLI status. Keep normal per-command Git timeouts and SQLite lease enrichment. */
export async function readWorktreeStatus(
  cwd: string = process.cwd(),
  options?: {
    leases?: readonly ActiveWorktreeLease[];
    mergeDryRun?: boolean;
    plannedOverlaps?: readonly ScopeFileOverlap[];
  },
): Promise<StatusResult> {
  const result = await scanWorktreeStatus(cwd, {
    ...(options?.leases ? { leases: options.leases } : {}),
    ...(options?.mergeDryRun ? { mergeDryRun: true } : {}),
  });
  return options?.plannedOverlaps
    ? { ...result, planned_overlaps: [...options.plannedOverlaps] }
    : result;
}

/** Best-effort scan from a lease snapshot. Never reopens SQLite or reads project config. */
export async function readWorktreeOverlapHint(
  cwd: string,
  leases: readonly ActiveWorktreeLease[],
  deadline: AbortSignal = AbortSignal.timeout(WORKTREE_HINT_TIMEOUT_MS),
): Promise<WorktreeFileOverlap[]> {
  if (deadline.aborted) return [];
  // realpath/access cannot be aborted. Return on deadline even if such a call is still pending.
  let onAbort: () => void = () => {};
  const aborted = new Promise<WorktreeFileOverlap[]>((resolve) => {
    onAbort = () => resolve([]);
    deadline.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const scan = scanWorktreeStatus(cwd, { leases, signal: deadline });
    return await Promise.race([scan.then(({ overlaps }) => overlaps), aborted]);
  } catch {
    return [];
  } finally {
    deadline.removeEventListener("abort", onAbort);
  }
}

async function scanWorktreeStatus(
  cwd: string,
  hint?: { leases?: readonly ActiveWorktreeLease[]; signal?: AbortSignal; mergeDryRun?: boolean },
): Promise<StatusResult> {
  const signal = hint?.signal;
  const gitRunner: GitRunner = (dir, args) => runGit(dir, args, signal);
  let rawList: string;
  try {
    rawList = await gitRunner(cwd, ["worktree", "list", "--porcelain", "-z"]);
  } catch {
    signal?.throwIfAborted();
    throw new WorktreeError("Tidak bisa membaca daftar worktree Git.");
  }

  const rawTrees = parseWorktreeListPorcelain(rawList);
  const primary = rawTrees[0];
  if (!primary || rawTrees.some((entry) => !isAbsolute(entry.path))) {
    throw new WorktreeError("Daftar worktree Git tidak valid.");
  }
  const primaryPath = await canonicalPath(primary.path);
  signal?.throwIfAborted();
  const rawLeases = hint?.leases ?? (await readActiveWorktreeLeases(cwd, primaryPath));
  const leases: ActiveWorktreeLease[] = [];
  for (const lease of rawLeases) {
    signal?.throwIfAborted();
    leases.push({
      ...lease,
      worktreePaths: await Promise.all(lease.worktreePaths.map(canonicalPath)),
    });
  }
  // The hint scan must remain bounded and must not read config.
  const config = !signal ? await readConfig(primaryPath).catch(() => undefined) : undefined;
  const defaultBase = await resolveDefaultBaseRef(gitRunner, primaryPath, primary.branch);

  const inspected: Array<
    StatusEntry & {
      allDirtyFiles: string[];
      allAheadFiles: string[];
      bare: boolean;
      resolvedBaseRef: string | null;
      resolvedBaseCommit: string | null;
    }
  > = [];
  for (const [index, rawTree] of rawTrees.entries()) {
    signal?.throwIfAborted();
    const path = index === 0 ? primaryPath : await canonicalPath(rawTree.path);
    const missing = !(await exists(path));
    signal?.throwIfAborted();
    let prunable = rawTree.prunable || missing;
    let allDirtyFiles: string[] = [];
    let allAheadFiles: string[] = [];
    let baseRef: string | null = null;
    let baseCommit: string | null = null;
    let merged = false;

    if (!prunable && !rawTree.bare) {
      try {
        const statusRaw = await gitRunner(path, [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
        ]);
        allDirtyFiles = parseGitStatusPorcelain(statusRaw);
      } catch {
        signal?.throwIfAborted();
        if (!(await exists(path))) {
          prunable = true;
        }
        allDirtyFiles = [];
      }
    }

    const leaseRecord = matchLeaseRecord(path, rawTree.branch, leases);
    const lease: WorktreeStatusLease | undefined = leaseRecord
      ? { task_id: leaseRecord.task_id, persona: leaseRecord.persona }
      : undefined;

    const checkout =
      config && index > 0 && !prunable && !rawTree.bare
        ? await readManagedCheckout(path)
        : undefined;
    const marker =
      checkout?.primary === primaryPath &&
      checkout.marker.project_id === config?.project_id &&
      checkout.marker.repo === config.repo_name
        ? checkout.marker
        : undefined;
    const kind = marker ? ("kind" in marker ? marker.kind : "task") : undefined;
    const epic = marker && "kind" in marker ? marker : undefined;
    if (!prunable && !rawTree.bare && rawTree.branch && rawTree.head) {
      const preferredBase =
        epic?.integration_branch ??
        leaseRecord?.baseBranch ??
        (index > 0 ? await readMarkerBaseBranch(gitRunner, path, rawTree.branch, signal) : null);
      if (preferredBase && isValidGitRef(preferredBase)) {
        const candidates = preferredBase.startsWith("refs/")
          ? [preferredBase]
          : [`refs/heads/${preferredBase}`, preferredBase];
        for (const ref of candidates) {
          const commit = await verifyCommitRef(gitRunner, path, ref);
          if (commit) {
            baseRef = ref;
            baseCommit = commit;
            break;
          }
        }
      }
      if (!baseRef && defaultBase) {
        baseRef = defaultBase.ref;
        baseCommit = defaultBase.commit;
      }

      // Branch already merged into the local default: its commits are not in-flight work.
      // Primary and the default branch itself are skipped; dirty files stay counted.
      if (
        index > 0 &&
        defaultBase &&
        defaultBase.ref.startsWith("refs/heads/") &&
        defaultBase.ref !== `refs/heads/${rawTree.branch}` &&
        defaultBase.commit !== rawTree.head
      ) {
        try {
          await gitRunner(path, ["merge-base", "--is-ancestor", rawTree.head, defaultBase.ref]);
          merged = true;
        } catch {
          signal?.throwIfAborted(); // Exit 1 (not an ancestor) or unknown: keep reporting.
        }
      }

      if (
        !merged &&
        baseRef &&
        baseCommit &&
        baseCommit !== rawTree.head &&
        baseRef !== `refs/heads/${rawTree.branch}`
      ) {
        try {
          const diffRaw = await gitRunner(path, [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--name-only",
            "-z",
            "--end-of-options",
            `${baseRef}...HEAD`,
            "--",
          ]);
          allAheadFiles = parseGitDiffNameOnly(diffRaw);
        } catch {
          signal?.throwIfAborted();
          allAheadFiles = [];
        }
      }
    }

    inspected.push({
      path,
      branch: rawTree.branch,
      head: rawTree.head,
      prunable,
      dirty_count: allDirtyFiles.length,
      modified_files: allDirtyFiles.slice(0, MAX_MODIFIED_FILES),
      ahead_count: allAheadFiles.length,
      ahead_files: allAheadFiles.slice(0, MAX_MODIFIED_FILES),
      ...(lease ? { lease } : {}),
      ...(kind ? { kind } : {}),
      ...(merged ? { merged: true } : {}),
      allDirtyFiles,
      allAheadFiles,
      bare: rawTree.bare,
      resolvedBaseRef: baseRef,
      resolvedBaseCommit: baseCommit,
    });
  }

  signal?.throwIfAborted();
  const overlaps = computeFileOverlaps(inspected);
  const mergeConflicts = hint?.mergeDryRun
    ? await collectMergeConflicts(primaryPath, inspected, signal)
    : undefined;

  return {
    worktrees: inspected.map(
      ({
        allDirtyFiles: _d,
        allAheadFiles: _a,
        bare: _b,
        resolvedBaseRef: _br,
        resolvedBaseCommit: _bc,
        ...entry
      }) => ({
        ...entry,
        path: scrubText(entry.path),
        branch: entry.branch !== null ? scrubText(entry.branch) : null,
        modified_files: entry.modified_files.map((file) => scrubText(file)),
        ahead_files: entry.ahead_files.map((file) => scrubText(file)),
      }),
    ),
    overlaps,
    ...(mergeConflicts !== undefined ? { merge_conflicts: mergeConflicts } : {}),
  };
}

export function formatWorktreeStatus(result: StatusResult, opts: { styler?: Styler } = {}): string {
  const styler = opts.styler ?? createStyler();
  const lines: string[] = [];
  if (result.worktrees.length > 0) {
    const rows = result.worktrees.map((wt) => {
      const branchLabel = wt.branch ?? "(detached)";
      const headLabel = wt.head ? wt.head.slice(0, 7) : "-";
      const stateParts: string[] = [];
      if (wt.kind === "epic") stateParts.push("epic");
      if (wt.prunable) stateParts.push("missing/prunable");
      stateParts.push(wt.dirty_count === 0 ? "clean" : `${wt.dirty_count} dirty`);
      if (wt.merged) stateParts.push("merged");
      if (wt.ahead_count > 0) stateParts.push(`${wt.ahead_count} ahead`);
      if (wt.lease) {
        const who = wt.lease.persona ?? "unassigned";
        stateParts.push(`lease=${who}:${wt.lease.task_id}`);
      }
      const stateText = `[${stateParts.join(", ")}]`;
      const styledState = wt.prunable
        ? styler.red(stateText)
        : wt.dirty_count > 0
          ? styler.yellow(stateText)
          : styler.green(stateText);
      return {
        branch: wt.branch ? styler.cyan(branchLabel) : styler.dim(branchLabel),
        head: styler.dim(headLabel),
        state: styledState,
        path: JSON.stringify(wt.path),
      };
    });
    lines.push(
      renderTable(
        [
          { key: "branch", label: "BRANCH" },
          { key: "head", label: "HEAD" },
          { key: "state", label: "STATE" },
          { key: "path", label: "PATH" },
        ],
        rows,
        { styler },
      ),
    );
  }
  if (result.overlaps.length > 0) {
    for (const overlap of result.overlaps) {
      lines.push(
        `${checkBadge("warn", styler)} ${styler.yellow(`OVERLAP: ${overlap.file}`)}  (${overlap.worktrees.map((p) => JSON.stringify(p)).join(", ")})`,
      );
    }
  } else {
    lines.push(`${checkBadge(true, styler)} No cross-worktree file overlaps.`);
  }
  if (result.planned_overlaps !== undefined) {
    if (result.planned_overlaps.length > 0) {
      for (const overlap of result.planned_overlaps) {
        const kind = overlap.match ? ` [${overlap.match}]` : "";
        lines.push(
          `${checkBadge("warn", styler)} ${styler.yellow(`PLANNED OVERLAP: ${overlap.path}${kind}`)}  (tasks: ${overlap.task_ids.join(", ")})`,
        );
      }
    } else {
      lines.push(`${checkBadge(true, styler)} No planned scope_files overlaps.`);
    }
  }
  if (result.merge_conflicts !== undefined) {
    if (result.merge_conflicts.length > 0) {
      for (const conflict of result.merge_conflicts) {
        const preview = conflict.conflicts.slice(0, 5).join(", ");
        const more = conflict.conflict_count > 5 ? `, +${conflict.conflict_count - 5} more` : "";
        lines.push(
          `${checkBadge(false, styler)} ${styler.red(`MERGE CONFLICT: ${conflict.source} <-> ${conflict.target} (${conflict.conflict_count}):`)} ${preview}${more}`,
        );
      }
    } else {
      lines.push(`${checkBadge(true, styler)} No merge-tree conflicts.`);
    }
  }
  return lines.join("\n");
}
