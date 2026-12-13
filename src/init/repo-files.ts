import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ConfigError, isMissingFile } from "../core/config.js";
import { renameWithRetry, unlinkWithRetry } from "../core/fs-retry.js";
import { discardBackup, loadBackup, snapshotFiles } from "./file-backups.js";

export interface FileEdit {
  path: string;
  before: string | null;
  after: string | null;
}

export async function repoTarget(root: string, path: string) {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (isAbsolute(path) || !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new ConfigError(`Path di luar repo tidak diizinkan: ${path}`);
  }
  let current = root;
  const segments = rel.split(sep);
  for (const [index, segment] of segments.entries()) {
    current = resolve(current, segment);
    try {
      const stat = await lstat(current);
      if (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
        throw new ConfigError(
          `Path bukan file/folder biasa di repo (symlink tidak diikuti): ${path}`,
        );
      }
      if (index === segments.length - 1) return { target, mode: stat.mode & 0o777 };
    } catch (error) {
      if (isMissingFile(error)) return { target, mode: undefined };
      throw error;
    }
  }
  return { target, mode: undefined };
}

const normalizeEol = (text: string | null): string | null =>
  text === null ? null : text.replace(/\r\n?/g, "\n");

/** EOL-insensitive equality: only for drift/staleness decisions, never for what gets written. */
function sameIgnoringEol(a: string | null, b: string | null): boolean {
  return normalizeEol(a) === normalizeEol(b);
}

