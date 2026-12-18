import { createHash } from "node:crypto";
import {
  constants,
  copyFile,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { ConfigError, isMissingFile } from "../core/config.js";
import { rmWithRetry } from "../core/fs-retry.js";
import { isWithinRoot } from "../workspace/index.js";

/**
 * Pre-write snapshots of project files that `sync`/`init`/`remove` overwrite or delete.
 * Many of those files (`.claude/`, AGENTS.md, CATENEXT.md) are git-ignored, so git cannot
 * bring them back; `catenext restore <id>` can.
 */
export const BACKUPS_DIR = join(".catenext", "backups");
const MANIFEST = "manifest.json";
/** Older snapshots beyond this count are pruned after each new one. */
export const BACKUP_KEEP = 20;
const FILES_DIR = "files";
/** e.g. `20261202T101530123Z` or `20261202T101530123Z-2` on a same-millisecond collision. */
export const BACKUP_ID_RE = /^\d{8}T\d{9}Z(?:-\d{1,3})?$/;

export interface BackupManifest {
  version: 1;
  id: string;
  created_at: string;
  /** Files that existed and were overwritten or deleted; a copy is kept under `files/`. */
  files: { path: string; sha256: string }[];
  /** Files that did not exist before; restore leaves them in place. */
  created: string[];
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const backupRoot = (root: string) => resolve(root, BACKUPS_DIR);

function newBackupId(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, "");
}

/**
 * Copy every existing file in `overwrite` (already validated repo targets) into a fresh
 * `.catenext/backups/<id>/`. Byte-exact (`copyFile`), private (0700 dirs). Returns the id,
 * or `null` when nothing on disk would be overwritten.
 */
export async function snapshotFiles(
  root: string,
  overwrite: readonly { path: string; target: string }[],
  created: readonly string[],
  now: Date = new Date(),
): Promise<string | null> {
  if (overwrite.length === 0) return null;
  const base = backupRoot(root);
  await mkdir(base, { recursive: true, mode: 0o700 });
  // Self-ignoring folder: copies of git-ignored stubs must not land in git by accident.
  await writeFile(join(base, ".gitignore"), "*\n", { flag: "wx" }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  });
  const stem = newBackupId(now);
  let id = stem;
  for (let n = 1; ; n += 1) {
    try {
      await mkdir(join(base, id), { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST" || n > 99) throw error;
      id = `${stem}-${n + 1}`;
    }
  }
  const dir = join(base, id);
  try {
    const files: BackupManifest["files"] = [];
    for (const { path, target } of overwrite) {
      const copy = join(dir, FILES_DIR, path);
      await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
      await copyFile(target, copy, constants.COPYFILE_EXCL);
      files.push({ path: path.split("\\").join("/"), sha256: sha256(await readFile(copy)) });
    }
    const manifest: BackupManifest = {
      version: 1,
      id,
      created_at: now.toISOString(),
      files,
      created: created.map((p) => p.split("\\").join("/")),
    };
    await writeFile(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    await discardBackup(root, id).catch(() => undefined);
    throw error;
  }
  for (const stale of (await listBackups(root)).slice(BACKUP_KEEP)) {
    await discardBackup(root, stale).catch(() => undefined);
  }
  return id;
}

/** Remove a backup created for a write that was rolled back. */
export async function discardBackup(root: string, id: string): Promise<void> {
  if (!BACKUP_ID_RE.test(id)) return;
  await rmWithRetry(join(backupRoot(root), id), { recursive: true, force: true });
}

/** Backup ids, newest first. */
export async function listBackups(root: string): Promise<string[]> {
  try {
    const entries = await readdir(backupRoot(root), { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && BACKUP_ID_RE.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}

export async function hasBackup(root: string, id: string): Promise<boolean> {
  if (!BACKUP_ID_RE.test(id)) return false;
  try {
    await readFile(join(backupRoot(root), id, MANIFEST));
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function isSafeBackupRelPath(filePath: unknown): filePath is string {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  if (filePath.includes("\0") || filePath.includes("\\")) return false;
  if (isAbsolute(filePath) || posix.isAbsolute(filePath) || win32.isAbsolute(filePath)) {
    return false;
  }
  return filePath.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

async function assertNoSymlinkDir(
  dirPath: string,
  realParent: string,
  id: string,
): Promise<string> {
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ConfigError(`Backup ${id} memuat symlink atau direktori tidak valid.`);
  }
  const real = await realpath(dirPath);
  if (!isWithinRoot(realParent, real)) {
    throw new ConfigError(`Backup ${id} keluar dari direktori backup.`);
  }
  return real;
}

async function readRegularFileNoFollow(
  filePath: string,
  realParent: string,
  id: string,
): Promise<Buffer> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ConfigError(`Backup ${id} memuat symlink atau file tidak valid.`);
  }
  const real = await realpath(filePath);
  if (!isWithinRoot(realParent, real)) {
    throw new ConfigError(`Backup ${id} keluar dari direktori backup.`);
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new ConfigError(`Backup ${id} memuat symlink tidak diizinkan.`);
    }
    throw error;
  }
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      throw new ConfigError(`Backup ${id} memuat file tidak valid.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function throwMissingBackup(root: string, id: string): Promise<never> {
  const known = await listBackups(root);
  throw new ConfigError(
    `Backup ${id} tidak ditemukan di ${BACKUPS_DIR}.${known.length ? ` Tersedia: ${known.slice(0, 10).join(", ")}` : ""}`,
  );
}

/**
 * Read a backup and verify every copy against its recorded hash. Returns the exact
 * original contents keyed by repo-relative path.
 */
export async function loadBackup(
  root: string,
  id: string,
): Promise<{ manifest: BackupManifest; contents: Map<string, Buffer> }> {
  if (!BACKUP_ID_RE.test(id)) throw new ConfigError(`ID backup tidak valid: ${id}`);
  const base = backupRoot(root);
  const dir = resolve(base, id);
  const manifestPath = resolve(dir, MANIFEST);
  let realDir: string;
  let rawManifest: Buffer;
  try {
    const baseStat = await lstat(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new ConfigError(`Direktori backup ${BACKUPS_DIR} tidak valid.`);
    }
    const realBase = await realpath(base);
    realDir = await assertNoSymlinkDir(dir, realBase, id);
    rawManifest = await readRegularFileNoFollow(manifestPath, realDir, id);
  } catch (error) {
    if (isMissingFile(error)) await throwMissingBackup(root, id);
    throw error;
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(rawManifest.toString("utf8")) as BackupManifest;
  } catch {
    throw new ConfigError(`Manifest backup ${id} rusak.`);
  }
  if (manifest?.version !== 1 || !Array.isArray(manifest.files)) {
    throw new ConfigError(`Manifest backup ${id} tidak dikenali.`);
  }
  const contents = new Map<string, Buffer>();
  if (manifest.files.length === 0) return { manifest, contents };
  const filesDir = resolve(dir, FILES_DIR);
  let realFilesDir: string | null = null;
  for (const { path, sha256: expected } of manifest.files) {
    if (!isSafeBackupRelPath(path)) {
      throw new ConfigError(`Manifest backup ${id} memuat path tidak valid: ${String(path)}`);
    }
    if (realFilesDir === null) {
      realFilesDir = await assertNoSymlinkDir(filesDir, realDir, id);
    }
    const segments = path.split("/");
    let cur = filesDir;
    let curReal = realFilesDir;
    for (const seg of segments.slice(0, -1)) {
      cur = resolve(cur, seg);
      curReal = await assertNoSymlinkDir(cur, curReal, id);
    }
    const targetPath = resolve(cur, segments[segments.length - 1] as string);
    const data = await readRegularFileNoFollow(targetPath, curReal, id);
    if (sha256(data) !== expected) {
      throw new ConfigError(`Salinan ${path} di backup ${id} tidak cocok dengan hash manifest.`);
    }
    contents.set(path, data);
  }
  return { manifest, contents };
}
