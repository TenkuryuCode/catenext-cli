import { nextStatus, type TaskEvent } from "@catenext/shared";
import { LocalServiceError } from "../core/errors.js";
import type { LocalTask } from "../core/state.js";

/** Status a task must have before the orchestrator can delegate it (`manage_task start`). */
export function startable(task: LocalTask): boolean {
  return task.status === "TODO" || task.status === "REVISION_REQUESTED";
}

export function advance(task: LocalTask, event: TaskEvent): void {
  const status = nextStatus(task.status, event);
  if (!status) {
    throw new LocalServiceError(
      "invalid_transition",
      `Aksi ${event} tidak berlaku untuk status ${task.status}.`,
    );
  }
  task.status = status;
}

/** Record which persona got the brief; the task becomes IN_PROGRESS. */
export function startDelegation(
  task: LocalTask,
  repo: string,
  alias: string | null,
  iso: string,
): void {
  advance(task, "claim");
  task.delegation = { repo, alias, startedAt: iso };
}

export function endDelegation(task: LocalTask): void {
  delete task.delegation;
  delete task.branch;
}

/** Put an IN_PROGRESS task back in the queue (revision if it already had a handoff). */
export function returnToQueue(task: LocalTask): "TODO" | "REVISION_REQUESTED" {
  endDelegation(task);
  task.status = task.handoff ? "REVISION_REQUESTED" : "TODO";
  return task.status;
}
