import {
  CODE_MAP_MAX_BYTES,
  CodeMapInput,
  type CodeMapOutputType,
  FindFilesInput,
  type GraphDirection,
  GraphImpactInput,
  GraphNeighborsInput,
  GraphSummaryInput,
  type SymbolMatchMode,
  SymbolSearchInput,
} from "@catenext/shared";
import { configuredEmbeddings, readConfig, stateFilePath } from "../../core/config.js";
import { type LocalService, LocalServiceError } from "../../service/index.js";
import { cliService, prepare, requireRoot } from "./planning-context.js";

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

function normalizeCliPathPrefix(raw: string): string {
  return raw.replaceAll("\\", "/").trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

function matchesCliPathPrefix(path: string, prefix: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized === prefix || normalized.startsWith(`${prefix}/`);
}

function staleHintLine(stale?: boolean, reason?: string): string | undefined {
  if (!stale) return undefined;
  return `! Graph stale${reason ? ` (${reason})` : ""}. Jalankan \`catenext index\` untuk memperbarui.`;
}

export async function graphSearchCommand(
  service: LocalService,
  query: string,
  opts: {
    kind?: string;
    path?: string;
    match?: SymbolMatchMode;
    limit?: number;
    json?: boolean;
    compact?: boolean;
  } = {},
): Promise<void> {
  const body = prepare(
    SymbolSearchInput,
    {
      query,
      ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
      ...(opts.path !== undefined ? { path_prefix: opts.path } : {}),
      ...(opts.match !== undefined ? { match: opts.match } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    ["query", "kind", "path_prefix", "match", "limit"],
  );
  const res = await service.callTool("symbol_search", body);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (!opts.compact) {
    const stale = staleHintLine(res.stale, res.stale_reason);
    if (stale) console.error(stale);
  }
  if (res.hits.length === 0) {
    console.log("Tidak ada symbol yang cocok.");
    return;
  }
  for (const hit of res.hits) {
    const loc = hit.line !== undefined ? `:${hit.line}` : "";
    if (opts.compact) {
      console.log(`${hit.path}${loc}  ${hit.kind}  ${hit.name}`);
    } else {
      console.log(`${hit.name}  [${hit.kind}]  ${hit.path}${loc}`);
    }
  }
}

export async function graphNeighborsCommand(
  service: LocalService,
  paths: string[],
  opts: {
    hops?: number;
    direction?: GraphDirection;
    limit?: number;
    json?: boolean;
    compact?: boolean;
  } = {},
): Promise<void> {
  const body = prepare(
    GraphNeighborsInput,
    {
      paths,
      ...(opts.hops !== undefined ? { depth: opts.hops } : {}),
      ...(opts.direction !== undefined ? { direction: opts.direction } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      include_symbols: true,
    },
    ["paths", "depth", "direction", "limit"],
  );
  const res = await service.callTool("graph_neighbors", body);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (!opts.compact) {
    const stale = staleHintLine(res.stale, res.stale_reason);
    if (stale) console.error(stale);
  }
  if (opts.compact) {
    if (res.edges.length === 0) {
      if (res.files && res.files.length > 0) {
        for (const f of res.files) {
          console.log(
            `${f.path}  in=${f.in_count ?? 0}  out=${f.out_count ?? 0}  syms=${f.symbols?.slice(0, 4).join(",") || "-"}`,
          );
        }
      } else {
        console.log("Tidak ada edge tetangga.");
      }
      return;
    }
    for (const edge of res.edges) {
      console.log(`${edge.from} -> ${edge.to}  [${edge.kind}]`);
    }
    return;
  }
  if (res.files && res.files.length > 0) {
    for (const f of res.files) {
      const syms = f.symbols?.length ? `  syms=${f.symbols.slice(0, 6).join(", ")}` : "";
      console.log(`${f.path}  (in=${f.in_count ?? 0}, out=${f.out_count ?? 0})${syms}`);
    }
  }
  if (res.edges.length === 0) {
    console.log("Tidak ada edge tetangga.");
    return;
  }
  for (const edge of res.edges) {
    console.log(`  ${edge.from} -> ${edge.to} [${edge.kind}]`);
  }
}

export async function graphImpactCommand(
  service: LocalService,
  paths: string[],
  opts: {
    hops?: number;
    limit?: number;
    includeTests?: boolean;
    json?: boolean;
    compact?: boolean;
  } = {},
): Promise<void> {
  const body = prepare(
    GraphImpactInput,
    {
      paths,
      ...(opts.hops !== undefined ? { depth: opts.hops } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.includeTests !== undefined ? { include_tests: opts.includeTests } : {}),
    },
    ["paths", "depth", "limit", "include_tests"],
  );
  const res = await service.callTool("graph_impact", body);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (opts.compact) {
    if (!res.indexed) {
      console.log("Graf belum diindeks. Jalankan `catenext index`.");
      return;
    }
    if (res.impacted.length === 0) {
      console.log(`Tidak ada file terdampak untuk ${res.target}.`);
      return;
    }
    for (const hit of res.impacted) {
      const via = hit.via ? `  via=${hit.via}` : "";
      console.log(`d=${hit.distance}  ${hit.kind}  ${hit.path}${via}`);
    }
    return;
  }
  const { renderImpactMarkdown } = await import("../../db/graph-summary.js");
  console.log(renderImpactMarkdown(res).trimEnd());
}

export async function graphSummaryCommand(
  service: LocalService,
  opts: {
    depth?: number;
    prefix?: string;
    includeTests?: boolean;
    json?: boolean;
    compact?: boolean;
  } = {},
): Promise<void> {
  const body = prepare(
    GraphSummaryInput,
    {
      ...(opts.depth !== undefined ? { depth: opts.depth } : {}),
      ...(opts.prefix !== undefined ? { prefix: opts.prefix } : {}),
      ...(opts.includeTests !== undefined ? { include_tests: opts.includeTests } : {}),
      include_mermaid: !opts.compact && !opts.json ? true : !opts.compact,
    },
    ["depth", "prefix", "include_tests"],
  );
  const res = await service.callTool("graph_summary", body);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (opts.compact) {
    if (!res.indexed) {
      console.log("Graf belum diindeks. Jalankan `catenext index`.");
      return;
    }
    console.log(
      `totals  files=${res.totals.files}  symbols=${res.totals.symbols}  edges=${res.totals.edges}${res.stale ? `  stale=${res.stale_reason ?? "true"}` : ""}`,
    );
    for (const g of res.groups) {
      console.log(
        `group  ${g.group}  files=${g.files}  symbols=${g.symbols}  in=${g.edges_in}  out=${g.edges_out}`,
      );
    }
    for (const h of res.hubs) {
      console.log(
        `hub  ${h.path}  in=${h.in_edges}  out=${h.out_edges}  symbols=${h.symbol_count}`,
      );
    }
    return;
  }
  const { renderArchitectureMarkdown } = await import("../../db/graph-summary.js");
  console.log(
    renderArchitectureMarkdown(res, {
      depth: body.depth,
      includeTests: body.include_tests,
      prefix: body.prefix,
    }).trimEnd(),
  );
}

export async function graphMapCommand(
  service: LocalService,
  paths: string[],
  opts: {
    prefix?: string;
    maxBytes?: number;
    hops?: number;
    direction?: GraphDirection;
    json?: boolean;
    compact?: boolean;
  } = {},
): Promise<void> {
  let targetPaths = [...paths];
  let indexedFallback = true;

  if (opts.prefix !== undefined) {
    const cleanPrefix = normalizeCliPathPrefix(opts.prefix);
    if (!cleanPrefix) {
      throw new LocalServiceError("invalid_input", "--prefix tidak boleh kosong.");
    }
    if (targetPaths.length > 0) {
      targetPaths = targetPaths.filter((p) => matchesCliPathPrefix(p, cleanPrefix));
    } else {
      const found = await service.callTool("find_files", { prefix: cleanPrefix, limit: 5 });
      indexedFallback = found.indexed;
      targetPaths = found.files.map((f) => f.path);
    }
  } else if (targetPaths.length === 0) {
    const found = await service.callTool("find_files", { limit: 5 });
    indexedFallback = found.indexed;
    targetPaths = found.files.map((f) => f.path);
  }

  let res: CodeMapOutputType;
  if (targetPaths.length === 0) {
    res = { indexed: indexedFallback, files: [], tests: [], truncated: false };
  } else {
    const body = prepare(
      CodeMapInput,
      {
        paths: targetPaths,
        ...(opts.hops !== undefined ? { depth: opts.hops } : {}),
        ...(opts.direction !== undefined ? { direction: opts.direction } : {}),
        ...(opts.maxBytes !== undefined
          ? { max_bytes: Math.min(CODE_MAP_MAX_BYTES, opts.maxBytes) }
          : {}),
      },
      ["paths", "depth", "direction", "max_bytes"],
    );
    res = await service.callTool("code_map", body);
  }

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (!res.indexed) {
    console.log("Graf belum diindeks. Jalankan `catenext index`.");
    return;
  }
  if (!opts.compact) {
    const stale = staleHintLine(res.stale, res.stale_reason);
    if (stale) console.error(stale);
  }
  if (res.files.length === 0) {
    console.log("Tidak ada file graf yang cocok.");
    return;
  }
  if (opts.compact) {
    for (const f of res.files) {
      const syms = f.symbols
        .slice(0, 4)
        .map((s) => s.name)
        .join(",");
      console.log(
        `${f.path}  syms=${syms || "-"}  in=${f.imported_by.length}  out=${f.imports.length}${f.impact_count !== undefined ? `  impact=${f.impact_count}` : ""}`,
      );
    }
    if (res.tests.length > 0) {
      console.log(`tests  ${res.tests.join(", ")}`);
    }
    return;
  }
  for (const f of res.files) {
    console.log(`${f.path}`);
    if (f.symbols.length > 0) {
      console.log(
        `  symbols: ${f.symbols.map((s) => `${s.name}(${s.kind}:${s.line})`).join(", ")}`,
      );
    }
    if (f.imports.length > 0) console.log(`  imports: ${f.imports.join(", ")}`);
    if (f.imported_by.length > 0) console.log(`  imported_by: ${f.imported_by.join(", ")}`);
  }
  if (res.tests.length > 0) {
    console.log(`tests: ${res.tests.join(", ")}`);
  }
  if (res.truncated) {
    console.log("(truncated to max_bytes)");
  }
}

export async function graphFilesCommand(
  service: LocalService,
  prefix: string | undefined,
  opts: {
    glob?: string;
    limit?: number;
    json?: boolean;
    compact?: boolean;
  } = {},
): Promise<void> {
  const body = prepare(
    FindFilesInput,
    {
      ...(prefix !== undefined ? { prefix } : {}),
      ...(opts.glob !== undefined ? { pattern: opts.glob } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    ["prefix", "pattern", "limit"],
  );
  const res = await service.callTool("find_files", body);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (!res.indexed) {
    console.log("Graf belum diindeks. Jalankan `catenext index`.");
    return;
  }
  if (res.files.length === 0) {
    console.log("Tidak ada file yang cocok.");
    return;
  }
  for (const f of res.files) {
    const tag = f.is_test ? "  [test]" : "";
    if (opts.compact) {
      console.log(`${f.path}  syms=${f.symbol_count}${tag}`);
    } else {
      console.log(`${f.path}  (${f.symbol_count} symbols)${tag}`);
    }
  }
  if (!opts.compact && res.truncated) {
    console.log("(hasil terpotong; naikkan --limit)");
  }
}
