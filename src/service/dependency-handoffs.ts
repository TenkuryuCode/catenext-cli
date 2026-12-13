import type { LocalTask } from "../core/state.js";

/** Handoffs of a task's direct dependencies (deduplicated, in dependency order). */
export function dependencyHandoffs(task: LocalTask, tasks: ReadonlyMap<string, LocalTask>) {
  const seen = new Set<string>();
  return task.dependencies.flatMap((id) => {
    if (seen.has(id)) return [];
    seen.add(id);
    const dep = tasks.get(id);
    if (!dep?.handoff) return [];
    const integrated =
      dep.integrated_commit ??
      (dep.handoff as { integrated_commit?: { branch: string; sha: string } }).integrated_commit;
    return [
      {
        task_id: id,
        title: dep.title,
        handoff_summary: dep.handoff,
        ...(integrated ? { integrated_commit: integrated } : {}),
      },
    ];
  });
}
