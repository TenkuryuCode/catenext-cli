import { type FileHandle, lstat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  describeLockOwner,
  type InspectLockOptions,
  inspectLock,
  lockNextStep,
} from "../db/lock.js";
import {
  describeBroadPrincipals,
  inspectWin32Acl,
  type StateAclKind,
  type StatePermissionOptions,
  win32AclRemediation,
} from "../db/open.js";
import {
  openRegular,
  plainFile,
  readJournalFreeSnapshot,
  SQLITE_MAGIC,
  statIfPresent,
  withDeserializedSnapshot,
} from "../diagnostics/sqlite-read.js";
import { type Finding, finding } from "./format.js";

export const LOCK_AGE_MS = 30_000;

async function checkLock(path: string, options: InspectLockOptions = {}): Promise<Finding> {
  const id = "sqlite.lock";
  try {
    const insp = await inspectLock(path, options);
    if (insp.state === "missing") return { id, status: "ok", message: "No state lock." };
    if (insp.state !== "held") {
      return {
        id,
        status: "warning",
        message: `Unrecognized state lock (${describeLockOwner(insp)}). Confirm no Catenext process is using it before manual recovery.`,
      };
    }
    const owner = describeLockOwner(insp);
    if (insp.identity === "not_running") {
      return {
        id,
        status: "warning",
        message: `Stale state lock: ${owner}. Normal CLI writes recover it; or run \`catenext unlock\` in your own terminal.`,
      };
    }
    return insp.ageMs >= LOCK_AGE_MS
      ? {
          id,
          status: "warning",
          message: `State lock is old: ${owner}. ${lockNextStep(insp)}`,
        }
      : { id, status: "ok", message: `State lock held: ${owner}.` };
  } catch {
    return {
      id,
      status: "warning",
      message:
        "Cannot inspect state lock. Check access and confirm no Catenext process is using it.",
    };
  }
}

/** Never open the original in SQLite: a read-only WAL connection can still write SHM. */
async function checkIntegrity(file: string, handle: FileHandle): Promise<Finding> {
  const id = "sqlite.integrity";
  const read = await readJournalFreeSnapshot(file, handle);
  if (!read.ok) {
    if (read.reason === "too_large") {
      return {
        id,
        status: "skipped",
        message:
          "State exceeds doctor’s 64 MiB snapshot limit. Run SQLite integrity_check on a consistent backup.",
      };
    }
    if (read.reason === "busy") {
      return {
        id,
        status: "skipped",
        message:
          "State has a journal or lock, or changed during inspection. Close Catenext clients and retry after their journals are checkpointed; do not remove sidecars manually.",
      };
    }
    return {
      id,
      status: "skipped",
      message:
        "Could not read a stable SQLite snapshot. Check state access or validate a consistent backup.",
    };
  }

  const res = withDeserializedSnapshot(
    read.snapshot,
    (db) => db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok",
  );
  if (!res.ok) {
    if (res.reason === "unsupported") {
      return finding(
        id,
        "skipped",
        "This Node version cannot open an in-memory SQLite snapshot. Upgrade Node or run SQLite integrity_check on a consistent backup.",
      );
    }
    return finding(
      id,
      "error",
      "SQLite could not check the snapshot. Preserve state and validate a backup.",
    );
  }
  return res.value
    ? finding(id, "ok", "SQLite integrity check passed on a journal-free snapshot.")
    : finding(
        id,
        "error",
        "SQLite integrity check failed. Preserve state and restore from a known-good backup.",
      );
}

/**
 * win32 stand-in for the 0600 check (read-only; doctor never rewrites ACLs). Broad access is a
 * warning with the exact icacls command; an icacls failure is a warning, never an error.
 */
function checkWin32Acl(target: string, kind: StateAclKind, perm: StatePermissionOptions): Finding {
  const id = kind === "file" ? "sqlite.permissions" : "sqlite.dir_permissions";
  const what = kind === "file" ? "SQLite state file" : "SQLite state directory";
  const report = inspectWin32Acl(target, kind, perm.aclProbe);
  if (report.status === "ok") {
    return finding(
      id,
      "ok",
      `${what} ACL is limited to the current user, SYSTEM and Administrators.`,
    );
  }
  if (report.status === "broad") {
    return finding(
      id,
      "warning",
      `${what} ACL also grants ${describeBroadPrincipals(report.principals)}. Restrict it (cmd.exe): ${win32AclRemediation(target, kind, report.user)}`,
    );
  }
  return finding(
    id,
    "warning",
    `Could not inspect the ${what} ACL with icacls. Check it manually: icacls "${target}"`,
  );
}

