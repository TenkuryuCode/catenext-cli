import type { Command } from "commander";
import { requireRoot } from "../cli/handlers/planning-context.js";
import { readConfig, stateFilePath } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { unlinkWithRetry } from "../core/fs-retry.js";
import { toPosix } from "../core/paths.js";
import {
  describeLockOwner,
  type InspectLockOptions,
  inspectLock,
  type LockInspection,
} from "../db/lock.js";
import { type ApprovalTty, assertHumanTty, currentApprovalTty, friendly } from "./shared.js";

export interface UnlockDeps {
  tty: ApprovalTty;
  out: (line: string) => void;
  inspect?: InspectLockOptions;
  remove?: (path: string) => Promise<void>;
}

export type UnlockResult = "removed" | "no_lock" | "declined";

function refuse(code: string, message: string): never {
  throw new LocalServiceError(code, message);
}

const sameOwner = (a: LockInspection, b: LockInspection) =>
  a.state === "held" && b.state === "held" && a.pid === b.pid && a.startedAt === b.startedAt;

/**
 * Human-terminal-only manual lock removal. Never removes a lock whose owner is alive and
 * verified; the owner is re-checked right before removal.
 */
export async function runUnlock(lockPath: string, deps: UnlockDeps): Promise<UnlockResult> {
  assertHumanTty(deps.tty);
  const { out } = deps;
  const shown = toPosix(lockPath);
  const first = await inspectLock(lockPath, deps.inspect);
  if (first.state === "missing") {
    out(`No state lock at ${shown}.`);
    return "no_lock";
  }
  if (first.state === "unsafe") {
    refuse(
      "lock_not_removable",
      `${shown} is not a regular readable lock file; Catenext will not remove it. Inspect it manually.`,
    );
  }
  out(`State lock: ${shown}`);
  out(`Owner: ${describeLockOwner(first)}`);
  if (first.state === "held" && first.identity === "verified") {
    refuse(
      "lock_owner_alive",
      "The lock owner is running and verified. Wait for it to finish; the lock was not removed.",
    );
  }
  if (first.state === "held" && first.identity === "unverifiable") {
    out(
      "Warning: the owner process is alive but cannot be verified. Removing the lock while it writes can corrupt state.",
    );
  }
  const answer = await deps.tty.ask("Remove this lock? [y/N] ");
  if (!/^(y|yes)$/i.test(answer.trim())) {
    out("Lock not removed.");
    return "declined";
  }
  const again = await inspectLock(lockPath, deps.inspect);
  if (again.state === "missing") {
    out("The lock disappeared; nothing to remove.");
    return "no_lock";
  }
  if (again.state === "unsafe") {
    refuse("lock_not_removable", "The lock changed; it was not removed.");
  }
  if (again.state === "held" && again.identity === "verified") {
    refuse("lock_owner_alive", "The lock owner is running and verified; the lock was not removed.");
  }
  if (first.state === "held" ? !sameOwner(first, again) : again.state !== "corrupt") {
    refuse("lock_changed", "The lock changed while waiting for confirmation; it was not removed.");
  }
  await (deps.remove ?? unlinkWithRetry)(lockPath);
  out("Lock removed.");
  return "removed";
}

export function registerUnlockCommand(program: Command) {
  program
    .command("unlock")
    .description(
      "Remove a stuck state lock after showing its owner; human terminal only, never removes a live verified owner",
    )
    .action(() =>
      friendly(async () => {
        const root = await requireRoot(true);
        const lockPath = `${stateFilePath(root, await readConfig(root))}.lock`;
        await runUnlock(lockPath, { tty: currentApprovalTty(), out: (l) => console.log(l) });
      }),
    );
}
