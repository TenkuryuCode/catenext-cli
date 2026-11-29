import { dirname, extname, isAbsolute, resolve } from "node:path";
import { isSafeRegularFileSync } from "../../workspace/index.js";
import { SFC_EXT, TS_JS_EXT } from "../parser-constants.js";
import {
  type ComposerPsr4Entry,
  loadComposerPsr4,
  loadGoModule,
  resolveGoImport,
  resolvePhpPsr4Import,
  resolvePythonImport,
} from "./lang.js";
import { resolveRustImport } from "./lang-rust.js";
import { importCandidates, safeRealpathSync, toRelInsideRoot } from "./shared.js";
import { resolveTsJsNonRelativeImport, type TsResolutionContext } from "./ts-js.js";

export {
  type ComposerPsr4Entry,
  loadComposerPsr4,
  loadGoModule,
  resolveGoImport,
} from "./lang.js";
export { safeRealpathSync, toRelInsideRoot } from "./shared.js";
export { createTsResolutionContext, type TsResolutionContext } from "./ts-js.js";
export { loadWorkspacePackages, type WorkspacePackageEntry } from "./ts-js-workspace.js";

/**
 * Resolves a relative or project-local import specifier to a workspace-relative file path.
 */
export function resolveImport(
  fromFile: string,
  spec: string,
  root: string,
  knownFiles?: ReadonlySet<string>,
  psr4Entries?: readonly ComposerPsr4Entry[],
  goModule?: string | null,
  tsContext?: TsResolutionContext,
): string | null {
  const absRoot = resolve(root);
  const realRoot = safeRealpathSync(absRoot);
  const fromExt = extname(fromFile).toLowerCase();
  if (!spec.startsWith(".")) {
    if (fromExt === ".php" || spec.includes("\\")) {
      const entries = psr4Entries ?? loadComposerPsr4(absRoot);
      return resolvePhpPsr4Import(spec, absRoot, realRoot, entries, knownFiles);
    }
    if (fromExt === ".go") {
      const modPath = goModule === undefined ? loadGoModule(absRoot) : goModule;
      const matches = resolveGoImport(spec, absRoot, realRoot, modPath, knownFiles);
      return matches[0] ?? null;
    }
    if (fromExt === ".rs") {
      return resolveRustImport(fromFile, spec, absRoot, realRoot, knownFiles);
    }
    if (fromExt === ".py") {
      return resolvePythonImport(fromFile, spec, absRoot, realRoot, knownFiles);
    }
    if (!fromExt || TS_JS_EXT.has(fromExt) || SFC_EXT.has(fromExt)) {
      return resolveTsJsNonRelativeImport(
        fromFile,
        spec,
        absRoot,
        realRoot,
        fromExt,
        knownFiles,
        tsContext,
      );
    }
    return null;
  }
  const absFrom = isAbsolute(fromFile) ? resolve(fromFile) : resolve(absRoot, fromFile);
  const base = resolve(dirname(absFrom), spec);
  for (const candidate of importCandidates(base, spec, fromExt)) {
    const rel = toRelInsideRoot(absRoot, candidate);
    if (!rel) continue;
    const exists = knownFiles ? knownFiles.has(rel) : isSafeRegularFileSync(realRoot, candidate);
    if (exists) return rel;
  }
  return toRelInsideRoot(absRoot, base);
}
