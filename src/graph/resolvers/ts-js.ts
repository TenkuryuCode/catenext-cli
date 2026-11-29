import { dirname, isAbsolute, join, resolve } from "node:path";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { isSafeRegularFileSync, isWithinRoot } from "../../workspace/index.js";
import {
  readBoundedSafeFileSync,
  safeRealpathSync,
  toRelInsideRoot,
  tryResolveCandidateBase,
} from "./shared.js";
import { resolveWorkspacePackageImport } from "./ts-js-exports.js";
import { loadWorkspacePackages, type WorkspacePackageEntry } from "./ts-js-workspace.js";

const MAX_TSCONFIG_REF_DEPTH = 8;
const MAX_TSCONFIG_FILES = 64;

type TsconfigPathMapping = {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  targets: string[];
  baseDir: string;
};

type TsconfigResolved = {
  configDir: string;
  baseUrlAbs: string | null;
  mappings: TsconfigPathMapping[];
  references: string[];
};

export type TsResolutionContext = {
  realRoot: string;
  packages: WorkspacePackageEntry[];
  tsconfigCache: Map<string, TsconfigResolved | null>;
};

function resolveTsconfigExtendsPath(
  fromConfigDir: string,
  extSpec: string,
  realRoot: string,
): string | null {
  if (!extSpec || (!extSpec.startsWith(".") && !isAbsolute(extSpec))) return null;
  const rawBase = isAbsolute(extSpec) ? resolve(extSpec) : resolve(fromConfigDir, extSpec);
  const candidates = rawBase.endsWith(".json")
    ? [rawBase]
    : [rawBase, `${rawBase}.json`, join(rawBase, "tsconfig.json")];
  for (const candidate of candidates) {
    if (!toRelInsideRoot(realRoot, candidate)) continue;
    if (isSafeRegularFileSync(realRoot, candidate)) {
      return safeRealpathSync(candidate);
    }
  }
  return null;
}

function resolveTsconfigReferencePath(
  fromConfigDir: string,
  refSpec: string,
  realRoot: string,
): string | null {
  if (!refSpec) return null;
  const rawBase = isAbsolute(refSpec) ? resolve(refSpec) : resolve(fromConfigDir, refSpec);
  const candidates = rawBase.endsWith(".json")
    ? [rawBase]
    : [join(rawBase, "tsconfig.json"), rawBase, `${rawBase}.json`];
  for (const candidate of candidates) {
    if (!isWithinRoot(realRoot, candidate)) continue;
    if (isSafeRegularFileSync(realRoot, candidate)) {
      const realCandidate = safeRealpathSync(candidate);
      if (isWithinRoot(realRoot, realCandidate)) return realCandidate;
    }
  }
  return null;
}

function loadTsconfigChain(
  configPath: string,
  realRoot: string,
  cache: Map<string, TsconfigResolved | null>,
  visited = new Set<string>(),
): TsconfigResolved | null {
  const realConfigPath = safeRealpathSync(configPath);
  if (cache.has(realConfigPath)) return cache.get(realConfigPath) ?? null;
  if (visited.has(realConfigPath) || visited.size >= 8) return null;
  if (toRelInsideRoot(realRoot, realConfigPath) === null) return null;

  const raw = readBoundedSafeFileSync(realRoot, realConfigPath);
  if (raw === null) {
    cache.set(realConfigPath, null);
    return null;
  }

  const errors: ParseError[] = [];
  const parsed = parseJsonc(raw, errors, { allowTrailingComma: true }) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    cache.set(realConfigPath, null);
    return null;
  }

  const nextVisited = new Set(visited);
  nextVisited.add(realConfigPath);

  const configDir = dirname(realConfigPath);
  const obj = parsed as { extends?: unknown; compilerOptions?: unknown; references?: unknown };

  let inheritedBaseUrl: string | null = null;
  let inheritedMappings: TsconfigPathMapping[] = [];

  const extendsList = Array.isArray(obj.extends)
    ? obj.extends.filter((x): x is string => typeof x === "string")
    : typeof obj.extends === "string"
      ? [obj.extends]
      : [];

  for (const extSpec of extendsList) {
    const extPath = resolveTsconfigExtendsPath(configDir, extSpec, realRoot);
    if (!extPath) continue;
    const parent = loadTsconfigChain(extPath, realRoot, cache, nextVisited);
    if (!parent) continue;
    if (parent.baseUrlAbs !== null) inheritedBaseUrl = parent.baseUrlAbs;
    if (parent.mappings.length > 0) inheritedMappings = parent.mappings;
  }

  const co =
    obj.compilerOptions &&
    typeof obj.compilerOptions === "object" &&
    !Array.isArray(obj.compilerOptions)
      ? (obj.compilerOptions as { baseUrl?: unknown; paths?: unknown })
      : undefined;

  let baseUrlAbs = inheritedBaseUrl;
  if (co && typeof co.baseUrl === "string" && co.baseUrl.trim()) {
    const candidateBase = resolve(configDir, co.baseUrl.trim());
    if (candidateBase === realRoot || toRelInsideRoot(realRoot, candidateBase) !== null) {
      baseUrlAbs = candidateBase;
    }
  }

  let mappings = inheritedMappings;
  if (co?.paths && typeof co.paths === "object" && !Array.isArray(co.paths)) {
    const baseDir = baseUrlAbs ?? configDir;
    const own: TsconfigPathMapping[] = [];
    for (const [pattern, rawTargets] of Object.entries(co.paths)) {
      if (!Array.isArray(rawTargets)) continue;
      const targets = rawTargets.filter((t): t is string => typeof t === "string" && t.length > 0);
      if (targets.length === 0) continue;
      const starIdx = pattern.indexOf("*");
      if (starIdx === -1) {
        own.push({ prefix: pattern, suffix: "", hasWildcard: false, targets, baseDir });
      } else {
        own.push({
          prefix: pattern.slice(0, starIdx),
          suffix: pattern.slice(starIdx + 1),
          hasWildcard: true,
          targets,
          baseDir,
        });
      }
    }
    own.sort((a, b) => {
      if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
      return b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length;
    });
    mappings = own;
  } else if (baseUrlAbs && baseUrlAbs !== inheritedBaseUrl && inheritedMappings.length > 0) {
    mappings = inheritedMappings.map((m) => ({ ...m, baseDir: baseUrlAbs }));
  }

  const references: string[] = [];
  if (Array.isArray(obj.references)) {
    for (const ref of obj.references) {
      if (!ref || typeof ref !== "object" || Array.isArray(ref)) continue;
      const rawPath = (ref as { path?: unknown }).path;
      if (typeof rawPath !== "string") continue;
      const refPath = resolveTsconfigReferencePath(configDir, rawPath.trim(), realRoot);
      if (refPath && !references.includes(refPath)) {
        references.push(refPath);
      }
    }
  }

  const resolved: TsconfigResolved = { configDir, baseUrlAbs, mappings, references };
  cache.set(realConfigPath, resolved);
  return resolved;
}

