import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, type Stats } from "node:fs";
import { lstat, mkdtemp, readFile, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { type Win32Exec, win32PowerShellPath } from "../commands/approval-host.js";
import { LocalServiceError } from "../core/errors.js";
import { rmWithRetry, unlinkWithRetry, withFsRetry } from "../core/fs-retry.js";
import { toPosix } from "../core/paths.js";
import { dbHasProjects, getSchemaVersion, legacyStateJsonPath } from "./migrate.js";
import { openDatabaseAt } from "./open.js";
import { SCHEMA_VERSION } from "./schema.js";

export const DEFAULT_LOCK_TIMEOUT_MS = process.platform === "win32" ? 15_000 : 5000;
export const DEFAULT_STALE_LOCK_MS = 30_000;
const CORRUPT_LOCK_GRACE_MS = 500;

export interface LockMetadata {
  pid: number;
  startedAt: string;
  /** Owner process start identity (Linux: /proc starttime ticks; win32: CIM CreationDate; else `ps lstart`); absent in legacy locks. */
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

/** Hard cap for the single-PID CIM probe; a slower probe counts as a failure (lock kept). */
export const WIN32_PROBE_TIMEOUT_MS = 2000;
/** How long a probe result (success or failure) is reused for the same PID. */
const WIN32_PROBE_CACHE_MS = 10_000;
/** A lock younger than this (by its own startedAt) cannot be a crashed owner's PID reuse. */
const FRESH_LOCK_GRACE_MS = 1000;

const win32LockExec: Win32Exec = (file, args) =>
  spawnSync(file, [...args], {
    encoding: "utf8",
    timeout: WIN32_PROBE_TIMEOUT_MS,
    windowsHide: true,
    shell: false,
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });

/**
 * PowerShell script for ONE process. `pid` must be a positive safe integer and is formatted by
 * us (never a raw string), so nothing untrusted reaches the script. Prints the CreationDate as
 * FILETIME UTC (decimal), or nothing when the PID has no row.
 */
export function win32PidQueryScript(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new RangeError("invalid pid");
  return [
    "$ErrorActionPreference='Stop'",
    `$p=Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=${pid.toString(10)}" -Property ProcessId,CreationDate`,
    "if ($p -and $p.CreationDate) { [Console]::Out.Write($p.CreationDate.ToFileTimeUtc()) }",
  ].join("; ");
}

/** Arguments for the single-PID query (`-EncodedCommand` avoids any command-line quoting). */
export function win32PidQueryArgs(pid: number): string[] {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(win32PidQueryScript(pid), "utf16le").toString("base64"),
  ];
}

const win32ProbeCache = new Map<number, { at: number; info: ProcessInfo | null }>();

/** Test hook: forget cached win32 probe results. */
export function clearWin32ProbeCache(): void {
  win32ProbeCache.clear();
}

function probeWin32Pid(pid: number, exec: Win32Exec, env: NodeJS.ProcessEnv): ProcessInfo | null {
  const file = win32PowerShellPath(env);
  if (!file || !Number.isSafeInteger(pid) || pid <= 0) return null;
  let res: ReturnType<Win32Exec>;
  try {
    res = exec(file, win32PidQueryArgs(pid));
  } catch {
    return null;
  }
  if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
  const started = res.stdout.replace(/^﻿/, "").trim();
  if (!/^\d{1,20}$/.test(started)) return null;
  return { start: `win:${started}`, cmd: null };
}

/**
 * win32 owner identity: the CreationDate (FILETIME) of exactly one PID via a CIM query filtered
 * on that PID (no full process table; no shell; absolute powershell.exe; <= 2 s). Results,
 * including failures, are cached per PID for a short time so lock waiters do not respawn
 * PowerShell on every poll. Null when unreadable/timed out or the PID has no row/start, so callers
 * keep the PID-liveness rule and never steal a live lock on a probe failure.
 */
export function win32ProcessInfo(
  pid: number,
  exec: Win32Exec = win32LockExec,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): ProcessInfo | null {
  const cached = win32ProbeCache.get(pid);
  if (cached && now - cached.at >= 0 && now - cached.at < WIN32_PROBE_CACHE_MS) {
    return cached.info;
  }
  const info = probeWin32Pid(pid, exec, env);
  win32ProbeCache.set(pid, { at: now, info });
  return info;
}

export const defaultProcessInfo: ProcessInfoFn = (pid) => {
  if (process.platform === "win32") {
    if (process.env.CATENEXT_TEST_SKIP_WIN32_PROBES === "1") return null;
    return win32ProcessInfo(pid);
  }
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
  // A lock created moments ago by a live PID is simply contended, not a reused PID: skip the
  // (possibly slow) identity probe while merely waiting on a fresh lock.
  const createdAt = Date.parse(parsed.startedAt);
  const fresh =
    Number.isFinite(createdAt) && now - createdAt >= 0 && now - createdAt < FRESH_LOCK_GRACE_MS;
  if (!fresh && (parsed.procStart || parsed.procCmd)) {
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

/** Owner identity status shown to humans (never used to steal a lock from a live owner). */
export type LockIdentity = "verified" | "unverifiable" | "not_running";

export type LockInspection =
  | { state: "missing" }
  /** Not a regular single-link file, too large, or unreadable: never touched automatically. */
  | { state: "unsafe" }
  /** Regular file whose content is not valid lock metadata. */
  | { state: "corrupt" }
  | {
      state: "held";
      pid: number;
      startedAt: string;
      /** Milliseconds since `startedAt` (0 when the clock is behind). */
      ageMs: number;
      identity: LockIdentity;
      /** True when the PID is alive but belongs to a different process than the recorded owner. */
      pidReused: boolean;
    };

export interface InspectLockOptions {
  processInfo?: ProcessInfoFn;
  now?: number;
  isAlive?: (pid: number) => boolean;
}

/**
 * Read-only lock inspection. identity: `not_running` when the PID is gone or was reused by another
 * process; `verified` when the recorded start/command identity was compared and matches;
 * `unverifiable` when the PID is alive but identity cannot be confirmed (legacy lock, probe failure).
 */
export async function inspectLock(
  lockPath: string,
  options: InspectLockOptions = {},
): Promise<LockInspection> {
  let st: Stats;
  try {
    st = await lstat(lockPath);
  } catch (error) {
    return hasCode(error, "ENOENT") ? { state: "missing" } : { state: "unsafe" };
  }
  if (!st.isFile() || st.nlink !== 1 || st.size > 4096) return { state: "unsafe" };
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    return hasCode(error, "ENOENT") ? { state: "missing" } : { state: "unsafe" };
  }
  const meta = parseLockMetadata(raw);
  if (!meta || meta.pid > 0x7fffffff || !Number.isFinite(Date.parse(meta.startedAt))) {
    return { state: "corrupt" };
  }
  const now = options.now ?? Date.now();
  const ageMs = Math.max(0, now - Date.parse(meta.startedAt));
  const base = { state: "held", pid: meta.pid, startedAt: meta.startedAt, ageMs } as const;
  if (!(options.isAlive ?? isPidAlive)(meta.pid)) {
    return { ...base, identity: "not_running", pidReused: false };
  }
  let identity: LockIdentity = "unverifiable";
  if (meta.procStart || meta.procCmd) {
    const current = (options.processInfo ?? defaultProcessInfo)(meta.pid);
    if (current) {
      const startMismatch =
        meta.procStart !== undefined && current.start !== null && current.start !== meta.procStart;
      const cmdMismatch =
        meta.procCmd !== undefined && current.cmd !== null && current.cmd !== meta.procCmd;
      if (startMismatch || cmdMismatch)
        return { ...base, identity: "not_running", pidReused: true };
      const startOk = meta.procStart !== undefined && current.start === meta.procStart;
      const cmdOk = meta.procCmd !== undefined && current.cmd === meta.procCmd;
      if (startOk || cmdOk) identity = "verified";
    }
  }
  return { ...base, identity, pidReused: false };
}

export function formatLockAge(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

const IDENTITY_TEXT: Record<LockIdentity, string> = {
  verified: "owner alive and verified",
  unverifiable: "owner alive but unverifiable",
  not_running: "owner not running",
};

/** One-line owner description shared by the state_busy error, doctor and `catenext unlock`. */
export function describeLockOwner(insp: LockInspection): string {
  if (insp.state === "missing") return "no lock file";
  if (insp.state === "unsafe") return "lock is not a regular readable file";
  if (insp.state === "corrupt") return "lock content is unreadable (no owner recorded)";
  const status = insp.pidReused
    ? "owner not running (PID reused by another process)"
    : IDENTITY_TEXT[insp.identity];
  return `PID ${insp.pid}, held for ${formatLockAge(insp.ageMs)}, ${status}`;
}

/** Safe next step for a held lock. */
export function lockNextStep(insp: LockInspection): string {
  if (insp.state === "held" && insp.identity === "verified") {
    return "The owner is running: wait for it to finish. Do not remove the lock while it is in use.";
  }
  return "If you are sure no Catenext process is using this state, run `catenext unlock` in your own terminal.";
}

async function tryCreateLockFile(lockPath: string, payload: string): Promise<boolean> {
  try {
    await withFsRetry(() =>
      writeFile(lockPath, payload, { encoding: "utf8", flag: "wx", mode: 0o600 }),
    );
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  }
}

async function tryAcquireRecoveryLock(
  recoveryLockPath: string,
  staleLockMs: number,
  processInfo: ProcessInfoFn,
): Promise<LockMetadata | null> {
  const info = currentProcInfo(processInfo);
  const meta: LockMetadata = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ...(info.start ? { procStart: info.start } : {}),
    ...(info.cmd ? { procCmd: info.cmd } : {}),
  };
  const payload = JSON.stringify(meta);
  if (await tryCreateLockFile(recoveryLockPath, payload)) return meta;
  let st: Stats;
  try {
    st = await withFsRetry(() => lstat(recoveryLockPath));
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return (await tryCreateLockFile(recoveryLockPath, payload)) ? meta : null;
    }
    return null;
  }
  if (!st.isFile() || st.nlink !== 1) return null;
  let raw: string;
  try {
    raw = await withFsRetry(() => readFile(recoveryLockPath, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return (await tryCreateLockFile(recoveryLockPath, payload)) ? meta : null;
    }
    return null;
  }
  if (!isLockContentStale(raw, st.mtimeMs, staleLockMs, processInfo)) return null;
  try {
    await unlinkWithRetry(recoveryLockPath);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) return null;
  }
  return (await tryCreateLockFile(recoveryLockPath, payload)) ? meta : null;
}

async function tryRecoverStaleLock(
  lockPath: string,
  staleLockMs: number,
  processInfo: ProcessInfoFn,
): Promise<boolean> {
  let st: Stats;
  try {
    st = await withFsRetry(() => lstat(lockPath));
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
    raw = await withFsRetry(() => readFile(lockPath, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return true;
    throw error;
  }

  if (!isLockContentStale(raw, st.mtimeMs, staleLockMs, processInfo)) return false;

  const recoveryLockPath = `${lockPath}.recover`;
  const recoveryOwner = await tryAcquireRecoveryLock(recoveryLockPath, staleLockMs, processInfo);
  if (!recoveryOwner) return false;

  try {
    let currentSt: Stats;
    try {
      currentSt = await withFsRetry(() => lstat(lockPath));
    } catch (error) {
      if (hasCode(error, "ENOENT")) return true;
      throw error;
    }
    if (currentSt.isSymbolicLink() || !currentSt.isFile() || currentSt.nlink !== 1) {
      throw new LocalServiceError(
        "invalid_state_file",
        "Use a regular lock file, not a symlink or hardlink.",
      );
    }
    if (currentSt.dev !== st.dev || currentSt.ino !== st.ino) {
      return false;
    }
    let currentRaw: string;
    try {
      currentRaw = await withFsRetry(() => readFile(lockPath, "utf8"));
    } catch (error) {
      if (hasCode(error, "ENOENT")) return true;
      throw error;
    }
    if (currentRaw !== raw) return false;
    if (!isLockContentStale(currentRaw, currentSt.mtimeMs, staleLockMs, processInfo)) {
      return false;
    }
    try {
      await unlinkWithRetry(lockPath);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
    return true;
  } finally {
    await releaseLock(recoveryLockPath, recoveryOwner);
  }
}

export async function acquireLock(
  lockPath: string,
  lockTimeoutMs: number,
  staleLockMs: number,
  processInfo: ProcessInfoFn = defaultProcessInfo,
): Promise<LockMetadata> {
  const info = currentProcInfo(processInfo);
  const start = performance.now();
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
      let detail = "";
      try {
        const insp = await inspectLock(lockPath, { processInfo });
        detail = ` Lock owner: ${describeLockOwner(insp)}. Run \`catenext doctor\` for details. ${lockNextStep(insp)}`;
      } catch {
        detail =
          " Run `catenext doctor` for details, then `catenext unlock` if no process uses this state.";
      }
      throw new LocalServiceError(
        "state_busy",
        `Catenext state is locked (${toPosix(lockPath)}).${detail}`,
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
    await unlinkWithRetry(lockPath);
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
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {
      /* ignore rollback failure so the original error propagates */
    }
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

/**
 * Run a read against a migrated copy of an older (but supported) database. The live file is only
 * opened read-only: its schema, main file and WAL stay exactly as they were, so a preview or a
 * read-only command never locks out older CLIs. The copy lives in a private temp directory.
 */
export async function queryMigratedCopy<T>(
  file: string,
  run: (db: DatabaseSync) => Promise<T> | T,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "catenext-read-"));
  const copy = join(dir, "state.sqlite");
  try {
    let source: DatabaseSync | undefined;
    try {
      source = openDatabaseAt(file, { readOnly: true });
      // VACUUM INTO works on a read-only connection and gives a consistent snapshot incl. WAL.
      source.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
    } finally {
      source?.close();
    }
    // Migrating the private copy is not an upgrade the user has to hear about.
    const db = openDatabaseAt(copy, { onMigrated: () => undefined });
    try {
      return await run(db);
    } finally {
      db.close();
    }
  } finally {
    await rmWithRetry(dir, { recursive: true, force: true }).catch(() => undefined);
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
