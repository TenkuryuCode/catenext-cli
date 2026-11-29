import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { checkpointWalAndClose, openDatabaseAt } from "../db/open.js";
import { DEFAULT_MAX_FILE_BYTES } from "../workspace/index.js";
import {
  type CodeHit,
  chunkText,
  cleanupLegacyCodeCache,
  clipText,
  extractContextualSnippet,
  type IndexCodeEmbeddingsOptions,
  type IndexCodeEmbeddingsResult,
  runInTx,
  SNIPPET_MAX_LEN,
  STANDALONE_DB_REL,
  STANDALONE_PROJECT_ID,
  sha256,
} from "./chunking.js";
import {
  decodeEmbeddingVector,
  type EmbeddingClient,
  encodeEmbeddingVector,
} from "./embeddings-client.js";
import { syncCodeSearchIndex } from "./fts-index.js";

const EMBED_BATCH_SIZE = 32;

/** Compute cosine similarity between two numeric vectors in [-1, 1] (0 for zero/mismatched vectors). */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function stripChunkSuffix(sourceKey: string): string {
  return sourceKey.replace(/#\d+$/, "");
}

/**
 * Purge orphan `embedding_chunks` rows whose `code` path is missing from `code_search_files`,
 * whose `document` slug is missing from `documents`, or whose `model` does not match
 * `options.activeModel` (when provided). Returns the number of orphan rows matched/deleted.
 */
export function purgeOrphanEmbeddingChunks(
  db: DatabaseSync,
  projectId: string,
  options: { activeModel?: string | null; dryRun?: boolean } = {},
): number {
  const rows = db
    .prepare("SELECT id, source_kind, source_key, model FROM embedding_chunks WHERE project_id = ?")
    .all(projectId) as Array<{
    id: number;
    source_kind: string;
    source_key: string;
    model: string;
  }>;
  if (rows.length === 0) return 0;

  const codePaths = new Set(
    (
      db
        .prepare("SELECT path FROM code_search_files WHERE project_id = ?")
        .all(projectId) as Array<{ path: string }>
    ).map((r) => r.path),
  );
  const docSlugs = new Set(
    (
      db.prepare("SELECT slug FROM documents WHERE project_id = ?").all(projectId) as Array<{
        slug: string;
      }>
    ).map((r) => r.slug),
  );

  const activeModel = options.activeModel?.trim() || null;
  const orphanIds: number[] = [];
  for (const row of rows) {
    if (activeModel && row.model !== activeModel) {
      orphanIds.push(row.id);
      continue;
    }
    const baseKey = stripChunkSuffix(row.source_key);
    if (row.source_kind === "code" && !codePaths.has(baseKey)) {
      orphanIds.push(row.id);
    } else if (row.source_kind === "document" && !docSlugs.has(baseKey)) {
      orphanIds.push(row.id);
    }
  }

  if (orphanIds.length === 0 || options.dryRun) {
    return orphanIds.length;
  }

  runInTx(db, "purge_orphan_embedding_chunks", () => {
    const deleteStmt = db.prepare("DELETE FROM embedding_chunks WHERE id = ?");
    for (const id of orphanIds) {
      deleteStmt.run(id);
    }
  });
  return orphanIds.length;
}

/**
 * Incrementally index code chunks into `embedding_chunks`, skipping unchanged chunks by sha256
 * and pruning deleted/stale chunk keys for the active model.
 */
export async function indexCodeEmbeddings(
  root: string,
  options: IndexCodeEmbeddingsOptions,
): Promise<IndexCodeEmbeddingsResult> {
  await cleanupLegacyCodeCache(root);

  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const roots = options.roots ?? [];
  const projectId = options.projectId ?? STANDALONE_PROJECT_ID;
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? EMBED_BATCH_SIZE));

  let ownedDb: DatabaseSync | undefined;
  let db = options.db;
  if (!db) {
    const dbPath = join(root, STANDALONE_DB_REL);
    await mkdir(join(root, ".catenext", "cache"), { recursive: true, mode: 0o700 });
    ownedDb = openDatabaseAt(dbPath);
    db = ownedDb;
  }

  const locked: <T>(run: () => Promise<T> | T) => Promise<T> =
    options.withWriteLock ?? (async (run) => await run());
  const database = db;

  try {
    // Walk/hash run unlocked; FTS writes take short per-batch locks via withWriteLock.
    await syncCodeSearchIndex(
      database,
      projectId,
      root,
      roots,
      maxFileBytes,
      !options.disableFts5,
      {
        ...(options.withWriteLock ? { withWriteLock: options.withWriteLock } : {}),
        ...(options.onSyncWalk ? { onWalk: options.onSyncWalk } : {}),
      },
    );

    const fileRows = db
      .prepare("SELECT path, content FROM code_search_files WHERE project_id = ? ORDER BY path")
      .all(projectId) as Array<{ path: string; content: string }>;

    const activeChunks: Array<{ sourceKey: string; sha: string; text: string }> = [];
    const activeKeys = new Set<string>();
    for (const fileRow of fileRows) {
      const chunks = chunkText(fileRow.content);
      for (let i = 0; i < chunks.length; i++) {
        const sourceKey = `${fileRow.path}#${i}`;
        const text = `${fileRow.path}\n${chunks[i] ?? ""}`;
        const hash = sha256(text);
        activeChunks.push({ sourceKey, sha: hash, text });
        activeKeys.add(sourceKey);
      }
    }

    const existingRows = db
      .prepare(
        "SELECT source_key, sha256 FROM embedding_chunks WHERE project_id = ? AND source_kind = 'code' AND model = ?",
      )
      .all(projectId, options.client.model) as Array<{ source_key: string; sha256: string }>;
    const existingShaByKey = new Map(existingRows.map((row) => [row.source_key, row.sha256]));

    const toEmbed: Array<{ sourceKey: string; sha: string; text: string }> = [];
    let skipped = 0;
    for (const chunk of activeChunks) {
      if (existingShaByKey.get(chunk.sourceKey) === chunk.sha) {
        skipped += 1;
      } else {
        toEmbed.push(chunk);
      }
    }

    const deletedKeys: string[] = [];
    for (const row of existingRows) {
      if (!activeKeys.has(row.source_key)) {
        deletedKeys.push(row.source_key);
      }
    }

    const model = options.client.model;
    const writeBatch = (
      deletes: string[],
      rows: Array<{ sourceKey: string; sha: string; dims: number; vector: Buffer }>,
    ): Promise<void> =>
      locked(() => {
        const nowIso = new Date().toISOString();
        runInTx(database, "embedding_chunks_sync", () => {
          const deleteStmt = database.prepare(
            "DELETE FROM embedding_chunks WHERE project_id = ? AND source_kind = 'code' AND model = ? AND source_key = ?",
          );
          const upsertStmt = database.prepare(
            `INSERT INTO embedding_chunks (
               project_id, source_kind, source_key, sha256, model, dims, vector, updated_at
             ) VALUES (?, 'code', ?, ?, ?, ?, ?, ?)
             ON CONFLICT (project_id, source_kind, source_key, model)
             DO UPDATE SET
               sha256 = excluded.sha256,
               dims = excluded.dims,
               vector = excluded.vector,
               updated_at = excluded.updated_at`,
          );
          for (const key of deletes) deleteStmt.run(projectId, model, key);
          for (const row of rows) {
            upsertStmt.run(projectId, row.sourceKey, row.sha, model, row.dims, row.vector, nowIso);
          }
        });
      });

    if (deletedKeys.length > 0) await writeBatch(deletedKeys, []);

    let indexed = 0;
    for (let offset = 0; offset < toEmbed.length; offset += batchSize) {
      const batch = toEmbed.slice(offset, offset + batchSize);
      // Provider call stays outside the lock; only the per-batch write below takes it.
      const vectors = await options.client.embed(batch.map((item) => item.text));
      if (vectors.length !== batch.length) {
        throw new Error(
          `Embedding provider returned ${vectors.length} vectors for ${batch.length} chunks.`,
        );
      }
      const rows: Array<{ sourceKey: string; sha: string; dims: number; vector: Buffer }> = [];
      for (let i = 0; i < batch.length; i++) {
        const item = batch[i];
        const vec = vectors[i];
        if (!item || !vec || vec.length === 0) {
          throw new Error("Embedding provider returned an empty vector.");
        }
        rows.push({
          sourceKey: item.sourceKey,
          sha: item.sha,
          dims: vec.length,
          vector: encodeEmbeddingVector(vec),
        });
      }
      await writeBatch([], rows);
      indexed += rows.length;
    }

    return {
      indexed,
      skipped,
      deleted: deletedKeys.length,
      totalChunks: activeChunks.length,
      model: options.client.model,
      provider: options.client.provider,
    };
  } finally {
    if (ownedDb) {
      checkpointWalAndClose(ownedDb);
    }
  }
}

