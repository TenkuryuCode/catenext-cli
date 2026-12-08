import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { isWithinRoot } from "./walk.js";

export type RegisteredRoot = {
  id: string;
  path: string;
  label?: string | null;
};

export type IndexedRootTarget = {
  rootId: string | null;
  absRoot: string;
  prefix: string;
  /**
   * Absolute directories (both resolved and realpath spellings) owned by another registered
   * root strictly nested inside this target. The walker skips them so each file is indexed
   * exactly once, under the most specific root.
   */
  excludeDirs: string[];
};

/** True when `child` is strictly inside `parent` (never equal, never a sibling or ancestor). */
export function isStrictlyInsideDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (!rel || isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

/** True when `candidate` equals or lies inside any of `dirs`. */
export function isInsideAnyDir(candidate: string, dirs: readonly string[]): boolean {
  for (const dir of dirs) {
    if (candidate === dir || isStrictlyInsideDir(dir, candidate)) return true;
  }
  return false;
}

type RootSpelling = { abs: string; real: string };

function nestedExcludesFor(index: number, roots: readonly RootSpelling[]): string[] {
  const self = roots[index];
  if (!self) return [];
  const out = new Set<string>();
  for (let i = 0; i < roots.length; i++) {
    if (i === index) continue;
    const other = roots[i];
    if (!other) continue;
    const nested =
      isStrictlyInsideDir(self.abs, other.abs) || isStrictlyInsideDir(self.real, other.real);
    if (!nested) continue;
    out.add(other.abs);
    out.add(other.real);
  }
  return [...out].sort();
}

/**
 * Sync variant for callers that only know root directories (freshness, micro reindex).
 * Returns, per rootId, the child-root directories the parent root must skip.
 */
export function computeNestedRootExcludesSync(
  rootDirs: ReadonlyArray<{ rootId: string | null; dir: string }>,
): Map<string | null, string[]> {
  const spellings: RootSpelling[] = rootDirs.map((r) => {
    const abs = resolve(r.dir);
    let real = abs;
    try {
      real = realpathSync(abs);
    } catch {
      // Keep resolved spelling for unavailable roots
    }
    return { abs, real };
  });
  const map = new Map<string | null, string[]>();
  rootDirs.forEach((r, i) => {
    map.set(r.rootId, nestedExcludesFor(i, spellings));
  });
  return map;
}

function sanitizePrefix(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "root";
}

export async function collectRootTargets(
  primaryRoot: string,
  extraRoots: RegisteredRoot[],
): Promise<IndexedRootTarget[]> {
  const absPrimary = resolve(primaryRoot);
  const targets: IndexedRootTarget[] = [
    { rootId: null, absRoot: absPrimary, prefix: "", excludeDirs: [] },
  ];
  const seenPaths = new Set<string>([absPrimary]);
  const usedPrefixes = new Set<string>();

  for (const ws of extraRoots) {
    const absWs = resolve(ws.path);
    if (seenPaths.has(absWs)) continue;
    let isDir = false;
    try {
      const st = await stat(absWs);
      isDir = st.isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    seenPaths.add(absWs);

    const base = sanitizePrefix(ws.label || basename(absWs) || ws.id.slice(0, 8));
    let prefix = `@${base}`;
    if (usedPrefixes.has(prefix)) {
      prefix = `@${base}-${ws.id.slice(0, 8)}`;
    }
    usedPrefixes.add(prefix);
    targets.push({ rootId: ws.id, absRoot: absWs, prefix, excludeDirs: [] });
  }

  const spellings: RootSpelling[] = [];
  for (const target of targets) {
    let real = target.absRoot;
    try {
      real = await realpath(target.absRoot);
    } catch {
      // Keep resolved spelling for unavailable roots
    }
    spellings.push({ abs: target.absRoot, real });
  }
  targets.forEach((target, i) => {
    target.excludeDirs = nestedExcludesFor(i, spellings);
  });

  return targets;
}

/**
 * Maps an indexed graph/search path (`@<prefix>/<rel>` for registered roots, plain `<rel>` for the
 * primary root) to an absolute physical path. Returns null for unknown prefixes, absolute inputs
 * or any path that would escape its root.
 */
export function resolveIndexedPath(
  indexedPath: string,
  targets: readonly IndexedRootTarget[],
): string | null {
  const normalized = indexedPath.replace(/\\/g, "/");
  if (!normalized || isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) return null;

  let target: IndexedRootTarget | undefined;
  let rel = normalized;
  if (normalized.startsWith("@")) {
    const slash = normalized.indexOf("/");
    const prefix = slash === -1 ? normalized : normalized.slice(0, slash);
    target = targets.find((t) => t.prefix === prefix);
    rel = slash === -1 ? "" : normalized.slice(slash + 1);
  } else {
    target = targets.find((t) => t.prefix === "");
  }
  if (!target) return null;

  const candidate = resolve(target.absRoot, rel);
  return isWithinRoot(target.absRoot, candidate) ? candidate : null;
}
