import { readFile } from "node:fs/promises";
import {
  ArchiveDocumentInput,
  GetDocumentInput,
  GetProjectContextInput,
  RestoreDocumentInput,
  SaveDocumentInput,
  SEARCH_SOURCES,
  SearchContextInput,
} from "@catenext/shared";
import type { LocalService } from "../../service/index.js";
import { cliService, PlanningInputError, prepare, requireRoot } from "./planning-context.js";

export async function docList(
  service: LocalService,
  opts: { json?: boolean; includeArchived?: boolean },
) {
  const body = prepare(
    GetProjectContextInput,
    opts.includeArchived ? { include_archived: true } : {},
    ["include_archived"],
  );
  const res = await service.callTool("get_project_context", body);
  const documents = res.documents ?? [];
  if (opts.json) return console.log(JSON.stringify({ documents }, null, 2));
  if (documents.length === 0)
    return console.log(
      "Belum ada dokumen proyek. Buat dengan: catenext doc save <slug> --file <path.md>",
    );
  for (const d of documents) {
    const archived = d.archived_at ? "  [arsip]" : "";
    console.log(`${d.slug}  v${d.version}  ${d.kind}  ${d.title}  (${d.size} karakter)${archived}`);
  }
}

export async function docGet(
  service: LocalService,
  slug: string,
  opts: { json?: boolean; outline?: boolean; section?: string },
) {
  if (opts.outline && opts.section !== undefined) {
    throw new PlanningInputError("Jangan gabungkan --outline dengan --section.");
  }
  const body = prepare(
    GetDocumentInput,
    {
      slug,
      ...(opts.outline ? { outline_only: true } : {}),
      ...(opts.section !== undefined ? { section: opts.section } : {}),
    },
    ["slug", "outline_only", "section"],
  );
  const res = await service.callTool("get_document", body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  if (opts.outline) {
    console.log(`<!-- ${res.slug} v${res.version} (${res.kind}) · outline -->`);
    for (const h of res.outline ?? []) {
      const indent = "  ".repeat(Math.max(0, h.level - 1));
      console.log(`${indent}${"#".repeat(h.level)} ${h.title}  (baris ${h.line})`);
    }
    return;
  }
  if (opts.section !== undefined) {
    console.log(
      `<!-- ${res.slug} v${res.version} (${res.kind}) · bagian: ${res.section ?? opts.section} -->`,
    );
    console.log(res.content);
    return;
  }
  console.log(`<!-- ${res.slug} v${res.version} (${res.kind}) -->`);
  console.log(res.content);
}

export async function docArchive(service: LocalService, slug: string, asJson: boolean) {
  const body = prepare(ArchiveDocumentInput, { slug }, ["slug"]);
  const res = await service.callTool("archive_document", body);
  if (asJson) return console.log(JSON.stringify(res, null, 2));
  console.log(`✓ Dokumen "${res.document.slug}" diarsipkan (v${res.document.version}).`);
}

export async function docRestore(service: LocalService, slug: string, asJson: boolean) {
  const body = prepare(RestoreDocumentInput, { slug }, ["slug"]);
  const res = await service.callTool("restore_document", body);
  if (asJson) return console.log(JSON.stringify(res, null, 2));
  console.log(`✓ Dokumen "${res.document.slug}" dipulihkan (v${res.document.version}).`);
}

export async function docSave(
  service: LocalService,
  slug: string,
  opts: { file: string; title?: string; kind: string; version?: string; json?: boolean },
) {
  const content = await readFile(opts.file, "utf8");
  const body = prepare(
    SaveDocumentInput,
    {
      slug,
      title: opts.title ?? slug,
      kind: opts.kind,
      content,
      ...(opts.version !== undefined ? { expected_version: Number(opts.version) } : {}),
    },
    ["slug", "kind", "expected_version"],
  );
  const res = await service.callTool("save_document", body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  console.log(
    `✓ Dokumen "${res.document.slug}" ${res.created ? "dibuat" : "diperbarui"} (v${res.document.version}).`,
  );
}

const CONTEXT_SOURCES = new Set<string>(SEARCH_SOURCES);

function normalizeSearchPathPrefix(raw: string): string {
  return raw.replaceAll("\\", "/").trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

function matchesSearchPathPrefix(ref: string, prefix: string): boolean {
  const normalizedRef = ref.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalizedRef === prefix || normalizedRef.startsWith(`${prefix}/`);
}

/** `catenext search` — dokumen, skill, task, dan/atau kode lokal. */
export async function searchShow(
  query: string,
  opts: { source?: string[]; limit?: number; path?: string; compact?: boolean; json?: boolean },
  serviceOverride?: LocalService,
) {
  const wanted = [...new Set(opts.source?.length ? opts.source : SEARCH_SOURCES)];
  for (const source of wanted) {
    if (!CONTEXT_SOURCES.has(source)) {
      throw new PlanningInputError(`Sumber pencarian tidak valid: ${source}.`);
    }
  }
  const pathPrefix = opts.path !== undefined ? normalizeSearchPathPrefix(opts.path) : undefined;
  if (opts.path !== undefined && !pathPrefix) {
    throw new PlanningInputError("--path tidak boleh kosong.");
  }
  const body = prepare(SearchContextInput, { query, sources: wanted, limit: opts.limit }, [
    "sources",
    "limit",
  ]);
  const service = serviceOverride ?? (await cliService(await requireRoot()));
  const context = await service.callTool("search_context", {
    ...body,
    ...(pathPrefix ? { limit: 20 } : {}),
  });
  const filteredHits = pathPrefix
    ? context.hits
        .filter((hit) => matchesSearchPathPrefix(hit.ref, pathPrefix))
        .slice(0, body.limit)
    : context.hits;
  const hits = filteredHits.map((hit) => ({ ...hit, origin: "local" as const }));
  const payload = {
    hits,
    reranked: context.reranked,
    degraded: context.degraded,
  };
  if (opts.json) return console.log(JSON.stringify(payload, null, 2));
  if (hits.length === 0) return console.log("Tidak ada hasil.");
  for (const h of hits) {
    if (opts.compact) {
      const label = h.title && h.title !== h.ref ? `${h.ref} (${h.title})` : h.ref;
      const snippet = h.snippet.replace(/\s+/g, " ").trim().slice(0, 80);
      console.log(`${h.score.toFixed(3)}  [${h.source}]  ${label}  ${snippet}`);
    } else {
      console.log(
        `${h.score.toFixed(3)}  [${h.source}]  ${h.ref}  ${h.title}\n    ${h.snippet.slice(0, 120)}`,
      );
    }
  }
}
