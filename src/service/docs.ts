import { DOCUMENT_LIMITS, type McpToolOutput, type ProjectDocument } from "@catenext/shared";
import {
  extractMarkdownOutline,
  extractMarkdownSection,
  isDocumentArchived,
  recordIndex,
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
  if (!existing && wf.project.documents.length >= DOCUMENT_LIMITS.perProject)
    fail("document_limit", `Maksimal ${DOCUMENT_LIMITS.perProject} dokumen per proyek.`);
  const doc: ProjectDocument = {
    slug: input.slug,
    title: input.title,
    kind: input.kind,
    content: input.content,
    version: current + 1,
    updated_at: wf.iso,
    updated_by: `local@${wf.repo}`,
    size: input.content.length,
    archived_at: existing?.archived_at ?? null,
  };
  if (existing) Object.assign(existing, doc);
  else wf.project.documents.push(doc);
  wf.dirty();
  return { document: recordIndex(doc), created: !existing };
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
