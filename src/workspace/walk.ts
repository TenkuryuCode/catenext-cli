import { type Dirent, lstatSync, realpathSync, type Stats } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

export const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const MAX_GITIGNORE_BYTES = 64 * 1024;
const MAX_WALK_DEPTH = 64;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".catenext",
  "dist",
  "build",
  ".turbo",
  "coverage",
  "__pycache__",
  ".next",
  "target",
  ".venv",
  "venv",
  ".nuxt",
  "out",
]);

import { type GitignoreRule, isGitignored, parseGitignore } from "./gitignore.js";

export type WalkedFile = {
  full: string;
  rel: string;
  ext: string;
  size: number;
  mtimeMs: number;
};

export type WalkWorkspaceOptions = {
  extensions?: ReadonlySet<string>;
  skipDirs?: ReadonlySet<string>;
  skipDotEntries?: boolean;
  maxFileBytes?: number;
  honorGitignore?: boolean;
  /**
   * Absolute directories to skip entirely (matched against both the joined and the realpath
   * spelling of each visited directory), e.g. nested workspace roots owned by another target.
   */
  excludeAbsDirs?: readonly string[];
};

export function isWithinRoot(realRoot: string, candidateRealPath: string): boolean {
  const rel = relative(realRoot, candidateRealPath);
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

export async function readBoundedUtf8File(
  filePath: string,
  realRoot: string,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
): Promise<string | null> {
  if (!Number.isFinite(maxFileBytes) || maxFileBytes <= 0) {
    return null;
  }
  let lst: Stats;
  try {
    lst = await lstat(filePath);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxFileBytes) {
    return null;
  }
  let realFile: string;
  try {
    realFile = await realpath(filePath);
  } catch {
    return null;
  }
  if (!isWithinRoot(realRoot, realFile)) {
    return null;
  }
  try {
    const buf = await readFile(realFile);
    if (buf.byteLength > maxFileBytes || buf.includes(0)) {
      return null;
    }
    return utf8Decoder.decode(buf);
  } catch {
    return null;
  }
}

export function isSafeRegularFileSync(realRoot: string, filePath: string): boolean {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const realFile = realpathSync(filePath);
    return isWithinRoot(realRoot, realFile);
  } catch {
    return false;
  }
}

export async function walkWorkspaceFiles(
  root: string,
  options: WalkWorkspaceOptions = {},
): Promise<{ realRoot: string; files: WalkedFile[] }> {
  const extensions = options.extensions;
  const skipDirs = options.skipDirs ?? DEFAULT_SKIP_DIRS;
  const skipDotEntries = options.skipDotEntries ?? false;
  const rawMaxFileBytes = options.maxFileBytes;
  const maxFileBytes =
    rawMaxFileBytes === undefined
      ? DEFAULT_MAX_FILE_BYTES
      : Number.isFinite(rawMaxFileBytes)
        ? Math.floor(rawMaxFileBytes)
        : DEFAULT_MAX_FILE_BYTES;
  const honorGitignore = options.honorGitignore ?? true;
  const excludedDirs = new Set((options.excludeAbsDirs ?? []).map((dir) => resolve(dir)));

  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { realRoot: root, files: [] };
  }

  if (maxFileBytes <= 0) {
    return { realRoot, files: [] };
  }

  const visitedDirs = new Set<string>([realRoot]);
  const files: WalkedFile[] = [];

  async function visit(
    dir: string,
    relDir: string,
    inheritedRules: GitignoreRule[],
    depth: number,
  ): Promise<void> {
    if (depth >= MAX_WALK_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    let activeRules = inheritedRules;
    if (honorGitignore) {
      const gitignorePath = join(dir, ".gitignore");
      const rawIgnore = await readBoundedUtf8File(gitignorePath, realRoot, MAX_GITIGNORE_BYTES);
      if (rawIgnore !== null) {
        const parsed = parseGitignore(rawIgnore, relDir);
        if (parsed.length > 0) {
          activeRules = [...inheritedRules, ...parsed];
        }
      }
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (skipDotEntries && entry.name.startsWith(".")) continue;
      if (skipDirs.has(entry.name)) continue;

      const full = join(dir, entry.name);
      let lst: Stats;
      try {
        lst = await lstat(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

      if (lst.isDirectory()) {
        if (honorGitignore && isGitignored(rel, true, activeRules)) {
          continue;
        }
        if (excludedDirs.has(full)) continue;
        let realChildDir: string;
        try {
          realChildDir = await realpath(full);
        } catch {
          continue;
        }
        if (excludedDirs.has(realChildDir)) continue;
        if (!isWithinRoot(realRoot, realChildDir) || visitedDirs.has(realChildDir)) {
          continue;
        }
        visitedDirs.add(realChildDir);
        await visit(full, rel, activeRules, depth + 1);
        continue;
      }

      if (!lst.isFile()) continue;
      if (lst.size > maxFileBytes) continue;
      if (honorGitignore && isGitignored(rel, false, activeRules)) continue;

      const ext = extname(entry.name).toLowerCase();
      if (extensions && !extensions.has(ext)) continue;

      let realFile: string;
      try {
        realFile = await realpath(full);
      } catch {
        continue;
      }
      if (!isWithinRoot(realRoot, realFile)) continue;

      files.push({
        full,
        rel,
        ext,
        size: lst.size,
        mtimeMs: Math.floor(lst.mtimeMs),
      });
    }
  }

  await visit(realRoot, "", [], 0);
  return { realRoot, files };
}
