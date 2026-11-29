import {
  REVIEW_CONTEXT_PACK_MAX_BYTES,
  type ReviewContextPack,
  ReviewContextPackSchema,
  type ReviewResult,
} from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";

export type UnsizedReviewContextPack = Omit<ReviewContextPack, "byte_length">;

export function extractReviewerSyncBoardExcerpt(
  content: string,
  taskId: string,
  persona: string | null,
  maxChars: number,
): string | undefined {
  const trimmed = scrubText(content).trim();
  if (!trimmed) return undefined;

  const lines = trimmed.split(/\r?\n/);
  const taskNeedle = taskId.toLowerCase();
  const shortTaskNeedle = taskId.slice(0, 8).toLowerCase();
  const personaNeedle = persona?.toLowerCase();

  const picked: string[] = [];
  let currentHeading: string | undefined;
  let headingIncluded = false;

  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line)) {
      currentHeading = line;
      headingIncluded = false;
      if (/\b(?:decisions|open\s+asks|verified)\b/i.test(line)) {
        picked.push(line);
        headingIncluded = true;
      }
      continue;
    }
    const clean = line.trim();
    if (!clean) continue;
    const low = clean.toLowerCase();
    const matches =
      low.includes(taskNeedle) ||
      (shortTaskNeedle.length >= 8 && low.includes(shortTaskNeedle)) ||
      (personaNeedle ? low.includes(personaNeedle) : false) ||
      /\b(?:decisions|open\s+asks)\b/i.test(clean);
    if (matches || (currentHeading && /\b(?:decisions|open\s+asks)\b/i.test(currentHeading))) {
      if (currentHeading && !headingIncluded) {
        picked.push(currentHeading);
        headingIncluded = true;
      }
      picked.push(line);
    }
  }

  let excerpt = (picked.length > 0 ? picked : lines.filter((l) => l.trim().length > 0))
    .join("\n")
    .trim();
  if (!excerpt) return undefined;
  if (excerpt.length > maxChars) {
    excerpt = `${Array.from(excerpt)
      .slice(0, maxChars - 1)
      .join("")}…`;
  }
  return excerpt;
}

function orderPackFields(pack: UnsizedReviewContextPack, byteLength: number): ReviewContextPack {
  return ReviewContextPackSchema.parse({
    task_id: pack.task_id,
    reviewed_commit_sha: pack.reviewed_commit_sha,
    head_sha: pack.head_sha,
    last_commit_hash: pack.last_commit_hash,
    base_branch: pack.base_branch,
    ...(pack.git_branch !== undefined ? { git_branch: pack.git_branch } : {}),
    diff_meta: pack.diff_meta,
    handoff_decisions: pack.handoff_decisions,
    verification_command: pack.verification_command,
    ...(pack.task_verify_command !== undefined
      ? { task_verify_command: pack.task_verify_command }
      : {}),
    ...(pack.epic_summary_excerpt !== undefined
      ? { epic_summary_excerpt: pack.epic_summary_excerpt }
      : {}),
    ...(pack.sync_board_excerpt !== undefined
      ? { sync_board_excerpt: pack.sync_board_excerpt }
      : {}),
    detail_pointers: pack.detail_pointers,
    byte_length: byteLength,
    ...(pack.truncated ? { truncated: true as const } : {}),
  });
}

function measurePack(
  pack: UnsizedReviewContextPack,
  maxBytes = REVIEW_CONTEXT_PACK_MAX_BYTES,
): { serialized: ReviewContextPack | null; bytes: number } {
  let estimate = Math.min(
    maxBytes,
    Math.max(1, Buffer.byteLength(JSON.stringify({ ...pack, byte_length: 1000 }), "utf8")),
  );
  for (let i = 0; i < 4; i += 1) {
    if (estimate > maxBytes) {
      return { serialized: null, bytes: estimate };
    }
    const candidate = orderPackFields(pack, estimate);
    const actual = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    if (actual === estimate) {
      return { serialized: candidate, bytes: actual };
    }
    estimate = actual;
  }
  if (estimate > maxBytes) {
    return { serialized: null, bytes: estimate };
  }
  const finalCandidate = orderPackFields(pack, estimate);
  const finalBytes = Buffer.byteLength(JSON.stringify(finalCandidate), "utf8");
  return {
    serialized: finalBytes <= maxBytes ? finalCandidate : null,
    bytes: finalBytes,
  };
}

