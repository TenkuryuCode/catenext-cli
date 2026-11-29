import type { ResolvedEdgeTarget, WalkedEntry } from "./db-helpers.js";
import {
  extractSfcScriptBlocks,
  parseImports,
  parseTsJsImportEntries,
  SFC_EXT,
  TS_JS_EXT,
  type TsJsImportEntry,
} from "./parser.js";
import {
  type ComposerPsr4Entry,
  createTsResolutionContext,
  loadComposerPsr4,
  loadGoModule,
  resolveGoImport,
  resolveImport,
  type TsResolutionContext,
} from "./resolvers/index.js";

export function createImportResolver(knownFilesByRoot: Map<string | null, Set<string>>) {
  const psr4ByRoot = new Map<string, ComposerPsr4Entry[]>();
  const getPsr4ForRoot = (realRoot: string): ComposerPsr4Entry[] => {
    let cached = psr4ByRoot.get(realRoot);
    if (!cached) {
      cached = loadComposerPsr4(realRoot);
      psr4ByRoot.set(realRoot, cached);
    }
    return cached;
  };

  const goModuleByRoot = new Map<string, string | null>();
  const getGoModuleForRoot = (realRoot: string): string | null => {
    if (goModuleByRoot.has(realRoot)) {
      return goModuleByRoot.get(realRoot) ?? null;
    }
    const mod = loadGoModule(realRoot);
    goModuleByRoot.set(realRoot, mod);
    return mod;
  };

  const tsContextByRoot = new Map<string, TsResolutionContext>();
  const getTsContextForRoot = (realRoot: string): TsResolutionContext => {
    let cached = tsContextByRoot.get(realRoot);
    if (!cached) {
      cached = createTsResolutionContext(realRoot);
      tsContextByRoot.set(realRoot, cached);
    }
    return cached;
  };

  return (
    entry: Pick<WalkedEntry, "rootId" | "realRoot" | "prefix" | "full" | "relInRoot" | "ext">,
    content: string,
  ): ResolvedEdgeTarget[] => {
    const rootKnown = knownFilesByRoot.get(entry.rootId);
    const psr4 = entry.ext === ".php" ? getPsr4ForRoot(entry.realRoot) : undefined;
    const goMod = entry.ext === ".go" ? getGoModuleForRoot(entry.realRoot) : undefined;
    const isTsJs = TS_JS_EXT.has(entry.ext);
    const isSfc = SFC_EXT.has(entry.ext);
    const tsCtx = isTsJs || isSfc ? getTsContextForRoot(entry.realRoot) : undefined;

    const specs: TsJsImportEntry[] = isTsJs
      ? parseTsJsImportEntries(content, true)
      : isSfc
        ? (() => {
            const merged = new Map<string, "imports" | "reexport">();
            for (const block of extractSfcScriptBlocks(content)) {
              for (const item of parseTsJsImportEntries(block.code, true)) {
                const prev = merged.get(item.spec);
                if (!prev || (prev === "reexport" && item.kind === "imports")) {
                  merged.set(item.spec, item.kind);
                }
              }
            }
            return [...merged.entries()].map(([spec, kind]) => ({ spec, kind }));
          })()
        : parseImports(content, entry.ext).map((spec) => ({ spec, kind: "imports" as const }));

    const byTarget = new Map<string, "imports" | "reexport">();
    const recordTarget = (target: string, kind: "imports" | "reexport") => {
      const prev = byTarget.get(target);
      if (!prev || (prev === "reexport" && kind === "imports")) {
        byTarget.set(target, kind);
      }
    };

    for (const item of specs) {
      if (entry.ext === ".go") {
        for (const target of resolveGoImport(
          item.spec,
          entry.realRoot,
          entry.realRoot,
          goMod ?? null,
          rootKnown,
        )) {
          if (target !== entry.relInRoot) {
            recordTarget(entry.prefix ? `${entry.prefix}/${target}` : target, "imports");
          }
        }
        continue;
      }
      const to = resolveImport(
        entry.full,
        item.spec,
        entry.realRoot,
        rootKnown,
        psr4,
        goMod,
        tsCtx,
      );
      if (to && to !== entry.relInRoot) {
        recordTarget(entry.prefix ? `${entry.prefix}/${to}` : to, item.kind);
      }
    }
    return [...byTarget.entries()].map(([to, kind]) => ({ to, kind }));
  };
}
