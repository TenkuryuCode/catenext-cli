import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ConfigError, isMissingFile } from "../core/config.js";
import { renameWithRetry, unlinkWithRetry } from "../core/fs-retry.js";

export interface FileEdit {
  path: string;
  before: string | null;
  after: string | null;
}

async function repoTarget(root: string, path: string) {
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
 * Apply the whole plan or nothing. Every changed file is first staged to a temp file (so a
 * failure there touches no target), then renamed into place; if a later rename or delete
 * fails, already-applied files are restored to their `before` content. Refuses stale plans
 * and paths that escape the project.
 */
export async function applyRepoEdits(root: string, edits: readonly FileEdit[]): Promise<void> {
  root = resolve(root);
  const pending = edits.filter((edit) => !sameIgnoringEol(edit.before, edit.after));
  for (const edit of pending) {
    const onDisk = await readRepoFile(root, edit.path);
    if (!sameIgnoringEol(onDisk, edit.before)) {
      throw new ConfigError(
        `${edit.path} berubah setelah rencana dibuat. Jalankan perintah ulang.`,
      );
    }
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
    throw error;
  }
  await cleanup();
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
