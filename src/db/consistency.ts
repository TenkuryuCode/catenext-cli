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
  const { branch, lease } = task;
  if (
    !unique(task.dependencies) ||
    (task.status === "IN_PROGRESS") !== Boolean(lease) ||
    (task.status === "BLOCKED") !== Boolean(task.blocker) ||
    (((task.status === "DONE" && !task.archived_at) || task.status === "NEEDS_REVIEW") &&
      !task.handoff) ||
    (task.status === "REVISION_REQUESTED" && (!task.handoff || !task.feedback)) ||
    (task.review && task.review.approvedLocally !== (task.status === "DONE")) ||
    Boolean(task.handoff?.pull_request) !== Boolean(task.review)
  ) {
    return false;
  }
  if (branch && lease && (!lease.worktree || lease.repo !== branch.repo)) {
    return false;
  }
  if (lease?.worktree && !branch) {
    return false;
  }
  return true;
}

/** Validate cross-record invariants; malformed DB rows must never be treated as empty. */
export function isConsistent(project: LocalProject): boolean {
  const epicIds = new Set(project.epics.map((epic) => epic.id));
  const aliases = new Set(project.personas.map((persona) => persona.alias));
  const taskIds = new Set(project.tasks.map((task) => task.id));
  const reservedBranches = new Set<string>();
  const activeSessions = new Set<string>();
  const plainRepos = new Set<string>();
  const leaseIds = project.tasks.flatMap((task) => (task.lease ? [task.lease.id] : []));
  if (
    epicIds.size !== project.epics.length ||
    aliases.size !== project.personas.length ||
    taskIds.size !== project.tasks.length ||
    !unique(leaseIds) ||
    !unique(project.documents.map((doc) => doc.slug))
  ) {
    return false;
  }
  for (const task of project.tasks) {
    const { branch, lease } = task;
    if (
      !epicIds.has(task.epicId) ||
      (task.persona && !aliases.has(task.persona)) ||
      task.dependencies.some((id) => !taskIds.has(id)) ||
      !isTaskConsistent(task)
    ) {
      return false;
    }
    if (branch) {
      const key = `${branch.repo}:${branch.name}`;
      if (reservedBranches.has(key) || (lease && (!lease.worktree || lease.repo !== branch.repo))) {
        return false;
      }
      reservedBranches.add(key);
    }
    if (lease) {
      if (lease.worktree) {
        if (!branch || activeSessions.has(lease.worktree.session)) return false;
        activeSessions.add(lease.worktree.session);
      }
      // Satu lease non-worktree per repo; lease worktree boleh berdampingan dengan apa pun.
      if (!lease.worktree) {
        if (plainRepos.has(lease.repo)) return false;
        plainRepos.add(lease.repo);
      }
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
