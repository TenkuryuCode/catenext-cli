import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  epicIntegrationBranch,
  epicTaskBranch,
  LOCK_LEASE_MS,
  nextStatus,
  type StaleLeaseReason,
  type TaskEvent,
} from "@catenext/shared";
import { LocalServiceError } from "../core/errors.js";
import { samePath } from "../core/paths.js";
import type { LocalTask } from "../core/state.js";

function fail(code: string, message: string, details?: unknown): never {
  throw new LocalServiceError(code, message, details);
}

export function leaseEnd(now: number, leaseMs: number = LOCK_LEASE_MS): string {
  if (!Number.isFinite(now)) {
    fail("invalid_timestamp", "Timestamp lease tidak valid.");
  }
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    fail("invalid_input", "Durasi lease tidak valid.");
  }
  const end = now + leaseMs;
  if (!Number.isFinite(end)) {
    fail("invalid_timestamp", "Timestamp lease tidak valid.");
  }
  const date = new Date(end);
  if (Number.isNaN(date.getTime())) {
    fail("invalid_timestamp", "Timestamp lease tidak valid.");
  }
  return date.toISOString();
}

/** State menyimpan hash token, bukan token yang bisa dipakai ulang oleh pembaca state. */
export function leaseKey(token: string): string {
  return `sha256.${createHash("sha256").update(token).digest("hex")}`;
}

/**
 * State baru menyimpan hash: cocokkan `leaseKey(presented)`.
 * State lama yang masih plaintext: cocokkan kesamaan langsung (bukan hash yang disalin dari state).
 */
export function leaseMatches(stored: string, presented: string | undefined): boolean {
  if (stored.length === 0 || presented === undefined || presented.length === 0) return false;
  const candidate = stored.startsWith("sha256.") ? leaseKey(presented) : presented;
  const storedBuf = Buffer.from(stored, "utf8");
  const candidateBuf = Buffer.from(candidate, "utf8");
  if (storedBuf.length !== candidateBuf.length) return false;
  return timingSafeEqual(storedBuf, candidateBuf);
}

export function isEpicLease(task: LocalTask): boolean {
  return task.lease?.worktree?.kind === "epic";
}

/** Resolve a checkout only from a consistent, persisted epic lease and branch reservation. */
export function epicLeaseCheckout(task: LocalTask, repo: string) {
  const lease = task.lease;
  const tree = lease?.worktree;
  if (tree?.kind !== "epic") return undefined;
  const path = tree.worktree_path;
  const branch = task.branch;
  const taskBranch = epicTaskBranch(task.epicId, task.id);
  const integrationBranch = epicIntegrationBranch(task.epicId);
  if (
    lease?.repo !== repo ||
    tree.epic_id !== task.epicId ||
    tree.integration_branch !== integrationBranch ||
    !path ||
    !isAbsolute(path) ||
    !branch?.worktree_path ||
    !isAbsolute(branch.worktree_path) ||
    !samePath(path, branch.worktree_path) ||
    branch.repo !== repo ||
    (branch.name !== taskBranch &&
      (!branch.name.startsWith(`${taskBranch}-r`) ||
        !/^[1-9]\d*$/.test(branch.name.slice(taskBranch.length + 2))))
  ) {
    fail("worktree_changed", "Epic lease and checkout reservation do not match.");
  }
  return { path, branch: branch.name, integrationBranch };
}

export function claimable(task: LocalTask): boolean {
  return task.status === "TODO" || task.status === "REVISION_REQUESTED";
}

export function advance(task: LocalTask, event: TaskEvent): void {
  const status = nextStatus(task.status, event);
  if (!status)
    fail("invalid_transition", `Aksi ${event} tidak berlaku untuk status ${task.status}.`);
  task.status = status;
}

export function endLease(task: LocalTask) {
  delete task.lease;
  if (!task.handoff) delete task.branch;
}

export function returnClaim(task: LocalTask): "TODO" | "REVISION_REQUESTED" {
  endLease(task);
  task.status = task.handoff ? "REVISION_REQUESTED" : "TODO";
  return task.status;
}

/** Absolute worktree path recorded for the task's lease/branch, if any. */
export function recordedWorktreePath(task: LocalTask): string | undefined {
  const path = task.lease?.worktree?.worktree_path ?? task.branch?.worktree_path;
  return path && isAbsolute(path) ? path : undefined;
}

/**
 * Why an IN_PROGRESS lease counts as dead: expired, or the recorded absolute worktree path is
 * gone. Empty array = live lease. Never reads or exposes the lease token/hash.
 */
export function staleLeaseReasons(
  task: LocalTask,
  nowMs: number,
  pathExists: (path: string) => boolean = existsSync,
): StaleLeaseReason[] {
  const lease = task.lease;
  if (!lease) return [];
  const reasons: StaleLeaseReason[] = [];
  if (Date.parse(lease.expiresAt) <= nowMs) reasons.push("lease_expired");
  const path = recordedWorktreePath(task);
  if (path && !pathExists(path)) reasons.push("worktree_missing");
  return reasons;
}
