import { scrubText } from "./scrubber.js";

export interface TruncateVerifyOptions {
  /** Maximum UTF-8 byte length of the returned output (default: 2048). */
  maxBytes?: number;
  /** Maximum number of workspace stack frames to retain (default: 15). */
  maxStackLines?: number;
}

export const DEFAULT_VERIFY_MAX_BYTES = 2048;
export const DEFAULT_VERIFY_MAX_STACK_LINES = 15;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_PATTERN = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`,
  "g",
);

const PASSING_TEST_LINE = /^\s*(?:(?:✓|✔|√)\s+|PASS\s+|ok\s+)/;
const FAILURE_MENTION = /\b(?:fail(?:ed|ing|ure)?|error)\b/i;

const STACK_FRAME_LINE = /^(?:\s+at\s+|\s*❯\s+\S+.*:\d+)/;
const INTERNAL_STACK_FRAME = /(?:node_modules[/\\]|node:internal\/|\(internal\/)/i;

const TS_DIAGNOSTIC_LINE = /\berror TS\d+:/;
const FAILURE_HEADER_LINE =
  /^\s*(?:FAIL(?:ED)?\s+|(?:×|✕|✖|●)\s+|⎯+.*Failed.*⎯+|(?:Expected|Received|Actual|Diff)\b|[-+]\s+\S)/;
const ERROR_TYPE_LINE =
  /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|ZodError|AggregateError|Error)\s*:/;
const BIOME_DIAGNOSTIC_LINE = /\blint\/\S+/;

const SUMMARY_FOOTER_LINE =
  /^\s*(?:Test Files\s+|Test Suites:\s*|Tests:?\s+\d|Snapshots:?\s+|Errors\s+\d|Duration\s+\d|Time:\s+|Start at\s+|Found \d+ (?:error|warning)s?\b|Checked \d+ files?\b|(?:#|ℹ)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|\d+\s+(?:passing|failing|passed|failed)\b|ELIFECYCLE\s+Command failed)/i;

/** Strip ANSI escape codes (CSI, OSC, and 2-byte ESC sequences). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** True if text contains ANSI escape sequences. */
export function hasAnsi(text: string): boolean {
  ANSI_PATTERN.lastIndex = 0;
  return ANSI_PATTERN.test(text);
}

function isPassingTestLine(line: string): boolean {
  return PASSING_TEST_LINE.test(line) && !FAILURE_MENTION.test(line);
}

function isStackFrame(line: string): boolean {
  return STACK_FRAME_LINE.test(line);
}

function isInternalStackFrame(line: string): boolean {
  return isStackFrame(line) && INTERNAL_STACK_FRAME.test(line);
}

function isSummaryFooterLine(line: string): boolean {
  return SUMMARY_FOOTER_LINE.test(line);
}

function isHighSignalLine(line: string): boolean {
  return (
    TS_DIAGNOSTIC_LINE.test(line) ||
    FAILURE_HEADER_LINE.test(line) ||
    ERROR_TYPE_LINE.test(line) ||
    BIOME_DIAGNOSTIC_LINE.test(line) ||
    isStackFrame(line) ||
    isSummaryFooterLine(line)
  );
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (byteLen(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLen(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return text.slice(0, lo);
}

function hardCapUtf8(text: string, maxBytes: number): string {
  if (byteLen(text) <= maxBytes) return text;
  const suffix = "...";
  if (maxBytes <= suffix.length) return sliceUtf8Bytes(text, maxBytes);
  return `${sliceUtf8Bytes(text, maxBytes - suffix.length)}${suffix}`;
}

function extractTrailingFooter(lines: string[]): { body: string[]; footer: string[] } {
  let footerStart = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      if (footerStart < lines.length) break;
      continue;
    }
    if (isSummaryFooterLine(line)) {
      footerStart = i;
    } else {
      break;
    }
  }
  if (footerStart >= lines.length) {
    return { body: lines, footer: [] };
  }
  const body = lines.slice(0, footerStart);
  while (body.length > 0 && (body[body.length - 1] ?? "").trim() === "") {
    body.pop();
  }
  const footer = lines.slice(footerStart).filter((l) => l.trim() !== "");
  return { body, footer };
}

function omittedMarker(count: number): string {
  return `... [${count} ${count === 1 ? "line" : "lines"} omitted] ...`;
}

/**
 * Compact noisy test & build command outputs (vitest, jest, tsc, biome, node) into a
 * high-signal, secret-scrubbed, byte-bounded summary.
 */
export function truncateVerifyOutput(raw: string, opts?: TruncateVerifyOptions): string {
  const maxBytes = Math.max(1, Math.floor(opts?.maxBytes ?? DEFAULT_VERIFY_MAX_BYTES));
  const maxStackLines = Math.max(
    0,
    Math.floor(opts?.maxStackLines ?? DEFAULT_VERIFY_MAX_STACK_LINES),
  );

  const normalized = scrubText(stripAnsi(raw)).replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return "";

  const rawLines = normalized.split("\n");
  const filtered: string[] = [];
  let keptStackLines = 0;
  let omittedStackLines = 0;
  let prevBlank = false;

  for (const line of rawLines) {
    if (line.trim() === "") {
      if (filtered.length > 0 && !prevBlank) {
        filtered.push("");
        prevBlank = true;
      }
      continue;
    }
    if (!isSummaryFooterLine(line) && isPassingTestLine(line)) {
      continue;
    }
    if (isStackFrame(line)) {
      if (isInternalStackFrame(line)) {
        continue;
      }
      if (keptStackLines >= maxStackLines) {
        omittedStackLines += 1;
        continue;
      }
      keptStackLines += 1;
    }
    filtered.push(line);
    prevBlank = false;
  }

  while (filtered.length > 0 && (filtered[filtered.length - 1] ?? "").trim() === "") {
    filtered.pop();
  }

  // Fallback if every line was filtered (e.g. an all-passing output): keep last non-empty lines.
  if (filtered.length === 0) {
    const nonEmpty = rawLines.filter((l) => l.trim() !== "");
    if (nonEmpty.length > 0) {
      filtered.push(nonEmpty[nonEmpty.length - 1] as string);
    }
  }

  if (omittedStackLines > 0) {
    const stackNote = `... [${omittedStackLines} stack ${omittedStackLines === 1 ? "frame" : "frames"} omitted] ...`;
    const { body, footer } = extractTrailingFooter(filtered);
    filtered.length = 0;
    filtered.push(...body, stackNote, ...(footer.length > 0 ? ["", ...footer] : []));
  }

  const joined = filtered.join("\n");
  if (byteLen(joined) <= maxBytes) {
    return joined;
  }

  // Prefer high-signal lines if low-signal log noise pushed us over the byte cap.
  const { body, footer } = extractTrailingFooter(filtered);
  let candidateBody = body;
  let droppedNoise = 0;
  const highSignalBody = body.filter((l) => isHighSignalLine(l));
  if (highSignalBody.length > 0 && highSignalBody.length < body.length) {
    droppedNoise = body.length - highSignalBody.length;
    candidateBody = highSignalBody;
  }

  // Reserve space for footer (up to 40% of maxBytes when body is non-empty).
  const footerBudget = candidateBody.length > 0 ? Math.floor(maxBytes * 0.4) : maxBytes;
  const keptFooter: string[] = [];
  let footerBytes = 0;
  for (let i = footer.length - 1; i >= 0; i -= 1) {
    const line = footer[i] as string;
    const cost = byteLen(line) + (keptFooter.length > 0 ? 1 : 0);
    if (footerBytes + cost <= footerBudget) {
      keptFooter.unshift(line);
      footerBytes += cost;
    }
  }

  const keptHead: string[] = [];
  let headBytes = 0;
  for (let i = 0; i < candidateBody.length; i += 1) {
    const line = candidateBody[i] as string;
    const remainingBody = candidateBody.length - (i + 1);
    const totalOmitted = remainingBody + droppedNoise + (footer.length - keptFooter.length);
    const marker = totalOmitted > 0 ? omittedMarker(totalOmitted) : "";
    const partsBytes =
      headBytes +
      (keptHead.length > 0 ? 1 : 0) +
      byteLen(line) +
      (marker ? 1 + byteLen(marker) : 0) +
      (keptFooter.length > 0 ? 1 + footerBytes : 0);
    if (partsBytes <= maxBytes) {
      keptHead.push(line);
      headBytes += (keptHead.length > 1 ? 1 : 0) + byteLen(line);
    } else {
      break;
    }
  }

  const omittedCount =
    candidateBody.length - keptHead.length + droppedNoise + (footer.length - keptFooter.length);
  const parts: string[] = [...keptHead];
  if (parts.length === 0 && candidateBody.length > 0) {
    const marker = omittedCount > 0 ? omittedMarker(omittedCount) : "";
    const reserved =
      (marker ? 1 + byteLen(marker) : 0) + (keptFooter.length > 0 ? 1 + footerBytes : 0);
    const available = maxBytes - reserved;
    if (available > 16) {
      parts.push(hardCapUtf8(candidateBody[0] as string, available));
    }
  }
  if (omittedCount > 0) {
    const marker = omittedMarker(omittedCount);
    const withFooter = keptFooter.length > 0 ? 1 + footerBytes : 0;
    const currentBytes = parts.length > 0 ? byteLen(parts.join("\n")) + 1 : 0;
    if (currentBytes + byteLen(marker) + withFooter <= maxBytes) {
      parts.push(marker);
    }
  }
  parts.push(...keptFooter);

  const assembled = parts.join("\n").trim();
  if (!assembled) {
    return hardCapUtf8(joined, maxBytes);
  }
  return hardCapUtf8(assembled, maxBytes);
}
