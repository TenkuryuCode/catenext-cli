import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { type PathOptions, samePath } from "./paths.js";

/**
 * Resolve external tools (git, rg) to absolute paths from PATH so a binary planted in a worktree
 * or registered root can never run. Windows CreateProcess searches the current directory before
 * PATH and honours PATHEXT (`git.cmd` would also run through cmd.exe), so callers must spawn the
 * absolute path returned here via `execFile` with `shell: false`.
 *
 * Rules: empty and relative PATH entries are skipped; entries equal to the process cwd, the
 * spawn cwd, or any extra excluded root are skipped (compared with `samePath`); on win32 only
 * `<name>.exe` is accepted, never `.cmd`/`.bat`/`.com`/extension-less.
 */
export interface ResolveBinOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Directory the child will run in; never used as a search location. */
  cwd?: string;
  /** Additional directories (repo roots, worktrees) that must never supply a binary. */
  exclude?: readonly string[];
  /** Process cwd override (default `process.cwd()`); always excluded. */
  processCwd?: string;
  /** True when `p` is an executable regular file. Injectable for tests. */
  isExecutable?: (p: string, platform: NodeJS.Platform) => boolean;
  /** Canonicalizer forwarded to `samePath` (tests on a foreign platform). */
  realpath?: PathOptions["realpath"];
  /** Bypass the per-process candidate cache. */
  noCache?: boolean;
}

/** Error shaped like a spawn ENOENT so existing `code === "ENOENT"` handling keeps working. */
export class BinaryNotFoundError extends Error {
  readonly code = "ENOENT";
  constructor(readonly binary: string) {
    super(`${binary} tidak ditemukan di PATH (direktori kerja/repo tidak dipakai).`);
    this.name = "BinaryNotFoundError";
  }
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function defaultIsExecutable(p: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (platform !== "win32") accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== "win32") return env.PATH ?? "";
  // Windows env names are case-insensitive (`Path` is common); first match wins like the OS.
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  return key ? (env[key] ?? "") : "";
}

function isAbsoluteEntry(entry: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    // Require a drive root (`C:\`) or UNC (`\\server\share`); `C:foo` and `\foo` depend on cwd.
    return /^[A-Za-z]:[\\/]/.test(entry) || /^[\\/]{2}[^\\/]/.test(entry);
  }
  return path.posix.isAbsolute(entry);
}

/** Absolute PATH directories in order, with empty, relative, and quoted forms normalized. */
export function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const delimiter = platform === "win32" ? ";" : ":";
  const out: string[] = [];
  for (const raw of pathValue(env, platform).split(delimiter)) {
    let entry = raw.trim();
    if (platform === "win32" && entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
      entry = entry.slice(1, -1).trim();
    }
    if (!entry || !isAbsoluteEntry(entry, platform)) continue;
    out.push(entry);
  }
  return out;
}

const cache = new Map<string, string[]>();

/** Test hook: drop cached PATH lookups. */
export function clearBinCache(): void {
  cache.clear();
}

function candidates(name: string, options: ResolveBinOptions, platform: NodeJS.Platform) {
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const key = `${platform}\0${name}\0${pathValue(env, platform)}`;
  const cached = options.noCache || options.isExecutable ? undefined : cache.get(key);
  if (cached) return cached;
  const api = platform === "win32" ? path.win32 : path.posix;
  const file = platform === "win32" ? `${name}.exe` : name;
  const found: string[] = [];
  for (const dir of pathEntries(env, platform)) {
    const full = api.join(dir, file);
    if (isExecutable(full, platform)) found.push(full);
  }
  if (!options.noCache && !options.isExecutable) cache.set(key, found);
  return found;
}

/** Absolute path to `name` from PATH, or `null` when no safe candidate exists. */
export function resolveBin(name: string, options: ResolveBinOptions = {}): string | null {
  if (!SAFE_NAME.test(name)) throw new Error(`Nama binary tidak valid: ${name}`);
  const platform = options.platform ?? process.platform;
  const api = platform === "win32" ? path.win32 : path.posix;
  const pathOpts: PathOptions = {
    platform,
    ...(options.realpath ? { realpath: options.realpath } : {}),
  };
  const excluded = [
    options.processCwd ?? process.cwd(),
    ...(options.cwd ? [options.cwd] : []),
    ...(options.exclude ?? []),
  ];
  for (const full of candidates(name, options, platform)) {
    const dir = api.dirname(full);
    if (excluded.some((ex) => samePath(dir, ex, pathOpts))) continue;
    return full;
  }
  return null;
}

/** Like `resolveBin`, but throws `BinaryNotFoundError` (code `ENOENT`) when nothing safe exists. */
export function requireBin(name: string, options: ResolveBinOptions = {}): string {
  const found = resolveBin(name, options);
  if (!found) throw new BinaryNotFoundError(name);
  return found;
}
