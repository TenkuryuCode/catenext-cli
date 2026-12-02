import { createHash } from "node:crypto";
import { constants, copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ConfigError, isMissingFile } from "../core/config.js";
import { rmWithRetry } from "../core/fs-retry.js";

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

/**
 * Read a backup and verify every copy against its recorded hash. Returns the exact
 * original contents keyed by repo-relative path.
 */
export async function loadBackup(
  root: string,
  id: string,
): Promise<{ manifest: BackupManifest; contents: Map<string, Buffer> }> {
  if (!BACKUP_ID_RE.test(id)) throw new ConfigError(`ID backup tidak valid: ${id}`);
  if (!(await hasBackup(root, id))) {
    const known = await listBackups(root);
    throw new ConfigError(
      `Backup ${id} tidak ditemukan di ${BACKUPS_DIR}.${known.length ? ` Tersedia: ${known.slice(0, 10).join(", ")}` : ""}`,
    );
  }
  const dir = join(backupRoot(root), id);
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await readFile(join(dir, MANIFEST), "utf8")) as BackupManifest;
  } catch {
    throw new ConfigError(`Manifest backup ${id} rusak.`);
  }
  if (manifest?.version !== 1 || !Array.isArray(manifest.files)) {
    throw new ConfigError(`Manifest backup ${id} tidak dikenali.`);
  }
  const contents = new Map<string, Buffer>();
  for (const { path, sha256: expected } of manifest.files) {
    if (typeof path !== "string" || path.split("/").includes("..")) {
      throw new ConfigError(`Manifest backup ${id} memuat path tidak valid: ${String(path)}`);
    }
    const data = await readFile(join(dir, FILES_DIR, path));
    if (sha256(data) !== expected) {
      throw new ConfigError(`Salinan ${path} di backup ${id} tidak cocok dengan hash manifest.`);
    }
    contents.set(path, data);
  }
  return { manifest, contents };
}