export async function readRepoFile(root: string, path: string): Promise<string | null> {
  const { target } = await repoTarget(resolve(root), path);
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

/**
 * Preview file edits against current on-disk repo state without writing anything.
 * Useful for generating diff previews on `DRAFT` scaffold tasks before human approval.
 */
export async function planRepoEdits(
  root: string,
  files: ReadonlyArray<{ path: string; content: string | null }>,
): Promise<FileEdit[]> {
  const resolvedRoot = resolve(root);
  const edits: FileEdit[] = [];
  for (const file of files) {
    const before = await readRepoFile(resolvedRoot, file.path);
    if (!sameIgnoringEol(before, file.content)) {
      edits.push({ path: file.path, before, after: file.content });
    }
  }
  return edits;
}

/**
 * Apply the whole plan or nothing. Every changed file is first staged to a temp file (so a
 * failure there touches no target), then renamed into place; if a later rename or delete
 * fails, already-applied files are restored to their `before` content. Refuses stale plans
 * and paths that escape the project.
 */
export interface ApplyRepoEditsOptions {
  /** Snapshot files about to be overwritten/deleted to `.catenext/backups/<id>/` (default true). */
  backup?: boolean;
  /** Compare contents byte-for-byte instead of ignoring EOL differences (used by restore). */
  exact?: boolean;
}

export interface ApplyRepoEditsResult {
  /** Backup id for `catenext restore <id>`, or null when nothing existing was touched. */
  backup: string | null;
}

/**
 * One edit per file. Planners may agree on a file, but two different results mean that one would
 * silently overwrite the other, so nothing is written.
 */
function uniqueEdits(root: string, edits: readonly FileEdit[]): FileEdit[] {
  const byTarget = new Map<string, FileEdit>();
  for (const edit of edits) {
    const target = resolve(root, edit.path);
    const first = byTarget.get(target);
    if (!first) byTarget.set(target, edit);
    else if (first.before !== edit.before || first.after !== edit.after) {
      throw new ConfigError(
        `Rencana memuat dua perubahan berbeda untuk ${edit.path}. Tidak ada file yang diubah.`,
      );
    }
  }
  return [...byTarget.values()];
}

/** File system errors (permissions, full disk) are expected here: report them without a stack. */
function applyError(error: unknown, context: string): unknown {
  if (!(error instanceof Error) || !("code" in error) || error instanceof ConfigError) return error;
  return Object.assign(new ConfigError(`${context} (${error.message}).`), { cause: error });
}

export async function applyRepoEdits(
  root: string,
  edits: readonly FileEdit[],
  options: ApplyRepoEditsOptions = {},
): Promise<ApplyRepoEditsResult> {
  root = resolve(root);
  const same = options.exact ? (a: string | null, b: string | null) => a === b : sameIgnoringEol;
  const pending = uniqueEdits(root, edits).filter((edit) => !same(edit.before, edit.after));
  for (const edit of pending) {
    const onDisk = await readRepoFile(root, edit.path);
    if (!same(onDisk, edit.before)) {
      throw new ConfigError(
        `${edit.path} berubah setelah rencana dibuat. Jalankan perintah ulang.`,
      );
    }
  }
  let backup: string | null = null;
  if (options.backup !== false && pending.length > 0) {
    const overwrite: { path: string; target: string }[] = [];
    const created: string[] = [];
    for (const edit of pending) {
      if (edit.before === null) created.push(edit.path);
      else overwrite.push({ path: edit.path, target: (await repoTarget(root, edit.path)).target });
    }
    backup = await snapshotFiles(root, overwrite, created).catch((error: unknown) => {
      throw applyError(error, "Backup gagal dibuat; tidak ada file yang diubah");
    });
  }
  const staged: { edit: FileEdit; target: string; mode?: number; temp?: string }[] = [];
  const cleanup = () =>
    Promise.all(
      staged.map(({ temp }) =>
        temp
          ? unlinkWithRetry(temp).catch((error: unknown) => {
              if (!isMissingFile(error)) throw error;
            })
          : undefined,
      ),
    );
  const applied: typeof staged = [];
  try {
    for (const edit of pending) {
      const { target, mode } = await repoTarget(root, edit.path);
      const entry: (typeof staged)[number] = { edit, target, mode };
      staged.push(entry);
      if (edit.after === null) continue;
      await mkdir(dirname(target), { recursive: true });
      entry.temp = `${target}.${randomUUID()}.tmp`;
      await writeFile(entry.temp, edit.after, { flag: "wx", mode });
    }
    for (const entry of staged) {
      if (entry.edit.after === null) await unlinkWithRetry(entry.target);
      else if (entry.temp) {
        await renameWithRetry(entry.temp, entry.target);
        entry.temp = undefined;
      }
      applied.push(entry);
    }
  } catch (error) {
    // Roll back files already switched. A failed restore is reported, never swallowed: the
    // caller must be able to tell the user which files need manual attention.
    const failed: { path: string; error: unknown }[] = [];
    for (const entry of [...applied].reverse()) {
      try {
        await restore(entry);
      } catch (restoreError) {
        failed.push({ path: entry.edit.path, error: restoreError });
      }
    }
    await cleanup().catch(() => undefined);
    if (failed.length > 0) throw new RollbackError(error, failed);
    // Fully rolled back: the files are as they were, so the snapshot is redundant.
    if (backup) await discardBackup(root, backup).catch(() => undefined);
    throw applyError(error, "Perubahan gagal; semua file dikembalikan seperti semula");
  }
  await cleanup();
  return { backup };
}

export interface RestoreBackupResult {
  id: string;
  /** Files written back to their backed-up content. */
  restored: string[];
  /** Files that already matched the backup byte-for-byte. */
  unchanged: string[];
  /** Files the backed-up write created; left in place. */
  kept_created: string[];
  /** Snapshot of the pre-restore state (undo a restore with `catenext restore <id>`). */
  backup: string | null;
}

/** Put every file recorded in backup `id` back to its exact backed-up content. */
export async function restoreRepoBackup(root: string, id: string): Promise<RestoreBackupResult> {
  root = resolve(root);
  const { manifest, contents } = await loadBackup(root, id);
  const edits: FileEdit[] = [];
  const unchanged: string[] = [];
  for (const [path, data] of contents) {
    const after = data.toString("utf8");
    if (!Buffer.from(after, "utf8").equals(data)) {
      throw new ConfigError(`Salinan ${path} di backup ${id} bukan teks UTF-8; pulihkan manual.`);
    }
    const before = await readRepoFile(root, path);
    if (before === after) unchanged.push(path);
    else edits.push({ path, before, after });
  }
  const { backup } = await applyRepoEdits(root, edits, { exact: true });
  return {
    id,
    restored: edits.map((e) => e.path),
    unchanged,
    kept_created: manifest.created ?? [],
    backup,
  };
}

async function restore(entry: { edit: FileEdit; target: string; mode?: number }) {
  const { edit, target, mode } = entry;
  if (edit.before === null) {
    await unlinkWithRetry(target).catch((error: unknown) => {
      if (!isMissingFile(error)) throw error;
    });
    return;
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, edit.before, { mode });
}

/** Apply failed and restoring already-applied files also failed: `failedPaths` need manual attention. */
export class RollbackError extends ConfigError {
  readonly failedPaths: string[];
  readonly originalError: unknown;
  constructor(originalError: unknown, failed: { path: string; error: unknown }[]) {
    const reason = originalError instanceof Error ? originalError.message : String(originalError);
    super(
      `Perubahan gagal (${reason}) dan rollback tidak lengkap. Periksa file ini secara manual: ${failed
        .map((f) => f.path)
        .join(", ")}`,
    );
    this.name = "RollbackError";
    this.failedPaths = failed.map((f) => f.path);
    this.originalError = originalError;
    this.cause = failed[0]?.error;
  }
}
