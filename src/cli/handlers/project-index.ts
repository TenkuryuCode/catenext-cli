import { configuredEmbeddings, readConfig, stateFilePath } from "../../core/config.js";
import { LocalServiceError } from "../../service/index.js";
import { cliService, requireRoot } from "./planning-context.js";

export interface IndexCommandOpts {
  summary?: boolean;
  writeDoc?: string | boolean;
  impact?: string;
  depth: number;
  limit: number;
  maxHubs: number;
  includeTests?: boolean;
  embeddings?: boolean;
  force?: boolean;
  json?: boolean;
}

export async function runIndexCommand(opts: IndexCommandOpts): Promise<void> {
  if (opts.impact && opts.depth > 3) {
    throw new LocalServiceError(
      "invalid_input",
      "--impact hanya mendukung --depth 1-3 (gunakan --depth 1..3; --summary mendukung 1..5).",
    );
  }

  const root = await requireRoot();
  const config = await readConfig(root);
  const dbPath = stateFilePath(root, config);
  const service = await cliService(root);
  // Ensure DB + project row exist.
  await service.callTool("session_brief", {});
  const rootsRes = await service.callTool("manage_roots", { action: "list" });
  const rootDirs = [
    { rootId: null, dir: root },
    ...rootsRes.roots.map((r) => ({ rootId: r.id, dir: r.path })),
  ];

  const {
    getGraphCounts,
    getGraphIndexFastPathState,
    indexProjectGraph,
    MICRO_REINDEX_MAX_FILES,
    microReindexModifiedFiles,
  } = await import("../../db/graph-index.js");
  const canFastPath = Boolean((opts.summary || opts.impact) && !opts.force);
  const fastState = canFastPath
    ? getGraphIndexFastPathState(dbPath, config.project_id, rootDirs)
    : undefined;
  const skippedIndex = Boolean(fastState && fastState.indexed_files > 0 && !fastState.stale);
  let result: Awaited<ReturnType<typeof indexProjectGraph>>;
  if (skippedIndex) {
    result = getGraphCounts(dbPath, config.project_id);
  } else if (
    canFastPath &&
    fastState &&
    fastState.indexed_files > 0 &&
    fastState.reason === "modified_files" &&
    fastState.modified_files &&
    fastState.modified_files.length > 0 &&
    fastState.modified_files.length <= MICRO_REINDEX_MAX_FILES
  ) {
    const micro = await microReindexModifiedFiles(
      dbPath,
      config.project_id,
      rootDirs,
      fastState.modified_files,
    );
    result = micro.applied
      ? micro.counts
      : await indexProjectGraph(dbPath, config.project_id, root, {
          rebuildEdges: opts.force,
        });
  } else {
    result = await indexProjectGraph(dbPath, config.project_id, root, {
      rebuildEdges: opts.force,
    });
  }

  const includeTests = Boolean(opts.includeTests);
  const wantDoc = opts.writeDoc !== undefined && opts.writeDoc !== false;
  const wantSummary = Boolean(opts.summary || wantDoc);
  let summary: Awaited<ReturnType<typeof service.callTool<"graph_summary">>> | undefined;
  let impact: Awaited<ReturnType<typeof service.callTool<"graph_impact">>> | undefined;
  let savedDoc: Awaited<ReturnType<typeof service.callTool<"save_document">>> | undefined;

  if (wantSummary) {
    summary = await service.callTool("graph_summary", {
      depth: opts.depth,
      max_hubs: opts.maxHubs,
      include_mermaid: true,
      include_tests: includeTests,
    });
  }

  if (opts.impact) {
    impact = await service.callTool("graph_impact", {
      path: opts.impact,
      depth: opts.depth,
      limit: opts.limit,
      include_tests: includeTests,
    });
  }

  if (wantDoc && summary) {
    const { renderArchitectureMarkdown } = await import("../../db/graph-summary.js");
    const docSlug =
      typeof opts.writeDoc === "string" && opts.writeDoc.trim()
        ? opts.writeDoc.trim()
        : "architecture";
    const content = renderArchitectureMarkdown(summary, {
      depth: opts.depth,
      includeTests,
    });
    let expectedVersion: number | undefined;
    try {
      const existing = await service.callTool("get_document", {
        slug: docSlug,
        outline_only: true,
      });
      expectedVersion = existing.version;
    } catch (error) {
      if (!(error instanceof LocalServiceError && error.code === "not_found")) {
        throw error;
      }
    }
    savedDoc = await service.callTool("save_document", {
      slug: docSlug,
      title: "Project architecture",
      kind: "architecture",
      content,
      ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
    });
  }

  let embeddingsResult:
    | Awaited<ReturnType<typeof import("../../search/index.js")["indexCodeEmbeddings"]>>
    | undefined;
  if (opts.embeddings) {
    const embConfig = configuredEmbeddings(config);
    if (!embConfig) {
      throw new LocalServiceError(
        "invalid_input",
        "Konfigurasi `embeddings` belum diatur di .catenext/config.yaml.",
      );
    }
    const [
      { indexCodeEmbeddings },
      { checkpointWalAndClose, openDatabaseAt },
      { createEmbeddingClient },
    ] = await Promise.all([
      import("../../search/index.js"),
      import("../../db/open.js"),
      import("../../search/embeddings-client.js"),
    ]);
    const client = createEmbeddingClient(embConfig);
    // Take the DB lock briefly so any pending schema migration / legacy import runs serialized
    // with other writers. Embedding writes then re-take the lock per batch (provider calls stay
    // outside it), so a slow provider never holds the lock and writers never interleave a batch.
    const { LocalStore } = await import("../../db/store.js");
    const store = new LocalStore(dbPath);
    await store.writeRaw(() => undefined);
    const db = openDatabaseAt(dbPath);
    try {
      embeddingsResult = await indexCodeEmbeddings(root, {
        db,
        projectId: config.project_id,
        roots: rootsRes.roots.map((r) => ({ id: r.id, path: r.path, label: r.label })),
        client,
        withWriteLock: (run) => store.writeRaw(async () => await run()),
      });
    } finally {
      checkpointWalAndClose(db);
    }
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...result,
          ...(skippedIndex ? { skipped: true } : {}),
          ...(summary ? { summary } : {}),
          ...(impact ? { impact } : {}),
          ...(savedDoc ? { document: savedDoc.document, created: savedDoc.created } : {}),
          ...(embeddingsResult ? { embeddings: embeddingsResult } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    skippedIndex
      ? `✓ index fresh (skipped re-index) files=${result.files} symbols=${result.symbols} edges=${result.edges}`
      : `✓ indexed files=${result.files} symbols=${result.symbols} edges=${result.edges}`,
  );
  if (embeddingsResult) {
    console.log(
      `✓ embeddings (${embeddingsResult.provider}/${embeddingsResult.model}) indexed=${embeddingsResult.indexed} skipped=${embeddingsResult.skipped} deleted=${embeddingsResult.deleted} total=${embeddingsResult.totalChunks}`,
    );
  }
  if (opts.summary && summary) {
    const { renderArchitectureMarkdown } = await import("../../db/graph-summary.js");
    console.log(
      `\n${renderArchitectureMarkdown(summary, { depth: opts.depth, includeTests }).trimEnd()}`,
    );
  }
  if (impact) {
    const { renderImpactMarkdown } = await import("../../db/graph-summary.js");
    console.log(`\n${renderImpactMarkdown(impact).trimEnd()}`);
  }
  if (savedDoc) {
    console.log(
      `✓ Dokumen "${savedDoc.document.slug}" ${savedDoc.created ? "dibuat" : "diperbarui"} (v${savedDoc.document.version}).`,
    );
  }
}
