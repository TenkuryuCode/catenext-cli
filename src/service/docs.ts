import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DOCUMENT_LIMITS,
  DOCUMENT_SECTION_LIMITS,
  type DocumentIndexEntry,
  type DocumentSectionOp,
  DocumentSlugSchema,
  type McpToolOutput,
  PROTECTED_SECTION_PATTERN,
  type ProjectDocument,
} from "@catenext/shared";
import { isMissingFile } from "../core/config.js";
import { scrubText, scrubUrlCredentials } from "../core/scrubber.js";
import type { LocalProject } from "../core/state.js";
import { isInside } from "../init/detect-project.js";
import {
  ARCHIVE_POINTER_PREFIX,
  extractMarkdownOutline,
  extractMarkdownSection,
  findSectionForWrite,
  isArchivePointerSection,
  isDocumentArchived,
  listMarkdownSections,
  type MarkdownSectionBlock,
  recordIndex,
  trailingBlankCount,
} from "./documents-markdown.js";
import { fail, type Parsed, type WorkflowContext } from "./types.js";

export function getDocument(
  wf: WorkflowContext,
  input: Parsed<"get_document">,
): McpToolOutput<"get_document"> {
  const doc =
    wf.project.documents.find((row) => row.slug === input.slug) ??
    fail("not_found", `Dokumen "${input.slug}" tidak ditemukan di proyek ini.`);
  if (input.outline_only) {
    return {
      ...doc,
      content: "",
      outline: extractMarkdownOutline(doc.content),
      truncated: doc.content.length > 0,
    };
  }
  if (input.section !== undefined) {
    const matched = extractMarkdownSection(doc.content, input.section);
    if (!matched) {
      fail("not_found", `Bagian "${input.section}" tidak ditemukan di dokumen "${input.slug}".`, {
        outline: extractMarkdownOutline(doc.content),
      });
    }
    return {
      ...doc,
      content: matched.content,
      section: matched.title,
      truncated: matched.truncated,
    };
  }
  return doc;
}

export function saveDocument(
  wf: WorkflowContext,
  input: Parsed<"save_document">,
): McpToolOutput<"save_document"> {
  const existing = wf.project.documents.find((doc) => doc.slug === input.slug);
  const current = existing?.version ?? 0;
  if ((input.expected_version ?? 0) !== current) {
    fail(
      "document_version_conflict",
      `Dokumen "${input.slug}" saat ini versi ${current}. Baca ulang lalu kirim expected_version yang sesuai (0 = baru).`,
      { current_version: current },
    );
  }
  if (input.op !== undefined && input.section !== undefined) {
    if (!existing) fail("not_found", `Dokumen "${input.slug}" tidak ditemukan di proyek ini.`);
    return saveDocumentSection(wf, existing, { ...input, op: input.op, section: input.section });
  }
  const { title, kind, content } = input;
  if (title === undefined || kind === undefined || content === undefined) {
    fail("invalid_input", "title, kind, dan content wajib untuk simpan dokumen utuh.");
  }
  if (!existing && wf.project.documents.length >= DOCUMENT_LIMITS.perProject)
    fail("document_limit", `Maksimal ${DOCUMENT_LIMITS.perProject} dokumen per proyek.`);
  const doc: ProjectDocument = {
    slug: input.slug,
    title,
    kind,
    content,
    version: current + 1,
    updated_at: wf.iso,
    updated_by: `local@${wf.repo}`,
    size: content.length,
    archived_at: existing?.archived_at ?? null,
  };
  if (existing) Object.assign(existing, doc);
  else wf.project.documents.push(doc);
  wf.dirty();
  return { document: recordIndex(doc), created: !existing };
}

type SectionInput = Parsed<"save_document"> & { op: DocumentSectionOp; section: string };

interface PendingArchive {
  title: string;
  /** Verbatim section text (heading included, separator blank lines excluded). */
  text: string;
  summary: string;
}

function locateSection(doc: ProjectDocument, query: string) {
  const found = findSectionForWrite(doc.content, query);
  if (!found.ok) {
    fail(
      found.reason === "ambiguous" ? "section_ambiguous" : "not_found",
      found.reason === "ambiguous"
        ? `Judul bagian "${query}" muncul lebih dari sekali di "${doc.slug}"; ubah dokumen utuh atau samakan judul unik.`
        : `Bagian "${query}" tidak ditemukan di dokumen "${doc.slug}".`,
      { outline: extractMarkdownOutline(doc.content) },
    );
  }
  if (found.block.level !== 2) {
    fail("invalid_input", "Operasi section hanya mendukung heading Markdown level 2 (##).", {
      outline: extractMarkdownOutline(doc.content),
    });
  }
  return found.block;
}

