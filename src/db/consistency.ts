import { randomUUID } from "node:crypto";
import { findCycle } from "@catenext/shared";
import { LocalServiceError } from "../core/errors.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import { emptyExtendedProject } from "./project-codec.js";

function unique<T>(items: T[]): boolean {
  return new Set(items).size === items.length;
}

/** Validate single-task invariants without loading the full project. */
export function isTaskConsistent(task: LocalTask): boolean {
  return !(
    !unique(task.dependencies) ||
    (task.status === "IN_PROGRESS") !== Boolean(task.delegation) ||
    (task.status === "BLOCKED") !== Boolean(task.blocker) ||
    (((task.status === "DONE" && !task.archived_at) || task.status === "NEEDS_REVIEW") &&
      !task.handoff) ||
    (task.status === "REVISION_REQUESTED" && (!task.handoff || !task.feedback)) ||
    (task.review && task.review.approvedLocally !== (task.status === "DONE")) ||
    Boolean(task.handoff?.pull_request) !== Boolean(task.review)
  );
}

/** Validate cross-record invariants; malformed DB rows must never be treated as empty. */
export function isConsistent(project: LocalProject): boolean {
  const epicIds = new Set(project.epics.map((epic) => epic.id));
  const aliases = new Set(project.personas.map((persona) => persona.alias));
  const taskIds = new Set(project.tasks.map((task) => task.id));
  if (
    epicIds.size !== project.epics.length ||
    aliases.size !== project.personas.length ||
    taskIds.size !== project.tasks.length ||
    !unique(project.documents.map((doc) => doc.slug))
  ) {
    return false;
  }
  for (const task of project.tasks) {
    if (
      !epicIds.has(task.epicId) ||
      (task.persona && !aliases.has(task.persona)) ||
      task.dependencies.some((id) => !taskIds.has(id)) ||
      !isTaskConsistent(task)
    ) {
      return false;
    }
  }
  return !findCycle(
    project.tasks.flatMap((task) =>
      task.dependencies.map((dependsOn) => ({ task: task.id, dependsOn })),
    ),
  );
}

export function assertConsistentProject(project: LocalProject): void {
  if (!isConsistent(project) && (project.tasks.length > 0 || project.epics.length > 0)) {
    throw new LocalServiceError(
      "corrupt_state",
      "Catenext SQLite state failed consistency checks. Restore from backup.",
    );
  }
}

export function ensureProjectSeedDefaults(project: LocalProject): void {
  project.permissions ??= [];
  project.workspace_roots ??= [];
  project.session_prefs ??= {};
  project.platform_setup ??= [];
}

export function newRootId(): string {
  return randomUUID();
}

export { emptyExtendedProject };
