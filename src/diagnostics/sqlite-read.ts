import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMissingFile } from "../core/config.js";

export const SQLITE_MAGIC = "SQLite format 3\0";
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

export async function statIfPresent(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

export function plainFile(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1;
}

export async function openRegular(path: string, expected: Stats): Promise<FileHandle> {
  if (!plainFile(expected)) throw new Error("Expected a regular, unlinked file");
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!plainFile(stat) || stat.ino !== expected.ino || stat.dev !== expected.dev) {
      throw new Error("File changed while opening");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function hasJournalSidecars(file: string): Promise<boolean> {
  const entries = await Promise.all(
    ["-wal", "-shm", "-journal", ".lock"].map((suffix) => statIfPresent(file + suffix)),
  );
  return entries.some(Boolean);
}

export async function sqliteHeaderValid(state: string): Promise<boolean> {
  try {
    const handle = await open(state, "r");
    try {
      const header = Buffer.alloc(16);
      const { bytesRead } = await handle.read(header, 0, 16, 0);
      return bytesRead === 16 && header.toString("ascii", 0, 16) === SQLITE_MAGIC;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

export function supportsDeserialize(db: DatabaseSync): db is DatabaseSync & {
  deserialize(snapshot: Uint8Array): void;
} {
  return "deserialize" in db && typeof db.deserialize === "function";
}

export type SnapshotReadResult =
  | { ok: true; snapshot: Buffer }
  | { ok: false; reason: "busy" | "too_large" | "error" };

/**
 * Read a journal-free SQLite file into an in-memory buffer without opening it in SQLite.
 * Normalizes WAL header bytes on the in-memory copy so `sqlite3_deserialize` can open it.
 */
export async function readJournalFreeSnapshot(
  file: string,
  handle: FileHandle,
): Promise<SnapshotReadResult> {
  try {
    const before = await handle.stat({ bigint: true });
    if (await hasJournalSidecars(file)) return { ok: false, reason: "busy" };
    if (before.size > MAX_SNAPSHOT_BYTES) return { ok: false, reason: "too_large" };

    const snapshot = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < snapshot.length; ) {
      const { bytesRead } = await handle.read(snapshot, offset, snapshot.length - offset, offset);
      if (!bytesRead) return { ok: false, reason: "busy" };
      offset += bytesRead;
    }

    if (await hasJournalSidecars(file)) return { ok: false, reason: "busy" };
    const after = await handle.stat({ bigint: true });
    const current = await lstat(file, { bigint: true });
    if (
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size ||
      current.ino !== after.ino ||
      current.dev !== after.dev
    ) {
      return { ok: false, reason: "busy" };
    }

    // sqlite3_deserialize requires rollback format. Change only the journal-free copy.
    if (snapshot[18] === 2 && snapshot[19] === 2) {
      snapshot[18] = 1;
      snapshot[19] = 1;
    }
    return { ok: true, snapshot };
  } catch {
    return { ok: false, reason: "error" };
  }
}

export function withDeserializedSnapshot<T>(
  snapshot: Buffer,
  fn: (db: DatabaseSync) => T,
): { ok: true; value: T } | { ok: false; reason: "unsupported" | "error" } {
  const db = new DatabaseSync(":memory:");
  try {
    if (!supportsDeserialize(db)) return { ok: false, reason: "unsupported" };
    db.deserialize(snapshot);
    return { ok: true, value: fn(db) };
  } catch {
    return { ok: false, reason: "error" };
  } finally {
    db.close();
  }
}

export async function withTempSnapshot<T>(
  snapshot: Buffer,
  fn: (db: DatabaseSync) => T,
): Promise<T | null> {
  const dir = await mkdtemp(join(tmpdir(), "catenext-sqlite-"));
  try {
    const file = join(dir, "snapshot.db");
    await writeFile(file, snapshot, { mode: 0o600 });
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Read from a journal-free SQLite file via in-memory deserialize (with a temp-file fallback on
 * Node runtimes without `DatabaseSync.deserialize`). Never opens the live SQLite path (avoids
 * creating -shm during doctor/verify).
 */
export async function readSqliteSnapshot<T>(
  state: string,
  fn: (db: DatabaseSync) => T,
): Promise<T | null> {
  try {
    const stat = await statIfPresent(state);
    if (!stat || !plainFile(stat)) return null;
    const handle = await openRegular(state, stat);
    try {
      const read = await readJournalFreeSnapshot(state, handle);
      if (!read.ok) return null;
      const res = withDeserializedSnapshot(read.snapshot, fn);
      if (res.ok) return res.value;
      if (res.reason === "unsupported") return await withTempSnapshot(read.snapshot, fn);
      return null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
