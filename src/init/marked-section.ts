import { ConfigError } from "../core/config.js";

/**
 * The one mechanism for managed blocks in files the user owns (AGENTS.md, CLAUDE.md, pointers).
 * A marker counts only as a whole line outside a closed code fence, so prose and examples that
 * mention it are ignored. Anything but one start followed by one end is `broken`: callers must
 * leave the file alone, because guessing the extent could delete user text.
 */
export type SectionLocation =
  | { state: "absent" }
  | { state: "found"; from: number; to: number }
  | { state: "broken"; reason: string };

export interface TextLine {
  text: string;
  /** Offset of the first character, of the end of the text, and of the next line. */
  from: number;
  end: number;
  next: number;
  fenced: boolean;
}

/** Split into lines with offsets. `openFence` is set when the last code fence is never closed. */
export function scanLines(source: string): { lines: TextLine[]; openFence: boolean } {
  const lines: TextLine[] = [];
  for (const match of source.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    if (match[0] === "") continue;
    const text = match[1] ?? "";
    const from = match.index;
    lines.push({
      text,
      from,
      end: from + text.length,
      next: from + match[0].length,
      fenced: false,
    });
  }
  let open: { index: number; char: string; length: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.text);
    const run = fence?.[1] ?? "";
    const info = fence?.[2] ?? "";
    if (!open) {
      const char = run.charAt(0);
      if (run && !(char === "`" && info.includes("`"))) open = { index, char, length: run.length };
    } else if (run.startsWith(open.char) && run.length >= open.length && info.trim() === "") {
      for (const inside of lines.slice(open.index, index + 1)) inside.fenced = true;
      open = undefined;
    }
  }
  return { lines, openFence: open !== undefined };
}

export function isMarkerLine(line: TextLine, marker: string): boolean {
  return !line.fenced && /^ {0,3}\S/.test(line.text) && line.text.trim() === marker;
}

export function locateSection(source: string, start: string, end: string): SectionLocation {
  const { lines } = scanLines(source);
  const starts = lines.filter((line) => isMarkerLine(line, start));
  const ends = lines.filter((line) => isMarkerLine(line, end));
  const [first] = starts;
  const [last] = ends;
  if (!first && !last) return { state: "absent" };
  if (!first) return { state: "broken", reason: `\`${end}\` tanpa \`${start}\`` };
  if (!last) return { state: "broken", reason: `\`${start}\` tanpa \`${end}\`` };
  if (starts.length > 1 || ends.length > 1)
    return { state: "broken", reason: `penanda \`${start}\` atau \`${end}\` ganda` };
  if (last.from < first.from)
    return { state: "broken", reason: `\`${end}\` berada sebelum \`${start}\`` };
  return { state: "found", from: first.from, to: last.end };
}

export const eolOf = (source: string) => (source.includes("\r\n") ? "\r\n" : "\n");

/** Generated text uses LF; write it with the line endings of the file it goes into. */
export const withEol = (text: string, source: string) =>
  text.replace(/\r\n?|\n/g, () => eolOf(source));

/**
 * Append a block after one blank line. A missing final newline stays missing, which is how
 * `cutSection` can give back the exact original bytes.
 */
export function appendSection(source: string, block: string): string {
  const eol = eolOf(source);
  if (source === "") return block;
  const closed = /[\r\n]$/.test(source);
  return `${source}${closed ? eol : `${eol}${eol}`}${withEol(block, source)}${closed ? eol : ""}`;
}

/** Remove a located block with the separator `appendSection` added; every other byte stays. */
export function cutSection(source: string, { from, to }: { from: number; to: number }): string {
  const eol = eolOf(source);
  const dropStart = (text: string) => text.replace(/^(?:\r\n|\n|\r)/, "");
  const dropEnd = (text: string) => text.replace(/(?:\r\n|\n|\r)$/, "");
  const before = source.slice(0, from);
  const after = source.slice(to);
  if (after === "") return dropEnd(dropEnd(before));
  if (before === "") return dropStart(dropStart(after));
  return (before.endsWith(eol + eol) ? dropEnd(before) : before) + dropStart(after);
}

export function brokenSectionMessage(path: string, reason: string): string {
  return `${path}: penanda blok Catenext rusak (${reason}). File tidak diubah; perbaiki atau hapus baris penanda itu, lalu ulangi.`;
}

/** Insert or replace a marker-delimited block in a markdown file. Refuses broken markers. */
export function upsertMarkedSection(
  source: string | null,
  startMarker: string,
  endMarker: string,
  block: string,
  defaultHeading: string,
): string {
  if (source === null || source.trim() === "") return `${defaultHeading}\n\n${block}\n`;
  const found = locateSection(source, startMarker, endMarker);
  if (found.state === "broken")
    throw new ConfigError(brokenSectionMessage(defaultHeading.replace(/^#\s*/, ""), found.reason));
  if (found.state === "found")
    return source.slice(0, found.from) + withEol(block, source) + source.slice(found.to);
  const eol = eolOf(source);
  const sep = source.endsWith(`${eol}${eol}`) ? "" : source.endsWith(eol) ? eol : `${eol}${eol}`;
  return `${source}${sep}${withEol(block, source)}${eol}`;
}

/** Remove a marker-delimited block; null if only the default heading remains. */
export function removeMarkedSection(
  source: string,
  startMarker: string,
  endMarker: string,
  defaultHeading: string,
): string | null {
  const found = locateSection(source, startMarker, endMarker);
  if (found.state !== "found") return source;
  const out = cutSection(source, found);
  const rest = out.trim();
  return rest === "" || rest === defaultHeading ? null : out;
}
