import { existsSync } from "node:fs";
import {
  BRIEF_LIMITS,
  briefText,
  resolveInplaceEpicBranch,
  resolveIsolationMode,
  resolveMaxParallel,
} from "@catenext/shared";
import { generatorVersion } from "../agents/subagents.js";
import { scrubText } from "../core/scrubber.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import {
  isAutoReindexDisabled,
  reindexStaleGraph,
  type StaleGraphReindexOutcome,
} from "../graph/auto-reindex.js";
import type { GraphRootDirs } from "../graph/db-helpers.js";
import type { GraphFreshnessResult } from "../graph/freshness.js";
import { verifyRepoContext } from "../init/drift.js";
import {
  epicAncestor,
  integrationTipStatus,
  lastApprovedIntegrationSha,
} from "../worktrees/epic.js";
import { readGitWorktreeRegistrations, runGit } from "../worktrees/git-parsers.js";
import {
  countPrunableWorktrees,
  readManagedCheckout,
  readWorktreeOverlapHint,
} from "../worktrees/index.js";
import type { GitWorktreeRegistration } from "../worktrees/types.js";
import type { ServiceContext, SessionBriefHintSnapshot } from "./types.js";

/**
 * Bounded prune-hint scan. On timeout the scan is aborted (killing its Git children) and awaited,
 * so nothing is left running after the brief returns. A leaked child keeps its cwd/handles in the
 * project directory, which makes removing that directory fail with EBUSY on Windows.
 */
export async function readPrunableHint(
  count: (signal: AbortSignal) => Promise<number>,
  timeoutMs = 1500,
): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await count(controller.signal);
  } catch {
    return 0; // Prune hint is optional (timeout, abort, or Git failure).
  } finally {
    clearTimeout(timer);
    controller.abort(); // No-op when finished; guarantees nothing stays in flight on any path.
  }
}

/** Last approved integrated SHA, else the epic marker base_sha (undefined when unknown). */
async function expectedIntegrationSha(
  ctx: ServiceContext,
  branch: string,
  signal: AbortSignal,
  getRegistrations: (signal: AbortSignal) => Promise<GitWorktreeRegistration[]>,
  getManagedCheckout: (path: string) => ReturnType<typeof readManagedCheckout>,
): Promise<string | undefined> {
  try {
    const approved = await ctx.store.inspect((db) => {
      db.exec("PRAGMA busy_timeout = 0");
      return lastApprovedIntegrationSha(db, ctx.config.project_id, branch);
    });
    if (approved) return approved;
  } catch {
    return undefined; // Unknown approval history is not evidence of a moved ref.
  }
  const [, ...linked] = await getRegistrations(signal);
  for (const tree of linked) {
    signal.throwIfAborted();
    const marker = (await getManagedCheckout(tree.path))?.marker;
    if (
      marker &&
      "kind" in marker &&
      marker.project_id === ctx.config.project_id &&
      marker.integration_branch === branch
    ) {
      return marker.base_sha;
    }
  }
  return undefined;
}

/**
 * Incremental (per file hash) reindex of a stale graph so the brief refreshes symbols instead of
 * only hinting. Skipped (null) when disabled, when another writer holds the state lock, or on any
 * failure: the caller then falls back to the stale hint.
 */
export async function autoReindexStaleGraph(
  ctx: Pick<ServiceContext, "config" | "store" | "stateFile">,
  graphRoots: GraphRootDirs,
  freshness: GraphFreshnessResult,
): Promise<StaleGraphReindexOutcome | null> {
  if (isAutoReindexDisabled()) return null;
  try {
    if (!ctx.stateFile || existsSync(`${ctx.stateFile}.lock`)) return null;
    return await ctx.store.writeRaw((db) =>
      reindexStaleGraph(db, ctx.config.project_id, graphRoots, freshness),
    );
  } catch {
    return null; // Lock contention or index failure: keep the manual hint.
  }
}