export async function queryVectorHits(
  db: DatabaseSync,
  projectId: string,
  query: string,
  limit: number,
  client: EmbeddingClient,
  ftsHits: readonly CodeHit[],
  timeoutMs?: number,
): Promise<CodeHit[] | null> {
  const chunkRows = db
    .prepare(
      `SELECT source_key, vector
       FROM embedding_chunks
       WHERE project_id = ? AND source_kind = 'code' AND model = ?`,
    )
    .all(projectId, client.model) as Array<{ source_key: string; vector: Uint8Array }>;
  if (chunkRows.length === 0) return null;

  const [queryVec] = await client.embed([query], timeoutMs !== undefined ? { timeoutMs } : {});
  if (!queryVec || queryVec.length === 0) return null;

  const bestByPath = new Map<string, number>();
  for (const row of chunkRows) {
    const sim = cosineSimilarity(queryVec, decodeEmbeddingVector(row.vector));
    if (sim <= 0) continue;
    const filePath = stripChunkSuffix(row.source_key);
    const prev = bestByPath.get(filePath);
    if (prev === undefined || sim > prev) {
      bestByPath.set(filePath, sim);
    }
  }

  const rankedPaths = [...bestByPath.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);

  const ftsByRef = new Map(ftsHits.map((hit) => [hit.ref, hit]));
  const selectContent = db.prepare(
    "SELECT content FROM code_search_files WHERE project_id = ? AND path = ?",
  );

  const vectorHits: CodeHit[] = [];
  for (const [filePath, sim] of rankedPaths) {
    const ref = clipText(filePath, 200);
    const existing = ftsByRef.get(ref);
    if (existing) {
      vectorHits.push({ ...existing, score: sim });
      continue;
    }
    const fileRow = selectContent.get(projectId, filePath) as { content: string } | undefined;
    if (!fileRow) continue;
    vectorHits.push({
      source: "code",
      ref,
      title: clipText(filePath, 300),
      snippet: extractContextualSnippet(fileRow.content, query, SNIPPET_MAX_LEN),
      score: sim,
    });
  }
  return vectorHits;
}
