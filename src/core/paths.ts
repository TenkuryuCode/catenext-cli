import { realpathSync } from "node:fs";
import path from "node:path";

/** Injectable platform behaviour so win32 rules can be tested on any host (ADR-A). */
export interface PathOptions {
  platform?: NodeJS.Platform;
  /** Canonicalizer (default `realpathSync.native` when platform matches the host). Throws when missing. */
  realpath?: (p: string) => string;
}

function apiFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** Strip Win32 extended-length / UNC prefixes so keys compare across Node vs Git forms. */
export function stripWin32Namespace(input: string): string {
  if (/^\\\\\?\\UNC\\/i.test(input)) return `\\\\${input.slice(8)}`;
  if (/^\\\\\?\\/i.test(input)) return input.slice(4);
  if (/^\/\/\?\/UNC\//i.test(input)) return `//${input.slice(8)}`;
  if (/^\/\/\?\//i.test(input)) return input.slice(4);
  return input;
}

/** Convert any separators to `/` (win32 backslashes included, regardless of host). */
export function toPosix(input: string): string {
  return input.replaceAll("\\", "/");
}

/**
 * Canonical comparison key. win32: namespace-stripped, separator-normalized, case-folded,
 * and canonicalized via realpath (so 8.3 short names match long names) when the path exists.
 */
export function pathKey(input: string, options: PathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const api = apiFor(platform);
  let cleaned = stripWin32Namespace(input.replace(/\r$/, ""));
  if (platform === "win32") cleaned = cleaned.replaceAll("/", "\\");
  const realpath =
    options.realpath ?? (platform === process.platform ? realpathSync.native : undefined);
  let resolved: string;
  try {
    resolved = realpath ? realpath(cleaned) : api.resolve(cleaned);
  } catch {
    resolved = api.resolve(cleaned);
  }
  resolved = stripWin32Namespace(api.resolve(resolved));
  return platform === "win32" ? resolved.replaceAll("/", "\\").toLowerCase() : resolved;
}

/** True when two paths name the same location under the platform's rules. */
export function samePath(a: string, b: string, options: PathOptions = {}): boolean {
  return pathKey(a, options) === pathKey(b, options);
}

/** True when `child` equals or is inside `parent` (keys compared; different drives are not within). */
export function isWithin(child: string, parent: string, options: PathOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  const api = apiFor(platform);
  const rel = api.relative(pathKey(parent, options), pathKey(child, options));
  if (api.isAbsolute(rel)) return false;
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${api.sep}`));
}

/** POSIX-separated relative path from `from` to `to` (no filesystem access, no case-fold). */
export function posixRelative(
  from: string,
  to: string,
  options: Pick<PathOptions, "platform"> = {},
): string {
  const api = apiFor(options.platform ?? process.platform);
  return toPosix(api.relative(from, to));
}

/** Comparison key for repo-relative POSIX paths (`./` stripped, case-folded on win32). */
export function relativeKey(input: string, options: Pick<PathOptions, "platform"> = {}): string {
  const platform = options.platform ?? process.platform;
  const posix = toPosix(input.trim())
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return platform === "win32" ? posix.toLowerCase() : posix;
}