function findTsconfigsForDir(
  fromDirInRealRoot: string,
  realRoot: string,
  cache: Map<string, TsconfigResolved | null>,
): TsconfigResolved[] {
  const configs: TsconfigResolved[] = [];
  const seen = new Set<string>();
  let cur = fromDirInRealRoot;
  while (
    (cur === realRoot || toRelInsideRoot(realRoot, cur) !== null) &&
    configs.length < MAX_TSCONFIG_FILES
  ) {
    const candidate = join(cur, "tsconfig.json");
    if (isSafeRegularFileSync(realRoot, candidate)) {
      const realCfg = safeRealpathSync(candidate);
      const queue: Array<{ path: string; depth: number }> = [{ path: realCfg, depth: 0 }];
      while (queue.length > 0 && configs.length < MAX_TSCONFIG_FILES) {
        const item = queue.shift();
        if (!item || seen.has(item.path)) continue;
        seen.add(item.path);
        const loaded = loadTsconfigChain(item.path, realRoot, cache);
        if (!loaded) continue;
        configs.push(loaded);
        if (item.depth < MAX_TSCONFIG_REF_DEPTH) {
          for (const refPath of loaded.references) {
            if (!seen.has(refPath)) {
              queue.push({ path: refPath, depth: item.depth + 1 });
            }
          }
        }
      }
    }
    if (cur === realRoot) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return configs;
}

function resolveWithTsconfig(
  spec: string,
  tsconfig: TsconfigResolved,
  realRoot: string,
  fromExt?: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  for (const mapping of tsconfig.mappings) {
    if (!mapping.hasWildcard) {
      if (spec !== mapping.prefix) continue;
      for (const target of mapping.targets) {
        const candBase = resolve(mapping.baseDir, target);
        const hit = tryResolveCandidateBase(candBase, spec, realRoot, fromExt, knownFiles);
        if (hit) return hit;
      }
      continue;
    }

    if (spec.length < mapping.prefix.length + mapping.suffix.length) continue;
    if (!spec.startsWith(mapping.prefix) || !spec.endsWith(mapping.suffix)) continue;
    const matched = spec.slice(mapping.prefix.length, spec.length - mapping.suffix.length);
    for (const target of mapping.targets) {
      const expanded = target.includes("*") ? target.replaceAll("*", matched) : target;
      const candBase = resolve(mapping.baseDir, expanded);
      const hit = tryResolveCandidateBase(candBase, spec, realRoot, fromExt, knownFiles);
      if (hit) return hit;
    }
  }

  if (tsconfig.baseUrlAbs) {
    const candBase = resolve(tsconfig.baseUrlAbs, spec);
    const hit = tryResolveCandidateBase(candBase, spec, realRoot, fromExt, knownFiles);
    if (hit) return hit;
  }

  return null;
}

/**
 * Creates a reusable TypeScript/workspace resolution context for `root`.
 */
export function createTsResolutionContext(root: string): TsResolutionContext {
  const realRoot = safeRealpathSync(resolve(root));
  return {
    realRoot,
    packages: loadWorkspacePackages(realRoot),
    tsconfigCache: new Map<string, TsconfigResolved | null>(),
  };
}

export function resolveTsJsNonRelativeImport(
  fromFile: string,
  spec: string,
  absRoot: string,
  realRoot: string,
  fromExt: string,
  knownFiles?: ReadonlySet<string>,
  tsContext?: TsResolutionContext,
): string | null {
  if (!spec || spec.startsWith("node:") || spec.startsWith("/")) return null;
  const ctx = tsContext ?? createTsResolutionContext(realRoot);

  const absFrom = isAbsolute(fromFile) ? resolve(fromFile) : resolve(absRoot, fromFile);
  const relFrom = toRelInsideRoot(absRoot, absFrom) ?? toRelInsideRoot(realRoot, absFrom);
  const fromDirInRealRoot = relFrom ? dirname(resolve(realRoot, relFrom)) : realRoot;

  for (const tsconfig of findTsconfigsForDir(fromDirInRealRoot, realRoot, ctx.tsconfigCache)) {
    const hit = resolveWithTsconfig(spec, tsconfig, realRoot, fromExt, knownFiles);
    if (hit) return hit;
  }

  return resolveWorkspacePackageImport(spec, ctx.packages, realRoot, fromExt, knownFiles);
}
