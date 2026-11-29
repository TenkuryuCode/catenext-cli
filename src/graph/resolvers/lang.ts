import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  DEFAULT_MAX_FILE_BYTES,
  isSafeRegularFileSync,
  isWithinRoot,
} from "../../workspace/index.js";
import { fileExistsInScope, safeRealpathSync, toRelInsideRoot } from "./shared.js";

const MAX_GO_PACKAGE_FILES = 32;

export type ComposerPsr4Entry = {
  prefix: string;
  dirs: string[];
};

function parsePsr4Section(section: unknown, merged: Map<string, string[]>): void {
  if (!section || typeof section !== "object" || Array.isArray(section)) return;
  for (const [rawPrefix, rawDirs] of Object.entries(section)) {
    const trimmed = rawPrefix.replace(/^\\+/, "");
    const prefix = trimmed && !trimmed.endsWith("\\") ? `${trimmed}\\` : trimmed;
    const dirList = Array.isArray(rawDirs)
      ? rawDirs.filter((d): d is string => typeof d === "string")
      : typeof rawDirs === "string"
        ? [rawDirs]
        : [];
    if (dirList.length === 0) continue;
    const existing = merged.get(prefix) ?? [];
    for (const dir of dirList) {
      const cleanDir = dir.replaceAll("\\", "/").replace(/\/+$/, "");
      if (!existing.includes(cleanDir)) existing.push(cleanDir);
    }
    merged.set(prefix, existing);
  }
}

/**
 * Loads PHP PSR-4 autoload mappings from `composer.json` within `root`.
 */
export function loadComposerPsr4(root: string): ComposerPsr4Entry[] {
  const absRoot = resolve(root);
  const realRoot = safeRealpathSync(absRoot);
  const composerPath = join(absRoot, "composer.json");
  if (!isSafeRegularFileSync(realRoot, composerPath)) return [];
  try {
    const stat = lstatSync(composerPath);
    if (stat.size > DEFAULT_MAX_FILE_BYTES) return [];
    const raw = readFileSync(composerPath, "utf8");
    if (Buffer.byteLength(raw, "utf8") > DEFAULT_MAX_FILE_BYTES) return [];
    const parsed = JSON.parse(raw) as {
      autoload?: { "psr-4"?: unknown };
      "autoload-dev"?: { "psr-4"?: unknown };
    };
    const merged = new Map<string, string[]>();
    parsePsr4Section(parsed.autoload?.["psr-4"], merged);
    parsePsr4Section(parsed["autoload-dev"]?.["psr-4"], merged);
    return [...merged.entries()]
      .map(([prefix, dirs]) => ({ prefix, dirs }))
      .sort((a, b) => b.prefix.length - a.prefix.length);
  } catch {
    return [];
  }
}

export function resolvePhpPsr4Import(
  spec: string,
  absRoot: string,
  realRoot: string,
  psr4Entries: readonly ComposerPsr4Entry[],
  knownFiles?: ReadonlySet<string>,
): string | null {
  const cleanSpec = spec.replace(/^\\+/, "");
  if (!cleanSpec || psr4Entries.length === 0) return null;
  for (const entry of psr4Entries) {
    if (entry.prefix && !cleanSpec.startsWith(entry.prefix)) continue;
    const remainder = cleanSpec.slice(entry.prefix.length);
    if (!remainder) continue;
    const relClass = `${remainder.replaceAll("\\", "/")}.php`;
    for (const dir of entry.dirs) {
      const candidate = dir ? resolve(absRoot, dir, relClass) : resolve(absRoot, relClass);
      const rel = toRelInsideRoot(absRoot, candidate);
      if (!rel) continue;
      const exists = knownFiles ? knownFiles.has(rel) : isSafeRegularFileSync(realRoot, candidate);
      if (exists) return rel;
    }
  }
  return null;
}

/**
 * Loads the Go module path from `go.mod` within `root`, if present.
 */
