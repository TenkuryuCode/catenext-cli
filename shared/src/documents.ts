import { z } from "zod";
import { IsoDateTimeSchema, SlugSchema } from "./common.js";

/**
 * Dokumen proyek lokal: blueprint, ERD, arsitektur, kontrak API, keputusan, runbook.
 * Konteks bersama lintas sesi/IDE/CLI untuk orchestrator. Markdown pendek, bukan source code.
 */
export const DOCUMENT_KINDS = [
  "blueprint",
  "erd",
  "architecture",
  "api_contract",
  "decision",
  "runbook",
  "other",
] as const;
export const DocumentKindSchema = z.enum(DOCUMENT_KINDS);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

export const DOCUMENT_LIMITS = {
  /** Karakter per dokumen (~15k token). Lebih dari itu: pecah per bagian. */
  content: 60_000,
  perProject: 50,
} as const;

export const DocumentSlugSchema = SlugSchema.max(64);

export const DocumentIndexEntrySchema = z.object({
  slug: DocumentSlugSchema,
  title: z.string(),
  kind: DocumentKindSchema,
  version: z.number().int().min(1),
  /** "human:<nama>" atau nama agen (mis. claude-code@be). */
  updated_by: z.string(),
  updated_at: IsoDateTimeSchema,
  /** Panjang isi dalam karakter, agar agen bisa menimbang biaya membaca. */
  size: z.number().int().min(0),
  /** Waktu soft-archive (Epic B); null = dokumen aktif. */
  archived_at: IsoDateTimeSchema.nullable().optional(),
});
export type DocumentIndexEntry = z.infer<typeof DocumentIndexEntrySchema>;

export const ProjectDocumentSchema = DocumentIndexEntrySchema.extend({
  content: z.string(),
});
export type ProjectDocument = z.infer<typeof ProjectDocumentSchema>;

export const DOCUMENT_SECTION_OPS = ["replace", "append", "archive"] as const;
export const DocumentSectionOpSchema = z.enum(DOCUMENT_SECTION_OPS);
export type DocumentSectionOp = z.infer<typeof DocumentSectionOpSchema>;

/** Active-section budget (ADR token-lean: active sync-board <=3KB) and archive limits. */
export const DOCUMENT_SECTION_LIMITS = {
  activeBytes: 3072,
  archiveCandidates: 5,
  summary: 160,
} as const;

/** Headings never chosen as auto-archive candidates (explicit op:"archive" still allowed). */
export const PROTECTED_SECTION_PATTERN = /decision|contract/i;

export const SaveDocumentInput = z
  .object({
    slug: DocumentSlugSchema,
    /** Whole-document save: required. Section ops: optional (keeps current title). */
    title: z.string().trim().min(1).max(120).optional(),
    /** Whole-document save: required. Section ops: optional (keeps current kind). */
    kind: DocumentKindSchema.optional(),
    /**
     * Whole-document save: full markdown. `replace`: new section body (heading line optional).
     * `append`: text appended to the section. `archive`: not allowed.
     */
    content: z.string().trim().min(1).max(DOCUMENT_LIMITS.content).optional(),
    /**
     * Versi yang dibaca penulis. 0 atau kosong hanya untuk dokumen baru.
     * Simpan versi lama ditolak (document_version_conflict) agar sesi lain tidak tertimpa.
     */
    expected_version: z.number().int().min(0).optional(),
    /** Heading title of the one markdown section to change; other sections stay byte-identical. */
    section: z.string().trim().min(1).max(200).optional(),
    /** Section operation; requires `section`. */
    op: DocumentSectionOpSchema.optional(),
    /** `op: "archive"`: one-line summary left in the active doc and on the archive entry. */
    summary: z
      .string()
      .trim()
      .min(1)
      .max(DOCUMENT_SECTION_LIMITS.summary)
      .regex(/^[^\r\n\u2028\u2029]*$/)
      .optional(),
    /**
     * Opt-in: after a section replace/append, move the oldest unprotected sections to
     * `<slug>-archive` until the active doc fits the budget.
     */
    auto_archive: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    const sectionMode = value.section !== undefined || value.op !== undefined;
    if (!sectionMode) {
      for (const key of ["title", "kind", "content"] as const) {
        if (value[key] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `${key} wajib untuk simpan dokumen utuh.`,
          });
        }
      }
      if (value.summary !== undefined || value.auto_archive !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["op"],
          message: "summary/auto_archive butuh section + op.",
        });
      }
      return;
    }
    if (value.section === undefined || value.op === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["section"],
        message: "section dan op harus dikirim bersama.",
      });
      return;
    }
    if (value.expected_version === undefined || value.expected_version < 1) {
      ctx.addIssue({
        code: "custom",
        path: ["expected_version"],
        message: "Operasi section butuh expected_version dari dokumen yang ada (>=1).",
      });
    }
    if (value.op === "archive") {
      if (value.content !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["content"],
          message: "op archive tidak menerima content.",
        });
      }
      if (value.auto_archive !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["auto_archive"],
          message: "auto_archive hanya untuk replace/append.",
        });
      }
    } else if (value.content === undefined) {
      ctx.addIssue({ code: "custom", path: ["content"], message: `op ${value.op} butuh content.` });
    }
  });
