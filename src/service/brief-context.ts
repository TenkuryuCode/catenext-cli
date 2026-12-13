/**
 * Context helpers for `catenext task brief`: the orchestrator compiles everything a subagent needs
 * into one message, so the subagent never queries Catenext or re-reads project context.
 */
import type { DatabaseSync } from "node:sqlite";
import type { ProjectDocument } from "@catenext/shared";
import { toPosix } from "../core/paths.js";
import { scrubText } from "../core/scrubber.js";
import type { LocalTask } from "../core/state.js";
import { getGraphCounts, symbolSearch } from "../db/graph-index.js";
import { extractMarkdownOutline, extractMarkdownSection } from "./documents-markdown.js";

const DOC_HINTS_MAX_BYTES = 400;
const FALLBACK_SEED_LIMIT = 5;
const SYNC_BOARD_EXCERPT_MAX_CHARS = 400;

/** Pointer to a project document a task references (outline or matched section, never the body). */
export interface BriefDocHint {
  slug: string;
  title?: string;
  kind?: string;
  section?: string;
  excerpt?: string;
}

function shrinkTextPrefix(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return "…".slice(0, maxChars);
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

export function extractBacktickedIdentifiers(instruction: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of instruction.matchAll(/`([^`\r\n]{2,120})`/g)) {
    const raw = (match[1] ?? "").trim().replace(/\(\)$/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]{1,79}$/.test(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= 12) break;
  }
  return out;
}

export function resolveSeedPaths({
  db,
  projectId,
  task,
  tasks,
}: {
  db: DatabaseSync;
  projectId: string;
  task: LocalTask;
  tasks: ReadonlyMap<string, LocalTask>;
}): string[] {
  if (task.scope_files && task.scope_files.length > 0) {
    return task.scope_files.slice(0, FALLBACK_SEED_LIMIT);
  }
  const seeds: string[] = [];
  const pushSeed = (raw: string) => {
    const normalized = toPosix(raw).trim().replace(/^\.\//, "");
    if (normalized && !seeds.includes(normalized)) seeds.push(normalized);
  };
  for (const depId of task.dependencies ?? []) {
    const dep = tasks.get(depId);
    for (const file of dep?.handoff?.files_modified ?? []) {
      pushSeed(file);
      if (seeds.length >= FALLBACK_SEED_LIMIT) return seeds;
    }
  }
  const identifiers = extractBacktickedIdentifiers(task.instruction);
  if (identifiers.length > 0 && getGraphCounts(db, projectId).files > 0) {
    for (const ident of identifiers) {
      const hits = symbolSearch(db, projectId, {
        query: ident,
        match: "exact",
        limit: 3,
      });
      for (const hit of hits) {
        pushSeed(hit.path);
        if (seeds.length >= FALLBACK_SEED_LIMIT) return seeds;
      }
    }
  }
  return seeds;
}

function compactSnippet(text: string, maxChars: number): string {
  const normalized = scrubText(text).replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return shrinkTextPrefix(normalized, maxChars);
}

export function buildDocHints(
  documents: readonly ProjectDocument[],
  docRefs: readonly string[] | undefined,
): BriefDocHint[] | undefined {
  if (!docRefs?.length) return undefined;
  const visible = documents.filter((d) => !d.archived_at);
  if (visible.length === 0) return undefined;

  const hints: BriefDocHint[] = [];
  const seenSlugs = new Set<string>();
  for (const rawRef of docRefs) {
    const trimmed = rawRef.trim();
    if (!trimmed) continue;
    const hashIdx = trimmed.indexOf("#");
    const docQuery = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
    const sectionQuery = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
    if (!docQuery) continue;

    const docNeedle = docQuery.toLowerCase();
    let doc =
      visible.find((d) => d.slug.toLowerCase() === docNeedle) ??
      visible.find((d) => d.title.toLowerCase() === docNeedle);
    let matchedHeadingQuery = sectionQuery;
    if (!doc && !sectionQuery) {
      doc = visible.find((d) => extractMarkdownSection(d.content, docQuery) !== null);
      if (doc) matchedHeadingQuery = docQuery;
    }
    if (!doc || seenSlugs.has(doc.slug)) continue;
    seenSlugs.add(doc.slug);

    const headings = extractMarkdownOutline(doc.content);
    const bytes = Buffer.byteLength(doc.content, "utf8");
    const matchedSection = matchedHeadingQuery
      ? extractMarkdownSection(doc.content, matchedHeadingQuery)
      : null;
    const section = matchedSection?.title ?? headings[0]?.title;
    let excerpt: string;
    if (matchedSection) {
      const snippet = compactSnippet(matchedSection.content, 160);
      excerpt = shrinkTextPrefix(snippet ? `${snippet} (${bytes} B)` : `(${bytes} B)`, 240);
    } else if (headings.length > 0) {
      const outline = headings
        .slice(0, 6)
        .map((h) => h.title)
        .join(" · ");
      excerpt = shrinkTextPrefix(`${outline} (${bytes} B)`, 240);
    } else {
      const snippet = compactSnippet(doc.content, 120);
      excerpt = shrinkTextPrefix(snippet ? `${snippet} (${bytes} B)` : `(${bytes} B)`, 240);
    }

    const hint: BriefDocHint = {
      slug: shrinkTextPrefix(scrubText(doc.slug), 160),
      ...(doc.title ? { title: shrinkTextPrefix(scrubText(doc.title), 120) } : {}),
      ...(doc.kind ? { kind: shrinkTextPrefix(scrubText(doc.kind), 40) } : {}),
      ...(section ? { section: shrinkTextPrefix(scrubText(section), 120) } : {}),
      ...(excerpt ? { excerpt: shrinkTextPrefix(excerpt, 400) } : {}),
    };
    hints.push(hint);
    if (hints.length >= 5) break;
  }

  if (hints.length === 0) return undefined;
  const fitsDocHints = (candidate: BriefDocHint[]) =>
    Buffer.byteLength(JSON.stringify(candidate), "utf8") <= DOC_HINTS_MAX_BYTES;
  if (fitsDocHints(hints)) return hints;

  let fitted = hints.map((h) =>
    h.excerpt ? { ...h, excerpt: shrinkTextPrefix(h.excerpt, 100) } : h,
  );
  if (fitsDocHints(fitted)) return fitted;
  fitted = fitted.map(({ excerpt: _excerpt, ...h }) => h);
  if (fitsDocHints(fitted)) return fitted;
  fitted = fitted.map(({ title: _title, kind: _kind, ...h }) => h);
  if (fitsDocHints(fitted)) return fitted;
  fitted = fitted.map(({ section: _section, ...h }) => h);
  while (fitted.length > 0 && !fitsDocHints(fitted)) {
    fitted = fitted.slice(0, -1);
  }
  return fitted.length > 0 ? fitted : undefined;
}

export function extractSyncBoardExcerpt(
  content: string,
  taskId: string,
  persona: string | null,
): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;

  const lines = trimmed.split(/\r?\n/);
  const blocks: Array<{ heading?: string; body: string[] }> = [];
  let current: { heading?: string; body: string[] } = { body: [] };
  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line)) {
      if (current.heading || current.body.length > 0) blocks.push(current);
      current = { heading: line, body: [] };
    } else {
      current.body.push(line);
    }
  }
  if (current.heading || current.body.length > 0) blocks.push(current);

  const taskNeedle = taskId.toLowerCase();
  const matchesTask = (line: string) => line.toLowerCase().includes(taskNeedle);
  // Persona aliases are slugs. A match may not be part of a longer slug.
  const personaPattern = persona
    ? new RegExp(`(?<![a-z0-9_-])${persona}(?![a-z0-9_-])`, "i")
    : undefined;
  const sharedContext = /\b(?:decisions|open\s+asks)\b/i;

  const taskLines: string[] = [];
  const picked: string[] = [];
  for (const block of blocks) {
    const heading = block.heading;
    const body = block.body.filter((line) => line.trim().length > 0);
    if (heading && matchesTask(heading)) {
      taskLines.push(heading, ...body);
      continue;
    }
    const sharedSection = heading !== undefined && sharedContext.test(heading);
    const matchingLines: string[] = [];
    for (const line of body) {
      if (matchesTask(line)) taskLines.push(line);
      else if (sharedSection || sharedContext.test(line) || personaPattern?.test(line)) {
        matchingLines.push(line);
      }
    }
    if (sharedSection || matchingLines.length > 0) {
      if (heading) picked.push(heading);
      picked.push(...matchingLines);
    }
  }

  const selected = [...taskLines, ...picked];
  // Only lines about this task, its persona, or shared decisions; never the whole board.
  let excerpt = selected.join("\n").trim();
  if (!excerpt) return undefined;
  if (excerpt.length > SYNC_BOARD_EXCERPT_MAX_CHARS)
    excerpt = `${excerpt.slice(0, SYNC_BOARD_EXCERPT_MAX_CHARS - 1)}…`;
  return excerpt;
}