export function loadGoModule(root: string): string | null {
  const absRoot = resolve(root);
  const realRoot = safeRealpathSync(absRoot);
  const goModPath = join(absRoot, "go.mod");
  if (!isSafeRegularFileSync(realRoot, goModPath)) return null;
  try {
    const stat = lstatSync(goModPath);
    if (stat.size > DEFAULT_MAX_FILE_BYTES) return null;
    const raw = readFileSync(goModPath, "utf8");
    if (Buffer.byteLength(raw, "utf8") > DEFAULT_MAX_FILE_BYTES) return null;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//")) continue;
      const match = line.match(/^module\s+(?:"([^"\s]+)"|`([^`\s]+)`|([^\s]+))/);
      if (!match) continue;
      const rawMod = match[1] ?? match[2] ?? match[3] ?? "";
      const mod = rawMod.replace(/\/\/.*$/, "").replace(/\/+$/, "");
      if (mod) return mod;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves a Go import specifier against `goModule` within `realRoot`.
 */
export function resolveGoImport(
  spec: string,
  absRoot: string,
  realRoot: string,
  goModule: string | null,
  knownFiles?: ReadonlySet<string>,
): string[] {
  if (!goModule) return [];
  if (spec !== goModule && !spec.startsWith(`${goModule}/`)) return [];
  const subDir = spec === goModule ? "" : spec.slice(goModule.length + 1);
  if (subDir.startsWith("/") || subDir.split("/").includes("..")) return [];

  if (knownFiles) {
    const prefix = subDir ? `${subDir}/` : "";
    const matches: string[] = [];
    for (const rel of knownFiles) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      if (!rest || rest.includes("/")) continue;
      if (!rest.endsWith(".go") || rest.endsWith("_test.go")) continue;
      matches.push(rel);
    }
    matches.sort();
    return matches.slice(0, MAX_GO_PACKAGE_FILES);
  }

  const targetDir = subDir ? resolve(absRoot, subDir) : absRoot;
  if (subDir && !toRelInsideRoot(absRoot, targetDir)) return [];
  let dirReal: string;
  try {
    const dirStat = lstatSync(targetDir);
    if (subDir && dirStat.isSymbolicLink()) return [];
    if (!dirStat.isDirectory()) return [];
    dirReal = realpathSync(targetDir);
  } catch {
    return [];
  }
  if (!isWithinRoot(realRoot, dirReal)) return [];

  let names: string[];
  try {
    names = readdirSync(targetDir);
  } catch {
    return [];
  }
  const matches: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".go") || name.endsWith("_test.go")) continue;
    const candidate = join(targetDir, name);
    if (!isSafeRegularFileSync(realRoot, candidate)) continue;
    const rel = toRelInsideRoot(absRoot, candidate);
    if (rel) matches.push(rel);
  }
  matches.sort();
  return matches.slice(0, MAX_GO_PACKAGE_FILES);
}

export function resolvePythonImport(
  fromFile: string,
  spec: string,
  absRoot: string,
  realRoot: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  const parts = spec.split(".").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === ".." || p.includes("/"))) {
    return null;
  }
  const modRel = parts.join("/");
  const baseDirs: string[] = [absRoot, join(absRoot, "src")];

  const absFrom = isAbsolute(fromFile) ? resolve(fromFile) : resolve(absRoot, fromFile);
  let cur = dirname(absFrom);
  while (cur !== absRoot && toRelInsideRoot(absRoot, cur) !== null) {
    if (
      isSafeRegularFileSync(realRoot, join(cur, "pyproject.toml")) ||
      isSafeRegularFileSync(realRoot, join(cur, "setup.py")) ||
      isSafeRegularFileSync(realRoot, join(cur, "setup.cfg"))
    ) {
      baseDirs.push(cur, join(cur, "src"));
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  for (const baseDir of baseDirs) {
    const modFile = resolve(baseDir, `${modRel}.py`);
    const modHit = fileExistsInScope(modFile, absRoot, realRoot, knownFiles);
    if (modHit) return modHit;

    const initFile = resolve(baseDir, modRel, "__init__.py");
    const initHit = fileExistsInScope(initFile, absRoot, realRoot, knownFiles);
    if (initHit) return initHit;
  }

  return null;
}
