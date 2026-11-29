export {
  type CodeHit,
  chunkText,
  cleanupLegacyCodeCache,
  extractContextualSnippet,
  type IndexCodeEmbeddingsOptions,
  type IndexCodeEmbeddingsResult,
  type SearchLocalCodeOptions,
} from "./chunking.js";
export {
  cosineSimilarity,
  indexCodeEmbeddings,
  purgeOrphanEmbeddingChunks,
  stripChunkSuffix,
} from "./embeddings.js";
export { keywordFallback, searchLocalCode } from "./query.js";
