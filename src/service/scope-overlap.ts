import { findPlannedScopeOverlaps, type ScopeFileOverlap } from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import type { LocalTask } from "../core/state.js";

/**
 * Planned `scope_files` overlaps between open tasks in one repo. The orchestrator uses this to
 * keep one owner per file per wave before delegating tasks in parallel.
 */
export function plannedScopeOverlaps(tasks: LocalTask[], repo: string): ScopeFileOverlap[] {
  return findPlannedScopeOverlaps(
    tasks.map((t) => ({
      id: t.id,
      status: t.status,
      target_repo: t.target,
      dependencies: t.dependencies,
      scope_files: t.scope_files ?? [],
      archived_at: t.archived_at ?? null,
    })),
    { repo },
  ).map((o) => ({ ...o, path: scrubText(o.path) }));
}
