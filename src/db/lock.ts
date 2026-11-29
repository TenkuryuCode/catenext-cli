import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, type Stats } from "node:fs";
import { link, lstat, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { LocalServiceError } from "../core/errors.js";
import { dbHasProjects, getSchemaVersion, legacyStateJsonPath } from "./migrate.js";
import { openDatabaseAt } from "./open.js";
import { SCHEMA_VERSION } from "./schema.js";

export const DEFAULT_LOCK_TIMEOUT_MS = 5000;
export const DEFAULT_STALE_LOCK_MS = 30_000;
const CORRUPT_LOCK_GRACE_MS = 500;

export interface LockMetadata {
  pid: number;
  startedAt: string;
  /** Owner process start identity (Linux: /proc starttime ticks; else `ps lstart`); absent in legacy locks. */
  procStart?: string;
  /** Short hash of the owner process command line; absent in legacy locks / when unavailable. */
  procCmd?: string;
}

/** OS-reported identity of a process. Unknown parts are null (best effort). */
export interface ProcessInfo {
  start: string | null;
  cmd: string | null;
}

export type ProcessInfoFn = (pid: number) => ProcessInfo | null;

const UNKNOWN_INFO: ProcessInfo = { start: null, cmd: null };

function hashCmd(cmd: string): string {
  return createHash("sha256").update(cmd).digest("hex").slice(0, 16);
}

/**
 * Parse /proc/<pid>/stat and return field 22 (starttime, clock ticks since boot). The comm field
 * (2) is parenthesised and may contain spaces or parens, so split after the LAST ')'.
 */
export function parseProcStatStartTicks(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const rest = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // rest[0] is field 3 (state), so field 22 is rest[19].
  const ticks = rest[19];
  return ticks && /^\d+$/.test(ticks) ? ticks : null;
}

function psField(field: string, pid: number): string | null {
  try {
    const out = execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export const defaultProcessInfo: ProcessInfoFn = (pid) => {
  if (process.platform === "win32") return null;
  if (process.platform === "linux") {
    try {
      const ticks = parseProcStatStartTicks(readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (ticks) {
        let cmd: string | null = null;
        try {
          const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
          cmd = raw.length > 0 ? hashCmd(raw) : null;
        } catch {
          /* cmdline unreadable: start ticks alone still identify the process */
        }
        return { start: `ticks:${ticks}`, cmd };
      }
    } catch {
      /* fall through to ps */
    }
  }
  // macOS / other POSIX: lstart has 1s resolution, so also bind the command line.
  const start = psField("lstart", pid);
  const command = psField("command", pid);
  if (start === null && command === null) return null;
  return { start, cmd: command === null ? null : hashCmd(command) };
};

let ownInfo: ProcessInfo | null | undefined;
function currentProcInfo(fn: ProcessInfoFn): ProcessInfo {
  if (fn !== defaultProcessInfo) return fn(process.pid) ?? UNKNOWN_INFO;
  if (ownInfo === undefined) ownInfo = fn(process.pid);
  return ownInfo ?? UNKNOWN_INFO;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, "ESRCH");
  }
}

function parseLockMetadata(raw: string): LockMetadata | null {
  try {
    const val = JSON.parse(raw) as unknown;
    if (!val || typeof val !== "object" || Array.isArray(val)) return null;
    const candidate = val as {
      pid?: unknown;
      startedAt?: unknown;
      procStart?: unknown;
      procCmd?: unknown;
    };
    if (
      typeof candidate.pid === "number" &&
      Number.isInteger(candidate.pid) &&
      candidate.pid > 0 &&
      typeof candidate.startedAt === "string" &&
      candidate.startedAt.length > 0
    ) {
      return {
        pid: candidate.pid,
        startedAt: candidate.startedAt,
        ...(typeof candidate.procStart === "string" && candidate.procStart.length > 0
          ? { procStart: candidate.procStart }
          : {}),
        ...(typeof candidate.procCmd === "string" && candidate.procCmd.length > 0
          ? { procCmd: candidate.procCmd }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isLockContentStale(
  raw: string,
  fileMtimeMs: number,
  staleLockMs: number,
  processInfo: ProcessInfoFn,
): boolean {
  const now = Date.now();
  const parsed = parseLockMetadata(raw);
  if (!parsed) {
    return now - fileMtimeMs >= Math.min(staleLockMs, CORRUPT_LOCK_GRACE_MS);
  }
  // A lock with a live owner is never stolen, however old: nothing refreshes it while held, so
  // age says nothing about liveness. Only a dead owner PID makes a well-formed lock stale.
  if (!isPidAlive(parsed.pid)) return true;
  // PID reuse: a live PID whose start time or command differs from the recorded owner is a
  // different process (the command check covers same-second reuse where lstart ties). Legacy locks
  // (no identity fields) and unknown current values keep the PID-only rule.
  if (parsed.procStart || parsed.procCmd) {
    const current = processInfo(parsed.pid);
    if (current) {
      if (parsed.procStart && current.start !== null && current.start !== parsed.procStart) {
        return true;
      }
      if (parsed.procCmd && current.cmd !== null && current.cmd !== parsed.procCmd) return true;
    }
  }
  return false;
}

async function tryCreateLockFile(lockPath: string, payload: string): Promise<boolean> {
  try {
    await writeFile(lockPath, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  }
}

async function tryRecoverStaleLock(
  lockPath: string,
  staleLockMs: number,
  processInfo: ProcessInfoFn,
): Promise<boolean> {
  let st: Stats;
  try {
    st = await lstat(lockPath);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return true;
    throw error;
  }

  if (st.isSymbolicLink()) {
    throw new LocalServiceError("invalid_state_file", "Use a regular lock file, not a symlink.");
  }

  if (st.isDirectory()) {
    if (Date.now() - st.mtimeMs < staleLockMs) return false;
    try {
      await rmdir(lockPath);
      return true;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return true;
      if (hasCode(error, "ENOTEMPTY") || hasCode(error, "EEXIST")) return false;
      throw error;
    }
  }

  if (!st.isFile() || st.nlink !== 1) {
    throw new LocalServiceError(
      "invalid_state_file",
      "Use a regular lock file, not a symlink or hardlink.",
    );
  }

  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return true;
    throw error;
  }

  if (!isLockContentStale(raw, st.mtimeMs, staleLockMs, processInfo)) return false;

  const reapPath = `${lockPath}.reap.${process.pid}.${randomUUID()}`;
  try {
    await rename(lockPath, reapPath);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return true;
    throw error;
  }

  try {
    const reapedRaw = await readFile(reapPath, "utf8");
    const reapedStat = await lstat(reapPath);
    if (isLockContentStale(reapedRaw, reapedStat.mtimeMs, staleLockMs, processInfo)) {
      await rm(reapPath, { force: true });
      return true;
    }
    // Another process replaced the stale lock with a live one right before rename: restore it.
    try {
      await link(reapPath, lockPath);
    } catch {
      /* ignore if another process already recreated lockPath */
    }
    await rm(reapPath, { force: true });
    return false;
  } catch (error) {
    await rm(reapPath, { force: true });
    if (hasCode(error, "ENOENT")) return true;
    throw error;
  }
}

export async function acquireLock(
  lockPath: string,
  lockTimeoutMs: number,
  staleLockMs: number,
  processInfo: ProcessInfoFn = defaultProcessInfo,
): Promise<LockMetadata> {
  const start = performance.now();
  const info = currentProcInfo(processInfo);
  while (true) {
    const meta: LockMetadata = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      ...(info.start ? { procStart: info.start } : {}),
      ...(info.cmd ? { procCmd: info.cmd } : {}),
    };
    const created = await tryCreateLockFile(lockPath, JSON.stringify(meta));
    if (created) return meta;

    const recovered = await tryRecoverStaleLock(lockPath, staleLockMs, processInfo);
    if (recovered) continue;

    if (performance.now() - start >= lockTimeoutMs) {
      throw new LocalServiceError(
        "state_busy",
        `Catenext state is locked (${lockPath}). If no CLI/MCP process is using this DB, remove the lock file and retry.`,
      );
    }
    await delay(20 + Math.floor(Math.random() * 30));
  }
}

export async function releaseLock(lockPath: string, owner: LockMetadata): Promise<void> {
  try {
    const current = await readFile(lockPath, "utf8");
    const parsed = parseLockMetadata(current);
    if (!parsed || parsed.pid !== owner.pid || parsed.startedAt !== owner.startedAt) {
      return;
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    return;
  }
  try {
    await unlink(lockPath);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

export async function assertRegularFileOrMissing(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new LocalServiceError(
        "invalid_state_file",
        "Use a regular state file, not a directory, symlink, or hardlink.",
      );
    }
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

export function wrapOpenError(error: unknown): never {
  if (error instanceof LocalServiceError) throw error;
  throw new LocalServiceError(
    "corrupt_state",
    "Catenext SQLite state is corrupt or not a database. File was not modified; restore from backup.",
    error instanceof Error ? { cause: error.message } : undefined,
  );
}

export async function withFileLock<T>(
  lockPath: string,
  lockTimeoutMs: number,
  staleLockMs: number,
  run: () => Promise<T>,
  processInfo: ProcessInfoFn = defaultProcessInfo,
): Promise<T> {
  const owner = await acquireLock(lockPath, lockTimeoutMs, staleLockMs, processInfo);
  try {
    return await run();
  } finally {
    await releaseLock(lockPath, owner);
  }
}

export function runSqlTransaction(db: DatabaseSync, run: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    run();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Run reads inside one deferred transaction so every SELECT sees the same WAL snapshot
 * (no lock needed; a concurrent writer commit cannot land between two SELECTs).
 */
export async function runReadSnapshot<T>(
  db: DatabaseSync,
  run: (db: DatabaseSync) => Promise<T> | T,
): Promise<T> {
  db.exec("BEGIN DEFERRED");
  try {
    return await run(db);
  } finally {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* transaction already closed */
    }
  }
}

export async function withMemoryDb<T>(run: (db: DatabaseSync) => Promise<T> | T): Promise<T> {
  const mem = openDatabaseAt(":memory:");
  try {
    return await run(mem);
  } finally {
    mem.close();
  }
}

export async function queryReadOnlyFile<T>(
  file: string,
  run: (db: DatabaseSync) => Promise<T> | T,
): Promise<{ ok: true; value: T } | { ok: false }> {
  let db: DatabaseSync | undefined;
  let needsUpgrade = false;
  try {
    try {
      db = openDatabaseAt(file, { readOnly: true });
      const version = getSchemaVersion(db);
      if (version > SCHEMA_VERSION) {
        throw new LocalServiceError(
          "unsupported_schema",
          `Catenext SQLite schema version ${version} is newer than supported version ${SCHEMA_VERSION}. Upgrade Catenext CLI.`,
        );
      }
      if (
        version < SCHEMA_VERSION ||
        (!dbHasProjects(db) && existsSync(legacyStateJsonPath(file)))
      ) {
        needsUpgrade = true;
      }
    } catch (error) {
      wrapOpenError(error);
    }
    if (!needsUpgrade) return { ok: true, value: await runReadSnapshot(db, run) };
    return { ok: false };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }
}