export async function sessionBriefHints(
  ctx: ServiceContext,
  snapshot: SessionBriefHintSnapshot,
  options: { gitTimeoutMs?: number } = {},
): Promise<string[]> {
  const hints: string[] = [];
  if (ctx.config.project_context?.confirmed) {
    const drift = await verifyRepoContext(
      ctx.repoRoot,
      ctx.config.project_context,
      generatorVersion(),
    ).catch(() => null);
    const first = drift?.issues[0];
    if (first)
      hints.push(
        first === "prompts"
          ? "context_drift: generated prompts differ; run catenext sync --dry-run."
          : `context_drift: repo context changed; run catenext init --reconfigure ${first} --answers <file>.`,
      );
  }
  const gitTimeoutMs = options.gitTimeoutMs ?? (process.platform === "win32" ? 4000 : 1500);
  const signal = AbortSignal.timeout(gitTimeoutMs);
  // Per-call lookup caches avoid duplicate Git/marker reads across integration candidates and prune checks.
  const tipCache = new Map<string, Promise<string | null>>();
  let registrationsPromise: Promise<GitWorktreeRegistration[]> | undefined;
  let resolvedRegistrations: GitWorktreeRegistration[] | undefined;
  const getRegistrations = (sig: AbortSignal) => {
    sig.throwIfAborted();
    if (resolvedRegistrations) return Promise.resolve(resolvedRegistrations);
    if (!registrationsPromise) {
      registrationsPromise = readGitWorktreeRegistrations(ctx.repoRoot, sig)
        .then((trees) => {
          resolvedRegistrations = trees;
          return trees;
        })
        .catch((error) => {
          registrationsPromise = undefined;
          throw error;
        });
    }
    return registrationsPromise;
  };
  const markerCache = new Map<string, ReturnType<typeof readManagedCheckout>>();
  const getManagedCheckout = (path: string) => {
    let pending = markerCache.get(path);
    if (!pending) {
      pending = readManagedCheckout(path).catch((error) => {
        markerCache.delete(path);
        throw error;
      });
      markerCache.set(path, pending);
    }
    return pending;
  };
  const expectedShaCache = new Map<string, Promise<string | undefined>>();
  const getExpectedIntegrationSha = (branch: string) => {
    let pending = expectedShaCache.get(branch);
    if (!pending) {
      pending = expectedIntegrationSha(
        ctx,
        branch,
        signal,
        getRegistrations,
        getManagedCheckout,
      ).catch((error) => {
        expectedShaCache.delete(branch);
        throw error;
      });
      expectedShaCache.set(branch, pending);
    }
    return pending;
  };
  const getBranchTip = (branch: string) => {
    let pending = tipCache.get(branch);
    if (!pending) {
      pending = runGit(
        ctx.repoRoot,
        ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`],
        signal,
      )
        .then((out) => out.trim())
        .catch(() => null);
      tipCache.set(branch, pending);
    }
    return pending;
  };
  for (const candidate of snapshot.integrationCandidates ?? []) {
    if (signal.aborted) break;
    try {
      const tip = await getBranchTip(candidate.branch);
      if (!tip) continue;
      if (await epicAncestor(ctx.repoRoot, candidate.sha, tip, signal)) {
        hints.push(
          briefText(
            `integration_drift: task ${candidate.taskId} is integrated but still NEEDS_REVIEW; present a fresh human approval card.`,
            160,
          ),
        );
        break;
      }
      const expected = await getExpectedIntegrationSha(candidate.branch);
      if (
        expected &&
        (await integrationTipStatus(ctx.repoRoot, tip, expected, candidate.sha, signal)) === "moved"
      ) {
        hints.push(
          briefText(
            `integration_moved: ${candidate.branch} (${candidate.taskId}): inspect, restore approved SHA, re-run`,
            BRIEF_LIMITS.line,
          ),
        );
        break;
      }
    } catch {
      // A missing or unreadable ref is not ancestry evidence.
    }
  }
  try {
    const projectId = ctx.config.project_id;
    const freshness = await ctx.store.inspect((db) => {
      db.exec("PRAGMA busy_timeout = 0");
      const indexed = db.prepare("SELECT 1 FROM files WHERE project_id = ? LIMIT 1").get(projectId);
      return indexed ? checkGraphFreshness(db, projectId, snapshot.graphRoots) : undefined;
    });
    if (freshness?.stale) {
      const refreshed = await autoReindexStaleGraph(ctx, snapshot.graphRoots, freshness);
      hints.push(
        refreshed
          ? briefText(
              `Code graph auto-reindexed (${refreshed.reason}; ${refreshed.mode}${refreshed.reindexed !== undefined ? ` ${refreshed.reindexed} file(s)` : ""}).`,
              BRIEF_LIMITS.line,
            )
          : briefText(
              `Code graph index is stale (${freshness.reason ?? "changed"}) — run \`catenext index\`.`,
              160,
            ),
      );
    }
  } catch {
    // Unavailable graph: still attempt the worktree hint.
  }
  if (snapshot.worktreeLeases) {
    try {
      const overlaps = await readWorktreeOverlapHint(ctx.repoRoot, snapshot.worktreeLeases);
      if (overlaps.length > 0) {
        const files = overlaps.slice(0, 3).map((o) => scrubText(o.file));
        const more = overlaps.length > 3 ? `, +${overlaps.length - 3} more` : "";
        hints.push(
          briefText(
            `Worktree file overlap detected (${overlaps.length}): ${files.join(", ")}${more} — run \`catenext worktree status\`.`,
            160,
          ),
        );
      }
    } catch {
      // Worktree hints are optional, even if the scanner fails unexpectedly.
    }
  }
  const prunable = await readPrunableHint(
    (pruneSignal) =>
      countPrunableWorktrees({
        root: ctx.repoRoot,
        config: ctx.config,
        signal: pruneSignal,
        ...(resolvedRegistrations ? { registrations: resolvedRegistrations } : {}),
      }),
    gitTimeoutMs,
  );
  if (prunable > 0) {
    hints.push(
      briefText(
        `${prunable} worktree cleanup candidate(s) — preview with \`catenext worktree prune --merged\`.`,
        BRIEF_LIMITS.line,
      ),
    );
  }
  if (snapshot.scopeOverlaps && snapshot.scopeOverlaps.length > 0) {
    const files = snapshot.scopeOverlaps.slice(0, 3).map((o) => scrubText(o.path));
    const more =
      snapshot.scopeOverlaps.length > 3 ? `, +${snapshot.scopeOverlaps.length - 3} more` : "";
    const taskCount = new Set(snapshot.scopeOverlaps.flatMap((o) => o.task_ids)).size;
    hints.push(
      briefText(
        `Parallel scope_files overlap (${snapshot.scopeOverlaps.length} across ${taskCount} tasks): ${files.join(", ")}${more} — sequence or isolate.`,
        BRIEF_LIMITS.line,
      ),
    );
  }
  if (snapshot.plannedScopeOverlaps && snapshot.plannedScopeOverlaps.length > 0) {
    const planned = snapshot.plannedScopeOverlaps;
    const files = planned.slice(0, 3).map((o) => scrubText(o.path));
    const more = planned.length > 3 ? `, +${planned.length - 3} more` : "";
    hints.push(
      briefText(
        `Planned scope_files overlap (${planned.length}): ${files.join(", ")}${more} — run \`catenext worktree status --planned\` before delegating in parallel.`,
        BRIEF_LIMITS.line,
      ),
    );
  }
  const isolationMode = resolveIsolationMode(ctx.config);
  if (isolationMode === "epic") {
    hints.push(
      briefText(
        "Epic isolation: delegate one coding task per epic at a time. Use claim without worktree flags; the service manages checkout and detached idle.",
      ),
    );
  } else if (isolationMode === "inplace") {
    const maxParallel = resolveMaxParallel(ctx.config);
    const epicBranch = resolveInplaceEpicBranch(ctx.config);
    const capacity =
      maxParallel > 1
        ? `up to ${maxParallel} disjoint coding tasks in parallel`
        : "one coding task at a time";
    const branchText = epicBranch
      ? "on a per-epic branch (same epic only)"
      : "on the current branch";
    hints.push(briefText(`Inplace isolation: ${capacity} ${branchText}; no worktrees.`));
  }
  if (ctx.caller === "agent" && process.env.CATENEXT_MCP_ROLE === "") {
    hints.push(
      briefText(
        "MCP launched without --role — prefer --role orchestrator|worker to shrink tools/list.",
        BRIEF_LIMITS.line,
      ),
    );
  }
  return hints.slice(0, BRIEF_LIMITS.hints);
}
