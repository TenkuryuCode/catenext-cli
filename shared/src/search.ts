import { z } from "zod";

/** Sumber konteks lokal. */
export const SEARCH_SOURCES = ["document", "skill", "task", "code", "epic_summary"] as const;
export const SearchSourceSchema = z.enum(SEARCH_SOURCES);
export type SearchSource = z.infer<typeof SearchSourceSchema>;

export const SearchContextInput = z.object({
  query: z.string().trim().min(1).max(500),
  sources: z
    .array(SearchSourceSchema)
    .min(1)
    .max(5)
    .default(["code", "document", "skill", "task", "epic_summary"]),
  limit: z.number().int().min(1).max(20).default(8),
  /** Sertakan dokumen yang sudah diarsipkan; default hanya dokumen aktif. */
  include_archived: z.boolean().optional(),
});
export type SearchContextInputType = z.input<typeof SearchContextInput>;

export const SearchHitSchema = z.object({
  source: SearchSourceSchema,
  ref: z.string().min(1).max(200),
  title: z.string().min(1).max(300).optional(),
  snippet: z.string().max(800),
  score: z.number(),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const SearchContextOutput = z.object({
  hits: z.array(SearchHitSchema),
  reranked: z.boolean().optional(),
  /** True bila pencarian terpaksa memakai fallback. */
  degraded: z.boolean().optional(),
});
export type SearchContextOutputType = z.infer<typeof SearchContextOutput>;

/** Format search hits as compact single-line plain text to minimize token usage. */
export function formatSearchHitsText(hits: readonly SearchHit[]): string {
  if (hits.length === 0) return "No hits.";
  return hits
    .map((hit) => {
      const label = hit.title && hit.title !== hit.ref ? `${hit.ref} (${hit.title})` : hit.ref;
      const score = Number(hit.score.toFixed(3));
      const snippet = hit.snippet.replace(/\s+/g, " ").trim();
      return snippet
        ? `[${hit.source}] ${label} (${score}) | ${snippet}`
        : `[${hit.source}] ${label} (${score})`;
    })
    .join("\n");
}

/** Dimensi vektor default untuk embedder lokal deterministik. */
export const LOCAL_EMBED_DIMS = 64;
