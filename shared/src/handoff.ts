import { z } from "zod";
import { estimateTokens } from "./common.js";
import { PullRequestRefSchema } from "./review.js";

/** Batas payload handoff agar tetap ~300–600 token. */
export const HANDOFF_LIMITS = {
  maxFilesModified: 15,
  maxPathLength: 200,
  maxKeyDecisions: 5,
  maxKeyDecisionLength: 150,
  maxVerificationCommandLength: 300,
  maxNotesLength: 500,
  maxSymbolDiffEntries: 20,
  maxSymbolDiffEntryLength: 160,
  maxSymbolDiffBytes: 1200,
  maxTokens: 600,
} as const;

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const CODE_FENCE = /```/;
const CODE_DECLARATION = /^(?:const|let|var)\s+[$\p{ID_Start}][$\p{ID_Continue}]*\s*=/u;
const PATH_CONTROL_OR_LINE_BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const FilePathSchema = z
  .string()
  .min(1)
  .max(HANDOFF_LIMITS.maxPathLength)
  .refine(
    (path) =>
      path.trim().length > 0 &&
      !PATH_CONTROL_OR_LINE_BREAK.test(path) &&
      !CODE_FENCE.test(path) &&
      !CODE_DECLARATION.test(path.trimStart()),
    "Isi path file tanpa karakter kontrol, baris baru, atau potongan kode",
  );

const NoCodeText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !CODE_FENCE.test(s), "Jangan menempelkan blok kode; cukup rujuk path file");

/**
 * Ringkasan handoff terstruktur. Tidak pernah string bebas: agen berikutnya harus bisa
 * langsung tahu file mana yang berubah, keputusan apa yang diambil, dan cara memverifikasi.
 */
export const HandoffSummarySchema = z
  .object({
    files_modified: z.array(FilePathSchema).max(HANDOFF_LIMITS.maxFilesModified),
    key_decisions: z
      .array(NoCodeText(HANDOFF_LIMITS.maxKeyDecisionLength))
      .max(HANDOFF_LIMITS.maxKeyDecisions),
    verification_command: z
      .string()
      .min(1)
      .max(HANDOFF_LIMITS.maxVerificationCommandLength)
      .nullable(),
    notes_for_next_agent: NoCodeText(HANDOFF_LIMITS.maxNotesLength),
    symbol_diff: z
      .array(NoCodeText(HANDOFF_LIMITS.maxSymbolDiffEntryLength))
      .max(HANDOFF_LIMITS.maxSymbolDiffEntries)
      .refine(
        (entries) => utf8ByteLength(JSON.stringify(entries)) <= HANDOFF_LIMITS.maxSymbolDiffBytes,
        `symbol_diff melebihi ${HANDOFF_LIMITS.maxSymbolDiffBytes} byte`,
      )
      .optional(),
    pull_request: PullRequestRefSchema.optional(),
    git_branch: z.string().min(1).max(255),
    last_commit_hash: z.string().regex(/^[0-9a-f]{7,64}$/, "Hash commit git (hex, 7–64 karakter)"),
  })
  .refine((h) => !h.pull_request || h.last_commit_hash === h.pull_request.head_sha, {
    message: "SHA handoff harus sama dengan head SHA PR.",
  })
  .refine((h) => estimateHandoffTokens(h) <= HANDOFF_LIMITS.maxTokens, {
    message: `Ringkasan handoff melebihi ~${HANDOFF_LIMITS.maxTokens} token; ringkas lagi`,
  });

export type HandoffSummary = z.infer<typeof HandoffSummarySchema>;

export function estimateHandoffTokens(h: {
  files_modified: string[];
  key_decisions: string[];
  verification_command: string | null;
  notes_for_next_agent: string;
  symbol_diff?: string[];
  git_branch: string;
  last_commit_hash: string;
}): number {
  const { symbol_diff: _symbolDiff, ...core } = h;
  return estimateTokens(JSON.stringify(core));
}

/**
 * Bukti verifikasi handoff: `verification_command` wajib memuat ringkasan hasil test nyata
 * (angka lulus/gagal), bukan sekadar nama perintah. Contoh valid:
 * "pnpm --filter catenext test: 42 passed, 0 failed" atau "Tests 12 passed (12)".
 */
const COUNT_THEN_WORD =
  /(?:^|[^\p{L}\p{N}])\d+\s*(?:tests?\s+|tes\s+)?(?:passed|passing|pass|ok|lulus|failed|failing|fail|gagal|skipped|errors?)(?![\p{L}\p{N}])/iu;
const WORD_THEN_COUNT =
  /(?:^|[^\p{L}\p{N}])(?:passed|passing|pass|lulus|failed|failing|fail|gagal|tests?|tes)\s*[:=]\s*\d+/iu;

/** `null` bila `verification_command` memuat ringkasan test nyata; selain itu pesan alasan. */
export function handoffVerifyEvidenceIssue(value: string | null | undefined): string | null {
  const text = value?.trim() ?? "";
  if (!text) {
    return "--verify / verification_command wajib: sertakan perintah dan ringkasan hasil test nyata, mis. 'pnpm test: 42 passed, 0 failed'.";
  }
  if (!COUNT_THEN_WORD.test(text) && !WORD_THEN_COUNT.test(text)) {
    return "verification_command harus memuat ringkasan hasil test nyata dengan jumlah lulus/gagal, mis. 'pnpm test: 42 passed, 0 failed'; nama perintah saja tidak cukup.";
  }
  return null;
}
