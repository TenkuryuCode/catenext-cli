import type { SearchHit, SearchSource } from "@catenext/shared";

export interface LocalSearchItem {
  source: SearchSource;
  ref: string;
  title: string;
  text: string;
}

/** Max snippet length in UTF-16 code units, ellipsis markers included (cf. 240-char epic_summary). */
export const LOCAL_SNIPPET_MAX_CHARS = 280;
/** Context kept before the first matched term. */
const SNIPPET_LEAD_CHARS = 60;
/** How far a cut may move to land on a word boundary instead of mid-word. */
const WORD_SNAP_CHARS = 24;
const ELLIPSIS = "…";

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Window `text` (already whitespace-collapsed) around a match. The result, including any
 * leading/trailing ellipsis, never exceeds `max`; cuts prefer whitespace and never split a
 * surrogate pair.
 */
export function clipSnippet(
  text: string,
  matchAt: number,
  matchLen: number,
  max: number = LOCAL_SNIPPET_MAX_CHARS,
): string {
  if (text.length <= max) return text;
  const at = Math.min(Math.max(0, matchAt), text.length);
  const matchEnd = Math.min(text.length, at + matchLen);
  let start = Math.max(0, at - SNIPPET_LEAD_CHARS);
  // Match near the end: pull the window back so the full budget is used.
  if (start > 0 && text.length - start < max - 1) start = text.length - (max - 1);
  if (start > 0) {
    const space = text.slice(start, Math.min(at, start + WORD_SNAP_CHARS)).search(/\s/);
    if (space !== -1) start += space + 1;
    if (isLowSurrogate(text.charCodeAt(start))) start += 1;
  }
  const prefix = start > 0 ? ELLIPSIS : "";
  let end = start + max - prefix.length;
  let suffix = "";
  if (end < text.length) {
    suffix = ELLIPSIS;
    end -= suffix.length;
    const floor = Math.max(matchEnd, end - WORD_SNAP_CHARS);
    const space = text.lastIndexOf(" ", end);
    if (space >= floor && space > start) end = space;
    if (isLowSurrogate(text.charCodeAt(end))) end -= 1;
  } else {
    end = text.length;
  }
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

const words = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/** Rank exact token matches; title hits weigh more. No provider, external cache or fuzzy claims. */
export function searchLocalContext(
  query: string,
  items: LocalSearchItem[],
  limit: number,
): SearchHit[] {
  const terms = [...new Set(words(query))];
  if (terms.length === 0) return [];
  return items
    .flatMap(({ text, ...item }) => {
      const tokens = new Set(words(text));
      const title = new Set(words(item.title));
      const score = terms.reduce(
        (sum, term) => sum + (title.has(term) ? 2 : 0) + (tokens.has(term) ? 1 : 0),
        0,
      );
      if (!score) return [];
      const compact = text.replace(/\s+/g, " ").trim();
      const lower = compact.toLowerCase();
      let matchAt = -1;
      let matchLen = 0;
      for (const term of terms) {
        const index = lower.indexOf(term);
        if (index !== -1 && (matchAt === -1 || index < matchAt)) {
          matchAt = index;
          matchLen = term.length;
        }
      }
      const snippet = clipSnippet(compact, Math.max(0, matchAt), matchLen);
      return [{ ...item, score: score / (3 * terms.length), snippet }];
    })
    .sort(
      (a, b) => b.score - a.score || a.source.localeCompare(b.source) || a.ref.localeCompare(b.ref),
    )
    .slice(0, limit);
}