export type SaveDocumentInputType = z.infer<typeof SaveDocumentInput>;

export const DocumentHeadingSchema = z.object({
  level: z.number().int().min(1).max(6),
  title: z.string(),
  line: z.number().int().min(1),
});
export type DocumentHeading = z.infer<typeof DocumentHeadingSchema>;

export const GetDocumentInput = z.object({
  slug: DocumentSlugSchema,
  /** Kembalikan hanya daftar heading Markdown tanpa isi lengkap. */
  outline_only: z.boolean().optional(),
  /** Kembalikan hanya bagian Markdown yang cocok dengan judul heading ini. */
  section: z.string().trim().min(1).max(200).optional(),
});

export const GetDocumentOutput = ProjectDocumentSchema.extend({
  outline: z.array(DocumentHeadingSchema).optional(),
  section: z.string().optional(),
  truncated: z.boolean().optional(),
});
export type GetDocumentOutputType = z.infer<typeof GetDocumentOutput>;

export const ArchivedSectionRefSchema = z.object({
  title: z.string(),
  archive_slug: DocumentSlugSchema,
  archive_section: z.string(),
  bytes: z.number().int().min(0),
});

export const SaveDocumentOutput = z.object({
  document: DocumentIndexEntrySchema,
  created: z.boolean(),
  /** Section op applied (absent for whole-document saves). */
  section: z.string().optional(),
  op: DocumentSectionOpSchema.optional(),
  /** Active document bytes (section ops only). */
  active_bytes: z.number().int().min(0).optional(),
  /** True when the active document exceeds DOCUMENT_SECTION_LIMITS.activeBytes. */
  over_budget: z.boolean().optional(),
  /** Oldest unprotected sections suggested for explicit archive (nothing moved). */
  archive_candidates: z.array(z.string()).max(DOCUMENT_SECTION_LIMITS.archiveCandidates).optional(),
  /** Sections moved to the archive doc(s) in this same transaction. */
  archived: z.array(ArchivedSectionRefSchema).optional(),
  /** Archive documents touched (index entries). */
  archive_documents: z.array(DocumentIndexEntrySchema).max(DOCUMENT_LIMITS.perProject).optional(),
});

export const ArchiveDocumentInput = z.object({
  slug: DocumentSlugSchema,
});
export type ArchiveDocumentInputType = z.infer<typeof ArchiveDocumentInput>;

export const ArchiveDocumentOutput = z.object({
  document: DocumentIndexEntrySchema,
});
export type ArchiveDocumentOutputType = z.infer<typeof ArchiveDocumentOutput>;

export const RestoreDocumentInput = z.object({
  slug: DocumentSlugSchema,
});
export type RestoreDocumentInputType = z.infer<typeof RestoreDocumentInput>;

export const RestoreDocumentOutput = z.object({
  document: DocumentIndexEntrySchema,
});
export type RestoreDocumentOutputType = z.infer<typeof RestoreDocumentOutput>;
