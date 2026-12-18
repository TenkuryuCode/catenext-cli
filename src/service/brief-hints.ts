import { existsSync } from "node:fs";
import { BRIEF_LIMITS, briefText } from "@catenext/shared";
import { generatorVersion } from "../agents/subagents.js";
import { scrubText } from "../core/scrubber.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import { LocalStore } from "../db/store.js";
import {
  isAutoReindexDisabled,
  reindexStaleGraph,
  type StaleGraphReindexOutcome,
} from "../graph/auto-reindex.js";
import type { GraphRootDirs } from "../graph/db-helpers.js";
import type { GraphFreshnessResult } from "../graph/freshness.js";
import { verifyRepoContext } from "../init/drift.js";
import type { ServiceContext, SessionBriefHintSnapshot } from "./types.js";

/**
 * Incremental (per file hash) reindex of a stale graph so the brief refreshes symbols instead of
 * only hinting. Skipped (null) when disabled, when another writer holds the state lock, or on any
 * failure: the caller then falls back to the stale hint.
 */
/** Short lock timeout for best-effort auto-reindex paths so callers fall back quickly. */
export const AUTO_REINDEX_LOCK_TIMEOUT_MS = 150;

export async function autoReindexStaleGraph(
  ctx: Pick<ServiceContext, "config" | "store" | "stateFile"> &
    Partial<Pick<ServiceContext, "capabilities">>,
  graphRoots: GraphRootDirs,
  freshness: GraphFreshnessResult,
): Promise<StaleGraphReindexOutcome | null> {
  if (isAutoReindexDisabled() || ctx.capabilities?.readOnly) return null;
  try {
    if (!ctx.stateFile || existsSync(`${ctx.stateFile}.lock`)) return null;
    const store = new LocalStore(ctx.stateFile, {
      lockTimeoutMs: AUTO_REINDEX_LOCK_TIMEOUT_MS,
      readOnly: Boolean(ctx.capabilities?.readOnly),
    });
    return await store.writeRaw((db) =>
      reindexStaleGraph(db, ctx.config.project_id, graphRoots, freshness),
    );
  } catch {
    return null; // Lock contention or index failure: keep the manual hint.
  }
}

export async function sessionBriefHints(
  ctx: ServiceContext,
  snapshot: SessionBriefHintSnapshot,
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
    // Unavailable graph: the hint is optional.
  }
  if (snapshot.plannedScopeOverlaps && snapshot.plannedScopeOverlaps.length > 0) {
    const planned = snapshot.plannedScopeOverlaps;
    const files = planned.slice(0, 3).map((o) => scrubText(o.path));
    const more = planned.length > 3 ? `, +${planned.length - 3} more` : "";
    hints.push(
      briefText(
        `Planned scope_files overlap (${planned.length}): ${files.join(", ")}${more} — keep one owner per file: sequence these tasks.`,
        BRIEF_LIMITS.line,
      ),
    );
  }
  if (ctx.caller === "agent" && process.env.CATENEXT_MCP_ROLE === "") {
    hints.push(
      briefText(
        "MCP launched without --role — prefer --role orchestrator to shrink tools/list.",
        BRIEF_LIMITS.line,
      ),
    );
  }
  return hints.slice(0, BRIEF_LIMITS.hints);
}