function hasSectionBoundary(content: string): boolean {
  const heading = extractMarkdownOutline(`${content}\n## Section boundary`).at(-1);
  return heading?.line === content.split("\n").length + 1;
}

function assertSectionBoundary(content: string): void {
  if (!hasSectionBoundary(content)) {
    fail("invalid_section_content", "Konten bagian memuat pagar kode yang tidak ditutup.");
  }
}

/** Content lines for a replace/append, rejecting headings that would split the section. */
function sectionPayload(
  content: string,
  block: MarkdownSectionBlock,
  allowOwnHeading: boolean,
): { lines: string[]; hasHeading: boolean } {
  const lines = content.split("\n");
  assertSectionBoundary(content);
  let hasHeading = false;
  const outline = extractMarkdownOutline(content);
  for (const heading of outline) {
    const isOwn =
      allowOwnHeading &&
      heading.line === 1 &&
      heading.level === block.level &&
      heading.title.trim().toLowerCase() === block.title.trim().toLowerCase();
    if (isOwn) {
      hasHeading = true;
      continue;
    }
    if (heading.level <= block.level) {
      fail(
        "invalid_section_content",
        `Konten bagian "${block.title}" memuat heading "${heading.title}" level ${heading.level}; hanya subheading lebih dalam yang boleh.`,
      );
    }
  }
  return { lines, hasHeading };
}

