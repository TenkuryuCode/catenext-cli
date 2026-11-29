import { BRIEF_LIMITS, briefText } from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import { readWorktreeOverlapHint } from "../worktrees/index.js";
import type { ServiceContext, SessionBriefHintSnapshot } from "./types.js";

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
