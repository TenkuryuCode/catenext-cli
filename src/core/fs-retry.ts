import type { RmOptions } from "node:fs";
import { rename, rm, unlink } from "node:fs/promises";

/**
 * Bounded retry for rename/rm/unlink on transient Windows locks (IDE, antivirus, indexer,
 * open SQLite handles). This is the single shared retry helper: do not add ad-hoc loops.
 *
 * Retried codes: EPERM, EBUSY, EACCES, ENOTEMPTY on win32; only EBUSY elsewhere.
 * Any other error (ENOENT, EEXIST, ...) is thrown immediately. After the last attempt the
 * last error is thrown unchanged.
 */
export const RETRYABLE_FS_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EBUSY",
  "EACCES",
  "ENOTEMPTY",
]);

/** 10 attempts total = 9 sleeps, ~1.03 s worst case. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [10, 20, 40, 80, 120, 160, 200, 200, 200];

export interface FsRetryOptions {
  /** Sleep between attempts; one entry per retry. Default {@link DEFAULT_RETRY_DELAYS_MS}. */
  delaysMs?: readonly number[];
  /** Injectable sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable platform (tests). Default `process.platform`. */
  platform?: NodeJS.Platform;
}

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export function isRetryableFsError(error: unknown, platform: NodeJS.Platform = process.platform) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code !== "string") return false;
  return platform === "win32" ? RETRYABLE_FS_CODES.has(code) : code === "EBUSY";
}

/** Run `op`, retrying transient lock errors with bounded backoff. */
export async function withFsRetry<T>(op: () => Promise<T>, options: FsRetryOptions = {}) {
  const delays = options.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (error) {
      if (attempt >= delays.length || !isRetryableFsError(error, options.platform)) throw error;
      await sleep(delays[attempt] ?? 0);
    }
  }
}

export const renameWithRetry = (from: string, to: string, options?: FsRetryOptions) =>
  withFsRetry(() => rename(from, to), options);

export const unlinkWithRetry = (path: string, options?: FsRetryOptions) =>
  withFsRetry(() => unlink(path), options);

export const rmWithRetry = (path: string, rmOptions?: RmOptions, options?: FsRetryOptions) =>
  withFsRetry(() => rm(path, rmOptions), options);
