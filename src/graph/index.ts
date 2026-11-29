export {
  GRAPH_PARSER_VERSION,
  type GraphIndexOptions,
  type GraphIndexResult,
  getGraphCounts,
} from "./db-helpers.js";
export {
  checkGraphFreshness,
  clearGraphFreshnessCache,
  type GraphFastPathState,
  type GraphFreshnessResult,
  getGraphIndexFastPathState,
  MICRO_REINDEX_MAX_FILES,
} from "./freshness.js";
export { analyzeGraphImpact } from "./impact.js";
export { indexProjectGraph } from "./indexer.js";
export { type MicroReindexResult, microReindexModifiedFiles } from "./micro-reindex.js";
export {
  CODE_EXT,
  extractSfcScriptBlocks,
  MAX_INDEXED_FILE_SYMBOLS,
  parseImports,
  parseSymbols,
  parseTsJsImportEntries,
  SFC_EXT,
  TS_JS_EXT,
  type TsJsImportEntry,
} from "./parser.js";
export {
  graphNeighbors,
  queryClaimGraphSlice,
  queryGraphNeighbors,
  symbolSearch,
} from "./query.js";
export { renderArchitectureMarkdown, renderImpactMarkdown } from "./render.js";
export {
  type ComposerPsr4Entry,
  createTsResolutionContext,
  loadComposerPsr4,
  loadGoModule,
  loadWorkspacePackages,
  resolveGoImport,
  resolveImport,
  safeRealpathSync,
  type TsResolutionContext,
  toRelInsideRoot,
  type WorkspacePackageEntry,
} from "./resolvers/index.js";
export { summarizeProjectGraph } from "./summary.js";
export { type GraphRootDir, groupForPath, isTestFilePath } from "./summary-shared.js";
export { type MapScopeFilesToTestsOptions, mapScopeFilesToTests } from "./test-mapper.js";
