import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { DEFAULT_SKIP_DIRS, isWithinRoot } from "../../workspace/index.js";
import { readBoundedSafeFileSync, safeRealpathSync, toRelInsideRoot } from "./shared.js";

export type WorkspacePackageEntry = {
  name: string;
  dir: string;
  exports?: unknown;
  main?: string;
  module?: string;
  types?: string;
};

function globSegmentToRegex(segment: string): RegExp {
  let src = "^";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] ?? "";
    if (ch === "*") src += "[^/]*";
    else if (ch === "?") src += "[^/]";
    else if (/[.*+?^${}()|[\]\\]/.test(ch)) src += `\\${ch}`;
    else src += ch;
  }
  src += "$";
  return new RegExp(src);
}

function workspaceGlobToRegex(pattern: string): RegExp | null {
  const clean = pattern
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "");
  if (!clean) return null;
  const segments = clean.split("/").filter(Boolean);
  let src = "^";
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] ?? "";
    if (seg === "**") {
      if (i === 0 && segments.length === 1) src += ".*";
      else if (i === 0) src += "(?:.+/)?";
      else src += "(?:/.*)?";
      continue;
    }
    if (i > 0 && segments[i - 1] !== "**") src += "/";
    src += globSegmentToRegex(seg).source.slice(1, -1);
  }
  src += "$";
  try {
    return new RegExp(src);
  } catch {
    return null;
  }
}

function readWorkspacePatterns(realRoot: string): { includes: string[]; excludes: RegExp[] } {
  const includes: string[] = [];
  const excludes: RegExp[] = [];
  const pushPattern = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("!")) {
      const re = workspaceGlobToRegex(trimmed.slice(1));
      if (re) excludes.push(re);
    } else {
      includes.push(trimmed);
    }
  };

  const pnpmWsRaw = readBoundedSafeFileSync(realRoot, join(realRoot, "pnpm-workspace.yaml"));
  if (pnpmWsRaw !== null) {
    try {
      const parsed = parseYaml(pnpmWsRaw) as { packages?: unknown } | null;
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.packages)) {
        for (const item of parsed.packages) {
          if (typeof item === "string") pushPattern(item);
        }
      }
    } catch {
      // Ignore malformed pnpm-workspace.yaml
    }
  }

  const rootPkgRaw = readBoundedSafeFileSync(realRoot, join(realRoot, "package.json"));
  if (rootPkgRaw !== null) {
    try {
      const parsed = JSON.parse(rootPkgRaw) as { workspaces?: unknown };
      const ws = parsed.workspaces;
      const wsList = Array.isArray(ws)
        ? ws
        : ws && typeof ws === "object" && Array.isArray((ws as { packages?: unknown }).packages)
          ? (ws as { packages: unknown[] }).packages
          : [];
      for (const item of wsList) {
        if (typeof item === "string") pushPattern(item);
      }
    } catch {
      // Ignore malformed root package.json
    }
  }

  for (const fallback of ["apps/*", "packages/*"]) {
    if (!includes.includes(fallback)) includes.push(fallback);
  }
  return { includes, excludes };
}

function parsePackageJsonEntry(pkgDir: string, realRoot: string): WorkspacePackageEntry | null {
  const raw = readBoundedSafeFileSync(realRoot, join(pkgDir, "package.json"));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as {
      name?: unknown;
      exports?: unknown;
      main?: unknown;
      module?: unknown;
      types?: unknown;
      typings?: unknown;
    };
    if (typeof parsed.name !== "string" || !parsed.name.trim()) return null;
    return {
      name: parsed.name.trim(),
      dir: pkgDir,
      ...(parsed.exports !== undefined ? { exports: parsed.exports } : {}),
      ...(typeof parsed.main === "string" ? { main: parsed.main } : {}),
      ...(typeof parsed.module === "string" ? { module: parsed.module } : {}),
      ...(typeof parsed.types === "string"
        ? { types: parsed.types }
        : typeof parsed.typings === "string"
          ? { types: parsed.typings }
          : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Discovers workspace package entries from `pnpm-workspace.yaml`, `package.json`, and `apps/*`/`packages/*`.
 */
export function loadWorkspacePackages(root: string): WorkspacePackageEntry[] {
  const realRoot = safeRealpathSync(resolve(root));
  const { includes, excludes } = readWorkspacePatterns(realRoot);
  const candidateDirs = new Set<string>();
  const isExcluded = (relDir: string): boolean => excludes.some((re) => re.test(relDir));

  for (const pattern of includes) {
    const clean = pattern
      .replaceAll("\\", "/")
      .replace(/^\.\//, "")
      .replace(/^\/+|\/+$/g, "");
    if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) continue;
    const segments = clean.split("/").filter(Boolean);
    if (segments.length === 0) continue;

    const visitedGlobStates = new Set<string>();
    const expandSegments = (
      currentDir: string,
      segs: readonly string[],
      idx: number,
      depth: number,
    ): void => {
      if (depth > 8) return;
      if (idx >= segs.length) {
        const rel = toRelInsideRoot(realRoot, currentDir);
        if (rel && !isExcluded(rel)) candidateDirs.add(currentDir);
        return;
      }
      const stateKey = `${currentDir}\0${idx}`;
      if (visitedGlobStates.has(stateKey)) return;
      visitedGlobStates.add(stateKey);

      const seg = segs[idx] ?? "";
      if (!seg || seg === ".") {
        expandSegments(currentDir, segs, idx + 1, depth);
        return;
      }
      if (seg === "..") return;

      const visitChild = (child: string, nextIdx: number) => {
        try {
          const lst = lstatSync(child);
          if (lst.isSymbolicLink() || !lst.isDirectory()) return;
          const realChild = realpathSync(child);
          if (!isWithinRoot(realRoot, realChild)) return;
          expandSegments(realChild, segs, nextIdx, depth + 1);
        } catch {
          // Ignore unreadable dirs
        }
      };

      if (seg === "**") {
        expandSegments(currentDir, segs, idx + 1, depth);
        let entries: Dirent[];
        try {
          entries = readdirSync(currentDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          if (entry.name.startsWith(".") || DEFAULT_SKIP_DIRS.has(entry.name)) continue;
          visitChild(join(currentDir, entry.name), idx);
        }
        return;
      }

      if (!seg.includes("*") && !seg.includes("?")) {
        visitChild(join(currentDir, seg), idx + 1);
        return;
      }

      const segRe = globSegmentToRegex(seg);
      let entries: Dirent[];
      try {
        entries = readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith(".") || DEFAULT_SKIP_DIRS.has(entry.name)) continue;
        if (!segRe.test(entry.name)) continue;
        visitChild(join(currentDir, entry.name), idx + 1);
      }
    };

    expandSegments(realRoot, segments, 0, 0);
  }

  const packages: WorkspacePackageEntry[] = [];
  const seenNames = new Set<string>();
  for (const dir of [...candidateDirs].sort()) {
    const pkg = parsePackageJsonEntry(dir, realRoot);
    if (!pkg || seenNames.has(pkg.name)) continue;
    seenNames.add(pkg.name);
    packages.push(pkg);
  }
  const rootPkg = parsePackageJsonEntry(realRoot, realRoot);
  if (rootPkg && !seenNames.has(rootPkg.name)) packages.push(rootPkg);
  return packages.sort((a, b) => b.name.length - a.name.length);
}
