import type { DatabaseSync } from "node:sqlite";
import { briefText, type McpToolOutput, type SearchHit } from "@catenext/shared";
import { configuredEmbeddings } from "../core/config.js";
import { filterVisibleTasks } from "../retention/index.js";
import { createEmbeddingClient, type EmbeddingClient } from "../search/embeddings-client.js";
import { keywordFallback, searchLocalCode } from "../search/index.js";
import { discoverSkillCatalog } from "../skills/index.js";
import { filterVisibleDocuments } from "./documents-markdown.js";
import { type LocalSearchItem, searchLocalContext } from "./local-search.js";
import type { Parsed, ServiceContext, WorkflowContext } from "./types.js";

export function resolveEmbeddingClient(ctx: ServiceContext): EmbeddingClient | undefined {
  if (ctx.capabilities.embeddingClient) return ctx.capabilities.embeddingClient;
  const embConfig = configuredEmbeddings(ctx.config);
  return embConfig ? createEmbeddingClient(embConfig) : undefined;
}

export function buildEpicFtsQuery(query: string): string | null {
  const tokens = query.match(/[a-zA-Z0-9_\u00c0-\u024f]+/g) ?? [];
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.toLowerCase().replaceAll('"', '""')}"`).join(" AND ");
}

export function searchEpicSummaryFts(
  db: DatabaseSync,
  projectId: string,
  query: string,
  limit: number,
): SearchHit[] | null {
  const hasFts = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'epic_summary_fts'")
    .get() as { ok: number } | undefined;
  if (!hasFts) return null;
  const ftsQuery = buildEpicFtsQuery(query);
  if (!ftsQuery) return null;
  try {
    const rows = db
      .prepare(
        `SELECT epic_id, title, overview, bm25(epic_summary_fts) AS rank
         FROM epic_summary_fts
         WHERE project_id = ? AND epic_summary_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(projectId, ftsQuery, limit) as Array<{
      epic_id: string;
      title: string;
      overview: string;
      rank: number;
    }>;
    return rows.map((row) => {
      const pos = Math.max(0, -row.rank);
      return {
        source: "epic_summary" as const,
        ref: row.epic_id,
        title: row.title || row.epic_id,
        snippet: briefText(row.overview || row.title, 240),
        score: Number((0.5 + 0.5 * (pos / (1 + pos))).toFixed(3)),
      };
    });
  } catch {
    return null;
  }
}

function normalizeSearchHit(hit: SearchHit): SearchHit {
  const normalized: SearchHit = {
    source: hit.source,
    ref: hit.ref,
    snippet: hit.snippet.replace(/\s+/g, " ").trim(),
    score: Number(hit.score.toFixed(3)),
  };
  if (hit.title && hit.title !== hit.ref) {
    normalized.title = hit.title;
  }
  return normalized;
}

export async function searchContext(
  wf: WorkflowContext,
  input: Parsed<"search_context">,
): Promise<McpToolOutput<"search_context">> {
  const items: LocalSearchItem[] = [];
  const sources = new Set(input.sources);
  if (sources.has("document")) {
    for (const doc of filterVisibleDocuments(wf.project.documents, input.include_archived))
      items.push({ source: "document", ref: doc.slug, title: doc.title, text: doc.content });
  }
  if (sources.has("task")) {
    for (const task of filterVisibleTasks(
      wf.project.tasks,
      wf.project.epics,
      input.include_archived,
    )) {
      items.push({
        source: "task",
        ref: task.id,
        title: task.title,
        text: [task.instruction, task.feedback].filter(Boolean).join("\n"),
      });
    }
  }
  if (sources.has("skill")) {
    const catalog = await discoverSkillCatalog(wf.root, {
      platforms: wf.config.platforms,
    });
    for (const skill of catalog.entries) {
      items.push({
        source: "skill",
        ref: skill.collision
          ? `${wf.repo}:${skill.source_id}:${skill.name}`
          : `${wf.repo}:${skill.name}`,
        title: skill.name,
        text: `${skill.when_to_use} ${skill.source_path}`,
      });
    }
  }
  const contextHits = items.length ? searchLocalContext(input.query, items, input.limit) : [];
  let epicSummaryHits: SearchHit[] = [];
  if (sources.has("epic_summary")) {
    const ftsHits = searchEpicSummaryFts(wf.db, wf.config.project_id, input.query, input.limit);
    if (ftsHits !== null) {
      epicSummaryHits = ftsHits;
    } else {
      const epicItems: LocalSearchItem[] = wf.project.epics
        .filter((epic) => epic.summary)
        .map((epic) => ({
          source: "epic_summary" as const,
          ref: epic.id,
          title: epic.title,
          text: [
            epic.summary?.overview ?? "",
            ...(epic.summary?.key_decisions ?? []),
            ...(epic.summary?.outcomes ?? []),
            ...(epic.summary?.unresolved_risks ?? []),
            ...(epic.summary?.task_refs ?? []).flatMap((r) => [
              r.title,
              r.commit_sha ?? "",
              r.branch ?? "",
            ]),
          ]
            .filter(Boolean)
            .join(" "),
        }));
      if (epicItems.length > 0) {
        epicSummaryHits = searchLocalContext(input.query, epicItems, input.limit);
      }
    }
  }
  let codeHits: SearchHit[] = [];
  let degraded = false;
  let reranked = false;
  if (sources.has("code")) {
    const rootOpts = {
      roots: (wf.project.workspace_roots ?? []).map((r) => ({
        id: r.id,
        path: r.path,
        label: r.label,
      })),
    };
    try {
      const res = await searchLocalCode(wf.root, input.query, input.limit, {
        ...rootOpts,
        db: wf.db,
        projectId: wf.config.project_id,
        embeddingClient: wf.embeddingClient,
      });
      codeHits = res.hits;
      degraded = res.degraded;
      reranked = res.reranked;
      if (codeHits.length === 0) {
        codeHits = await keywordFallback(wf.root, input.query, input.limit, rootOpts);
      }
    } catch {
      degraded = true;
      reranked = false;
      codeHits = await keywordFallback(wf.root, input.query, input.limit, rootOpts);
    }
  }
  const hits = [...contextHits, ...epicSummaryHits, ...codeHits]
    .sort(
      (a, b) => b.score - a.score || a.source.localeCompare(b.source) || a.ref.localeCompare(b.ref),
    )
    .slice(0, input.limit)
    .map(normalizeSearchHit);
  return {
    hits,
    ...(reranked ? { reranked: true } : {}),
    ...(degraded ? { degraded: true } : {}),
  };
}