export interface CheckSqliteOptions extends StatePermissionOptions {
  /** Injectable lock-owner probes (tests): process identity, clock, liveness. */
  lock?: InspectLockOptions;
}

export async function checkSqlite(
  file: string,
  fix: boolean,
  options: CheckSqliteOptions = {},
): Promise<Finding[]> {
  const win32 = (options.platform ?? process.platform) === "win32";
  const checks: Finding[] = [await checkLock(`${file}.lock`, options.lock)];
  try {
    const stat = await statIfPresent(file);
    if (!stat)
      return [
        ...checks,
        {
          id: "sqlite.file",
          status: "skipped",
          message: "No SQLite state yet. Initialize the project or verify state_file.",
        },
      ];
    const handle = await openRegular(file, stat);
    try {
      const bytes = Buffer.alloc(100);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== bytes.length || bytes.toString("ascii", 0, 16) !== SQLITE_MAGIC) {
        return [
          ...checks,
          {
            id: "sqlite.file",
            status: "error",
            message: "Invalid SQLite header. Verify state_file and preserve the file for recovery.",
          },
        ];
      }
      const mode = bytes[18] === 2 && bytes[19] === 2;
      checks.push({
        id: "sqlite.wal",
        status: mode ? "ok" : "warning",
        message: mode
          ? "SQLite header declares WAL mode."
          : "SQLite header does not declare WAL mode. Normal Catenext writes enable WAL.",
      });
      const id = "sqlite.permissions";
      const modeOk = (stat.mode & 0o7777) === 0o600;
      if (win32) {
        checks.push(checkWin32Acl(file, "file", options));
        checks.push(checkWin32Acl(dirname(file), "directory", options));
      } else if (modeOk) {
        checks.push({
          id,
          status: "ok",
          message: "SQLite state file permissions are private or not applicable on this platform.",
        });
      } else if (fix && stat.uid === process.getuid?.() && (stat.mode & 0o600) === 0o600) {
        try {
          const current = await handle.stat();
          const named = await lstat(file);
          if (
            !plainFile(current) ||
            !plainFile(named) ||
            current.uid !== stat.uid ||
            (current.mode & 0o600) !== 0o600 ||
            named.dev !== current.dev ||
            named.ino !== current.ino
          )
            throw new Error("State file changed");
          await handle.chmod(0o600);
          checks.push({
            id,
            status: "fixed",
            message: "Set owned SQLite state file mode to 0600.",
          });
        } catch {
          checks.push({
            id,
            status: "error",
            message:
              "Could not safely set SQLite mode to 0600. Verify the state path and ownership.",
          });
        }
      } else {
        checks.push({
          id,
          status: "error",
          message:
            "SQLite state file mode must be 0600. Doctor --fix only removes extra access on an owned file; ask the owner to repair other modes.",
        });
      }
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sidecar = await statIfPresent(file + suffix);
        if (sidecar && (!plainFile(sidecar) || (!win32 && (sidecar.mode & 0o7777) !== 0o600))) {
          checks.push({
            id: "sqlite.sidecar_permissions",
            status: "error",
            message: `Unsafe SQLite ${suffix.slice(1)} sidecar type or mode. Close Catenext clients and check the sidecar; doctor does not modify it.`,
          });
        }
      }
      // Avoid persisting a snapshot of state with unsafe permissions outside the project.
      if (!checks.some((check) => check.status === "error"))
        checks.push(await checkIntegrity(file, handle));
      else
        checks.push({
          id: "sqlite.integrity",
          status: "skipped",
          message: "Resolve SQLite file permission errors before running integrity checks.",
        });
    } finally {
      await handle.close();
    }
  } catch {
    checks.push({
      id: "sqlite.file",
      status: "error",
      message:
        "Cannot inspect state. Verify access and use a regular SQLite file, not a link or special file.",
    });
  }
  return checks;
}
