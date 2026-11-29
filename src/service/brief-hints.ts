import { BRIEF_LIMITS, briefText } from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import { countPrunableWorktrees, readWorktreeOverlapHint } from "../worktrees/index.js";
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

export async function sessionBriefHints(
  ctx: ServiceContext,
  snapshot: SessionBriefHintSnapshot,
): Promise<string[]> {
  const hints: string[] = [];
  try {
    const projectId = ctx.config.project_id;
    const freshness = await ctx.store.inspect((db) => {
      db.exec("PRAGMA busy_timeout = 0");
      const indexed = db.prepare("SELECT 1 FROM files WHERE project_id = ? LIMIT 1").get(projectId);
      return indexed ? checkGraphFreshness(db, projectId, snapshot.graphRoots) : undefined;
    });
    if (freshness?.stale) {
      hints.push(
        briefText(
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
  const prunable = await readPrunableHint((signal) =>
    countPrunableWorktrees({ root: ctx.repoRoot, config: ctx.config, signal }),
  );
  if (prunable > 0) {
    hints.push(
      briefText(
        `${prunable} clean merged worktree(s) can be removed — run \`catenext worktree prune --merged\`.`,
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