function defaultSummary(text: string): string {
  const line =
    text
      .split(/\r?\n|[\u2028\u2029]/)
      .slice(1)
      .map((row) => row.trim())
      .find((row) => row.length > 0) ?? "(empty section)";
  const max = DOCUMENT_SECTION_LIMITS.summary;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Stage the original section before replacing it with a retrievable pointer. */
function cutSection(
  lines: string[],
  block: MarkdownSectionBlock,
  stage: (entry: PendingArchive) => string,
  sourceVersion: number,
  iso: string,
  summary?: string,
  onlyIfSmaller = false,
): boolean {
  const textEnd = block.end - trailingBlankCount(lines, block.start, block.end);
  const text = lines.slice(block.start, textEnd).join("\n");
  assertSectionBoundary(text);
  const finalSummary = summary ?? defaultSummary(text);
  const heading = lines[block.start] ?? "";
  const newlineSuffix = heading.endsWith("\r") ? "\r" : "";
  const pointer = (slug: string) =>
    `${ARCHIVE_POINTER_PREFIX}${slug} / ${archiveSectionId(sourceVersion, block.title)} (${iso}): ${finalSummary}${newlineSuffix}`;
  // Use the largest possible archive slug when checking that an automatic move saves space.
  if (
    onlyIfSmaller &&
    bytesOf([heading, newlineSuffix, pointer("x".repeat(64))].join("\n")) >= bytesOf(text)
  ) {
    return false;
  }
  const slug = stage({ title: block.title, text, summary: finalSummary });
  lines.splice(block.start, textEnd - block.start, heading, newlineSuffix, pointer(slug));
  return true;
}

/** Oldest-first `## ` sections that may be auto-archived (unprotected, not yet archived, unique). */
function archiveCandidates(content: string): MarkdownSectionBlock[] {
  const lines = content.split("\n");
  const blocks = listMarkdownSections(content);
  const counts = new Map<string, number>();
  for (const b of blocks) {
    const key = b.title.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return blocks.filter(
    (b) =>
      b.level === 2 &&
      counts.get(b.title.trim().toLowerCase()) === 1 &&
      !PROTECTED_SECTION_PATTERN.test(b.title) &&
      !isArchivePointerSection(lines, b),
  );
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function archiveSlugFor(base: string, index: number): string {
  const slug = index <= 1 ? `${base}-archive` : `${base}-archive-${index}`;
  if (slug.length > 64) {
    fail("invalid_input", `Slug arsip untuk "${base}" melebihi 64 karakter.`);
  }
  return slug;
}

function archiveSectionId(version: number, title: string): string {
  const id = createHash("sha256").update(title).digest("hex").slice(0, 16);
  return `Archived v${version} ${id}`;
}

function renderArchiveEntry(
  entry: PendingArchive,
  sourceSlug: string,
  sourceVersion: number,
  iso: string,
): string {
  const meta = `> Archived from ${sourceSlug} v${sourceVersion} at ${iso}: ${entry.summary}`;
  return `# ${archiveSectionId(sourceVersion, entry.title)}\n\n${meta}\n\n${entry.text}`;
}

/**
 * Plan where each archived entry lands (rollover `<slug>-archive`, `-2`, …) without mutating
 * state; fails with document_limit before any write when new archive docs would exceed the cap.
 */
function createArchivePlan(wf: WorkflowContext, source: ProjectDocument) {
  const writes = new Map<string, { doc?: ProjectDocument; content: string }>();
  const landed: Array<{
    title: string;
    archive_slug: string;
    archive_section: string;
    bytes: number;
  }> = [];
  let index = 1;
  let newDocs = 0;
  const stage = (entry: PendingArchive): string => {
    const text = renderArchiveEntry(entry, source.slug, source.version, wf.iso);
    if (text.length > DOCUMENT_LIMITS.content) {
      fail(
        "document_too_large",
        `Bagian yang diarsipkan melebihi ${DOCUMENT_LIMITS.content} karakter.`,
      );
    }
    for (;;) {
      const slug = archiveSlugFor(source.slug, index);
      const planned = writes.get(slug);
      const doc = planned?.doc ?? wf.project.documents.find((row) => row.slug === slug);
      const base = planned?.content ?? doc?.content ?? "";
      const next = base ? `${base}\n\n${text}` : text;
      if (next.length <= DOCUMENT_LIMITS.content && (!base || hasSectionBoundary(base))) {
        if (
          !planned &&
          !doc &&
          wf.project.documents.length + ++newDocs > DOCUMENT_LIMITS.perProject
        ) {
          fail("document_limit", `Maksimal ${DOCUMENT_LIMITS.perProject} dokumen per proyek.`);
        }
        writes.set(slug, { doc, content: next });
        landed.push({
          title: entry.title,
          archive_slug: slug,
          archive_section: archiveSectionId(source.version, entry.title),
          bytes: bytesOf(entry.text),
        });
        return slug;
      }
      index += 1;
    }
  };
  return { writes, landed, stage };
}

function saveDocumentSection(
  wf: WorkflowContext,
  existing: ProjectDocument,
  input: SectionInput,
): McpToolOutput<"save_document"> {
  const lines = existing.content.split("\n");
  const block = locateSection(existing, input.section);
  const nextVersion = existing.version + 1;
  const { writes, landed, stage } = createArchivePlan(wf, existing);

  if (input.op === "archive") {
    if (isArchivePointerSection(lines, block)) {
      fail("already_archived", `Bagian "${block.title}" sudah diarsipkan.`);
    }
    cutSection(lines, block, stage, existing.version, wf.iso, input.summary);
  } else {
    const content = input.content ?? fail("invalid_input", `op ${input.op} butuh content.`);
    const payload = sectionPayload(content, block, input.op === "replace");
    const blanks = trailingBlankCount(lines, block.start, block.end);
    const textEnd = block.end - blanks;
    const heading = lines[block.start] ?? "";
    const crlf = heading.endsWith("\r");
    const inserted = payload.lines.map((line, index) => {
      const suffix = index + 1 < payload.lines.length || textEnd < lines.length;
      if (suffix && crlf && !line.endsWith("\r")) return `${line}\r`;
      return line;
    });
    if (input.op === "replace") {
      const body = payload.hasHeading ? inserted : [heading, ...inserted];
      lines.splice(block.start, textEnd - block.start, ...body);
    } else {
      assertSectionBoundary(lines.slice(block.start, textEnd).join("\n"));
      const prior = lines[textEnd - 1];
      if (textEnd === lines.length && crlf && prior !== undefined && !prior.endsWith("\r")) {
        lines[textEnd - 1] = `${prior}\r`;
      }
      lines.splice(textEnd, 0, ...inserted);
    }
  }

  let content = lines.join("\n");
  if (input.op !== "archive" && input.auto_archive) {
    for (const candidate of archiveCandidates(content)) {
      if (bytesOf(content) <= DOCUMENT_SECTION_LIMITS.activeBytes) break;
      const work = content.split("\n");
      const fresh = findSectionForWrite(content, candidate.title);
      if (!fresh.ok) continue;
      if (cutSection(work, fresh.block, stage, existing.version, wf.iso, undefined, true)) {
        content = work.join("\n");
      }
    }
  }
  if (content.length > DOCUMENT_LIMITS.content) {
    fail(
      "document_too_large",
      `Dokumen melebihi ${DOCUMENT_LIMITS.content} karakter; arsipkan bagian lama dulu.`,
    );
  }

  const archiveDocs: ProjectDocument[] = [];
  for (const [slug, write] of writes) {
    if (write.doc) {
      Object.assign(write.doc, {
        content: write.content,
        size: write.content.length,
        version: write.doc.version + 1,
        updated_at: wf.iso,
        updated_by: `local@${wf.repo}`,
      });
      archiveDocs.push(write.doc);
    } else {
      const doc: ProjectDocument = {
        slug,
        title: `${existing.title} (archive)`.slice(0, 120),
        kind: existing.kind,
        content: write.content,
        version: 1,
        updated_at: wf.iso,
        updated_by: `local@${wf.repo}`,
        size: write.content.length,
        archived_at: null,
      };
      wf.project.documents.push(doc);
      archiveDocs.push(doc);
    }
  }
  Object.assign(existing, {
    ...(input.title ? { title: input.title } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    content,
    size: content.length,
    version: nextVersion,
    updated_at: wf.iso,
    updated_by: `local@${wf.repo}`,
  });
  wf.dirty();

  const activeBytes = bytesOf(content);
  const overBudget = activeBytes > DOCUMENT_SECTION_LIMITS.activeBytes;
  const candidates = overBudget
    ? archiveCandidates(content)
        .slice(0, DOCUMENT_SECTION_LIMITS.archiveCandidates)
        .map((b) => b.title)
    : [];
  return {
    document: recordIndex(existing),
    created: false,
    section: block.title,
    op: input.op,
    active_bytes: activeBytes,
    over_budget: overBudget,
    ...(overBudget ? { archive_candidates: candidates } : {}),
    ...(landed.length ? { archived: landed } : {}),
    ...(archiveDocs.length ? { archive_documents: archiveDocs.map(recordIndex) } : {}),
  };
}

export function archiveDocument(
  wf: WorkflowContext,
  input: Parsed<"archive_document">,
): McpToolOutput<"archive_document"> {
  const existing =
    wf.project.documents.find((doc) => doc.slug === input.slug) ??
    fail("not_found", `Dokumen "${input.slug}" tidak ditemukan di proyek ini.`);
  if (isDocumentArchived(existing)) {
    fail("already_archived", `Dokumen "${input.slug}" sudah diarsipkan.`);
  }
  Object.assign(existing, {
    archived_at: wf.iso,
    updated_at: wf.iso,
    updated_by: `local@${wf.repo}`,
    version: existing.version + 1,
  });
  wf.dirty();
  return { document: recordIndex(existing) };
}

export function restoreDocument(
  wf: WorkflowContext,
  input: Parsed<"restore_document">,
): McpToolOutput<"restore_document"> {
  const existing =
    wf.project.documents.find((doc) => doc.slug === input.slug) ??
    fail("not_found", `Dokumen "${input.slug}" tidak ditemukan di proyek ini.`);
  if (!isDocumentArchived(existing)) {
    fail("not_archived", `Dokumen "${input.slug}" tidak diarsipkan.`);
  }
  Object.assign(existing, {
    archived_at: null,
    updated_at: wf.iso,
    updated_by: `local@${wf.repo}`,
    version: existing.version + 1,
  });
  wf.dirty();
  return { document: recordIndex(existing) };
}

export interface WriteAdrDocumentOptions {
  root: string;
  slug?: string;
  title: string;
  content: string;
  wf?: WorkflowContext;
  expectedVersion?: number;
}

export interface WriteAdrDocumentResult {
  slug: string;
  path: string;
  absolutePath: string;
  document?: DocumentIndexEntry;
}

/**
 * Safely persist an ADR markdown file under `docs/<slug>.md` (and optionally to WorkflowContext).
 * Rejects path traversal, symlinks, and unscrubbed credentials. Never writes scaffold files.
 */
export interface DocumentMutationTarget {
  project: LocalProject;
  repo: string;
  iso: string;
  dirty: () => void;
}

export interface SyncBoardRoadmapTaskSummary {
  id: string;
  title: string;
  status: string;
  persona: string | null;
  role: string | null;
  dependencies: readonly string[];
}

export interface SyncBoardRoadmapEntry {
  epicId: string;
  epicTitle: string;
  description: string | null;
  tasks: readonly SyncBoardRoadmapTaskSummary[];
  note?: string;
}

function formatSyncBoardRoadmapSection(entry: SyncBoardRoadmapEntry, iso: string): string {
  const lines: string[] = [
    `- Updated: ${iso}`,
    `- Epic: **${scrubText(entry.epicTitle)}** (\`${entry.epicId}\`)`,
  ];
  if (entry.description) {
    lines.push(`- Scope: ${scrubText(entry.description)}`);
  }
  if (entry.note) {
    lines.push(`- Note: ${scrubText(entry.note)}`);
  }
  lines.push(`- Tasks (${entry.tasks.length}):`);
  for (const task of entry.tasks) {
    const owner = task.persona ?? task.role ?? "unassigned";
    const deps =
      task.dependencies.length > 0
        ? ` <- ${task.dependencies.map((d) => d.slice(0, 8)).join(", ")}`
        : "";
    lines.push(
      `  - [${task.status}] \`${task.id.slice(0, 8)}\` ${scrubText(task.title)} (@${owner})${deps}`,
    );
  }
  return lines.join("\n");
}

/**
 * Persist or update the `## ROADMAP` section in the project's `sync-board` document.
 * Creates `sync-board` if missing, appends `## ROADMAP` if absent, or replaces it in place.
 */
export function upsertSyncBoardRoadmapSection(
  target: DocumentMutationTarget,
  entry: SyncBoardRoadmapEntry,
): { slug: string; version: number; section: string; created: boolean } {
  const section = "ROADMAP";
  const body = formatSyncBoardRoadmapSection(entry, target.iso);
  const wf = target as WorkflowContext;
  const existing = target.project.documents.find(
    (doc) => doc.slug === "sync-board" && !doc.archived_at,
  );
  if (!existing) {
    const saved = saveDocument(wf, {
      slug: "sync-board",
      title: "Cross-agent sync board",
      kind: "decision",
      expected_version: 0,
      content: `# Sync board\n\n## ${section}\n\n${body}`,
    });
    return { slug: saved.document.slug, version: saved.document.version, section, created: true };
  }
  if (findSectionForWrite(existing.content, section).ok) {
    const saved = saveDocument(wf, {
      slug: "sync-board",
      section,
      op: "replace",
      content: body,
      expected_version: existing.version,
      auto_archive: true,
    });
    return { slug: saved.document.slug, version: saved.document.version, section, created: false };
  }
  const base = existing.content.trimEnd();
  const nextContent =
    base.length > 0 ? `${base}\n\n## ${section}\n\n${body}` : `## ${section}\n\n${body}`;
  const saved = saveDocument(wf, {
    slug: "sync-board",
    title: existing.title,
    kind: existing.kind,
    content: nextContent,
    expected_version: existing.version,
  });
  return { slug: saved.document.slug, version: saved.document.version, section, created: false };
}

export async function writeAdrDocument(
  options: WriteAdrDocumentOptions,
): Promise<WriteAdrDocumentResult> {
  const slug = options.slug ?? "adr-stack-choice";
  if (!DocumentSlugSchema.safeParse(slug).success) {
    fail("invalid_input", `Slug ADR tidak valid: "${slug}".`);
  }
  const title = options.title.trim();
  const content = options.content.trim();
  if (!title || title.length > 120) {
    fail("invalid_input", "Judul ADR harus diisi (maks 120 karakter).");
  }
  if (!content || content.length > DOCUMENT_LIMITS.content) {
    fail(
      "invalid_input",
      `Konten ADR harus diisi dan tidak melebihi ${DOCUMENT_LIMITS.content} karakter.`,
    );
  }
  if (scrubText(content) !== content || scrubUrlCredentials(content) !== content) {
    fail("invalid_input", "Konten ADR tidak boleh memuat kredensial atau rahasia.");
  }

  const rootCanonical = await realpath(resolve(options.root));
  const docsDir = resolve(rootCanonical, "docs");
  let docsExists = false;
  try {
    const dirStat = await lstat(docsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      fail("invalid_input", "Folder docs/ tidak boleh berupa symlink atau file biasa.");
    }
    const docsCanonical = await realpath(docsDir);
    if (!isInside(rootCanonical, docsCanonical)) {
      fail("invalid_input", "Folder docs/ berada di luar root proyek.");
    }
    docsExists = true;
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const relPath = `docs/${slug}.md`;
  const target = resolve(rootCanonical, relPath);
  if (!isInside(rootCanonical, target)) {
    fail("invalid_input", `Path ADR di luar root proyek: ${relPath}`);
  }
  if (docsExists) {
    try {
      const fileStat = await lstat(target);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        fail("invalid_input", `Target ADR tidak boleh berupa symlink atau direktori: ${relPath}`);
      }
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  } else {
    await mkdir(docsDir, { recursive: true });
  }

  await writeFile(target, `${content}\n`, "utf8");

  let document: DocumentIndexEntry | undefined;
  if (options.wf) {
    const saved = saveDocument(options.wf, {
      slug,
      title,
      kind: "decision",
      content,
      expected_version: options.expectedVersion ?? 0,
    });
    document = saved.document;
  }

  return {
    slug,
    path: relPath,
    absolutePath: target,
    ...(document ? { document } : {}),
  };
}