function fitTextPrefix(
  text: string,
  applyPrefix: (prefix: string) => UnsizedReviewContextPack,
  maxBytes: number,
): ReviewContextPack | null {
  const chars = Array.from(text);
  let low = 1;
  let high = chars.length - 1;
  let best: ReviewContextPack | null = null;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const prefix = `${chars.slice(0, mid).join("")}…`;
    const measured = measurePack(applyPrefix(prefix), maxBytes);
    if (measured.serialized && measured.bytes <= maxBytes) {
      best = measured.serialized;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function boundReviewContextPack(
  pack: UnsizedReviewContextPack,
  maxBytes = REVIEW_CONTEXT_PACK_MAX_BYTES,
): ReviewContextPack {
  const initial = measurePack(pack, maxBytes);
  if (initial.serialized && initial.bytes <= maxBytes) {
    return initial.serialized;
  }

  const working: UnsizedReviewContextPack = {
    ...pack,
    diff_meta: {
      ...pack.diff_meta,
      changed_files: [...pack.diff_meta.changed_files],
      ...(pack.diff_meta.scope_drift
        ? {
            scope_drift: {
              ...pack.diff_meta.scope_drift,
              scope_files: [...pack.diff_meta.scope_drift.scope_files],
              in_scope_files: [...pack.diff_meta.scope_drift.in_scope_files],
              out_of_scope_files: [...pack.diff_meta.scope_drift.out_of_scope_files],
              untouched_scope_files: [...pack.diff_meta.scope_drift.untouched_scope_files],
            },
          }
        : {}),
    },
    handoff_decisions: [...pack.handoff_decisions],
    detail_pointers: {
      ...pack.detail_pointers,
      ...(pack.detail_pointers.doc_refs ? { doc_refs: [...pack.detail_pointers.doc_refs] } : {}),
      mcp_tools: [...pack.detail_pointers.mcp_tools],
    },
    truncated: true,
  };

  if (working.sync_board_excerpt) {
    const savedExcerpt = working.sync_board_excerpt;
    delete working.sync_board_excerpt;
    const withoutExcerpt = measurePack(working, maxBytes);
    if (withoutExcerpt.serialized && withoutExcerpt.bytes <= maxBytes) {
      const fitted = fitTextPrefix(
        savedExcerpt,
        (prefix) => ({ ...working, sync_board_excerpt: prefix }),
        maxBytes,
      );
      return fitted ?? withoutExcerpt.serialized;
    }
  }

  if (working.epic_summary_excerpt) {
    const savedEpic = working.epic_summary_excerpt;
    delete working.epic_summary_excerpt;
    const withoutEpic = measurePack(working, maxBytes);
    if (withoutEpic.serialized && withoutEpic.bytes <= maxBytes) {
      const fitted = fitTextPrefix(
        savedEpic,
        (prefix) => ({ ...working, epic_summary_excerpt: prefix }),
        maxBytes,
      );
      return fitted ?? withoutEpic.serialized;
    }
  }

  while (working.diff_meta.changed_files.length > 0) {
    working.diff_meta.changed_files.pop();
    working.diff_meta.files_truncated = true;
    const m = measurePack(working, maxBytes);
    if (m.serialized && m.bytes <= maxBytes) return m.serialized;
  }

  if (working.diff_meta.scope_drift) {
    const drift = working.diff_meta.scope_drift;
    for (const key of [
      "untouched_scope_files",
      "in_scope_files",
      "out_of_scope_files",
      "scope_files",
    ] as const) {
      while (drift[key].length > 0) {
        drift[key].pop();
        const m = measurePack(working, maxBytes);
        if (m.serialized && m.bytes <= maxBytes) return m.serialized;
      }
    }
  }

  while (working.handoff_decisions.length > 0) {
    working.handoff_decisions.pop();
    const m = measurePack(working, maxBytes);
    if (m.serialized && m.bytes <= maxBytes) return m.serialized;
  }
  if (working.detail_pointers.doc_refs) {
    delete working.detail_pointers.doc_refs;
    const m = measurePack(working, maxBytes);
    if (m.serialized && m.bytes <= maxBytes) return m.serialized;
  }

  const fallback = measurePack(working, maxBytes);
  if (fallback.serialized) return fallback.serialized;
  throw new Error("Unable to fit review_context_pack within REVIEW_CONTEXT_PACK_MAX_BYTES");
}

export function withReviewResponseByteLength<T extends Exclude<ReviewResult, { reviews: unknown }>>(
  entry: Omit<T, "byte_length">,
): T & { byte_length: number } {
  let estimate = Math.max(
    1,
    Buffer.byteLength(JSON.stringify({ ...entry, byte_length: 1000 }), "utf8"),
  );
  for (let i = 0; i < 4; i += 1) {
    const candidate = { ...entry, byte_length: estimate };
    const actual = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    if (actual === estimate) return candidate as T & { byte_length: number };
    estimate = actual;
  }
  const finalCandidate = { ...entry, byte_length: estimate };
  return {
    ...entry,
    byte_length: Buffer.byteLength(JSON.stringify(finalCandidate), "utf8"),
  } as T & { byte_length: number };
}
