import {
  type DocumentHeading,
  DocumentIndexEntrySchema,
  type ProjectDocument,
} from "@catenext/shared";

export function recordIndex(doc: ProjectDocument) {
  return DocumentIndexEntrySchema.parse(doc);
}

export function isDocumentArchived(doc: ProjectDocument): boolean {
  return doc.archived_at != null && doc.archived_at.length > 0;
}

export function filterVisibleDocuments(
  documents: ProjectDocument[],
  includeArchived?: boolean,
): ProjectDocument[] {
  if (includeArchived) return documents;
  return documents.filter((doc) => !isDocumentArchived(doc));
}

export function extractMarkdownOutline(content: string): DocumentHeading[] {
  const headings: DocumentHeading[] = [];
  const lines = content.split(/\r?\n/);
  let fence: { char: "`" | "~"; len: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const marker = fenceMatch?.[1];
    const tail = fenceMatch?.[2] ?? "";
    if (fence) {
      if (marker?.[0] === fence.char && marker.length >= fence.len && !tail.trim()) {
        fence = null;
      }
      continue;
    }
    if (marker && (marker[0] === "~" || !tail.includes("`"))) {
      fence = { char: marker[0] as "`" | "~", len: marker.length };
      continue;
    }
    const headingMatch = line.match(/^ {0,3}(#{1,6})([ \t].*|\s*)$/);
    if (!headingMatch) continue;
    const hashes = headingMatch[1];
    const title = headingMatch[2]?.trimEnd().replace(/\s#+$/, "").trim();
    if (!hashes || !title) continue;
    headings.push({ level: hashes.length, title, line: i + 1 });
  }
  return headings;
}

export function extractMarkdownSection(
  content: string,
  sectionQuery: string,
): { title: string; content: string; truncated: boolean } | null {
  const headings = extractMarkdownOutline(content);
  const needle = sectionQuery
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .toLowerCase();
  if (!needle) return null;
  const matched =
    headings.find((h) => h.title.trim().toLowerCase() === needle) ??
    headings.find((h) => h.title.trim().toLowerCase().includes(needle));
  if (!matched) return null;
  const nextHeading = headings.find((h) => h.line > matched.line && h.level <= matched.level);
  const lines = content.split(/\r?\n/);
  const startIdx = matched.line - 1;
  const endIdx = nextHeading ? nextHeading.line - 1 : lines.length;
  const slice = lines.slice(startIdx, endIdx).join("\n").trimEnd();
  return {
    title: matched.title,
    content: slice,
    truncated: slice.length < content.length,
  };
}

/** One markdown section located by line indices over `content.split("\n")` (end exclusive). */
export interface MarkdownSectionBlock {
  title: string;
  level: number;
  start: number;
  end: number;
}

function normalizeTitle(title: string): string {
  return title
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .trim()
    .toLowerCase();
}

/** Every heading as a block that runs until the next heading of the same or higher level. */
export function listMarkdownSections(content: string): MarkdownSectionBlock[] {
  const headings = extractMarkdownOutline(content);
  const total = content.split("\n").length;
  const nextHeadingByLevel = Array.from({ length: 7 }, () => total);
  const sections: MarkdownSectionBlock[] = [];
  for (const { title, level, line } of headings.reverse()) {
    const start = line - 1;
    const end = Math.min(...nextHeadingByLevel.slice(1, level + 1));
    sections.push({ title, level, start, end });
    nextHeadingByLevel[level] = start;
  }
  return sections.reverse();
}

/**
 * Exact (case-insensitive) heading match for writes. Never guesses: substring matches are not
 * used and duplicate titles are reported as ambiguous.
 */
export function findSectionForWrite(
  content: string,
  query: string,
): { ok: true; block: MarkdownSectionBlock } | { ok: false; reason: "not_found" | "ambiguous" } {
  const needle = normalizeTitle(query);
  const matches = listMarkdownSections(content).filter((s) => normalizeTitle(s.title) === needle);
  if (matches.length === 0) return { ok: false, reason: "not_found" };
  if (matches.length > 1) return { ok: false, reason: "ambiguous" };
  return { ok: true, block: matches[0] as MarkdownSectionBlock };
}

/** Lines (from the end of a block) that are blank, kept as the separator before the next section. */
export function trailingBlankCount(lines: string[], start: number, end: number): number {
  let n = 0;
  for (let i = end - 1; i > start && (lines[i] ?? "").trim() === ""; i -= 1) n += 1;
  return n;
}

export const ARCHIVE_POINTER_PREFIX = "> Archived to ";

/** A section whose body is only an archive pointer (already archived). */
export function isArchivePointerSection(lines: string[], block: MarkdownSectionBlock): boolean {
  const body = lines
    .slice(block.start + 1, block.end)
    .map((line) => line.trim())
    .filter(Boolean);
  return body.length > 0 && body.every((line) => line.startsWith(ARCHIVE_POINTER_PREFIX));
}
