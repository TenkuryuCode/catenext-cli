import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { basename, extname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { resolveBin } from "../core/bin-resolve.js";
import { toPosix } from "../core/paths.js";
import { scrubText } from "../core/scrubber.js";
import { CODE_EXT, parseSymbols } from "./parser.js";

const execFileAsync = promisify(execFile);

export const SYMBOL_DIFF_MAX_BYTES = 1200;
export const SYMBOL_DIFF_MAX_ENTRIES = 20;
const SYMBOL_DIFF_MAX_ENTRY_CHARS = 160;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_LCS_CELLS = 40_000;
const SAFE_COMMIT_SHA = /^[0-9a-f]{4,64}$/i;
const GIT_TIMEOUT_MS = 2500;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export interface SymbolDiffOptions {
  /** Maximum serialized UTF-8 JSON byte budget for the returned `string[]` (default: 1200). */
  maxBytes?: number;
  /** Maximum number of entries in the returned `string[]` (default: 20). */
  maxEntries?: number;
  /** Optional display label override for the file (e.g. disambiguated `dir/file.ts`). */
  displayFile?: string;
}

function isBinaryContent(source: string): boolean {
  return source.includes("\0");
}

function isOversizedSource(source: string): boolean {
  return Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES;
}

function splitLines(source: string): string[] {
  return source.replace(/\r\n/g, "\n").split("\n");
}

function scanBraceLine(
  line: string,
  state: {
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    sawOpenBrace: boolean;
    inBlockComment: boolean;
    inTemplate: boolean;
  },
): { endedWithSemicolonAtDepthZero: boolean } {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let endedWithSemicolonAtDepthZero = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    const next = line[i + 1] ?? "";

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inSingle || inDouble || state.inTemplate) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (state.inTemplate && ch === "`") state.inTemplate = false;
      continue;
    }

    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      state.inTemplate = true;
      continue;
    }

    if (ch === "{") {
      state.braceDepth++;
      state.sawOpenBrace = true;
      endedWithSemicolonAtDepthZero = false;
    } else if (ch === "}") {
      state.braceDepth = Math.max(0, state.braceDepth - 1);
    } else if (ch === "(") {
      state.parenDepth++;
    } else if (ch === ")") {
      state.parenDepth = Math.max(0, state.parenDepth - 1);
    } else if (ch === "[") {
      state.bracketDepth++;
    } else if (ch === "]") {
      state.bracketDepth = Math.max(0, state.bracketDepth - 1);
    } else if (
      ch === ";" &&
      state.braceDepth === 0 &&
      state.parenDepth === 0 &&
      state.bracketDepth === 0
    ) {
      endedWithSemicolonAtDepthZero = true;
    }
  }

  return { endedWithSemicolonAtDepthZero };
}

function lineEndsWithContinuation(line: string): boolean {
  const withoutLineComment = line.replace(/\/\/.*$/, "").trim();
  if (!withoutLineComment) return false;
  return /(?:=|=>|\||&|,|\(|\[|<|\+|\?|:)$/.test(withoutLineComment);
}

function extractPythonBodyLines(
  lines: readonly string[],
  startLine: number,
  nextSymbolLine?: number,
): string[] {
  const startIdx = Math.max(0, startLine - 1);
  const firstLine = lines[startIdx] ?? "";
  const baseIndent = firstLine.length - firstLine.trimStart().length;
  const hardLimit =
    nextSymbolLine !== undefined ? Math.min(lines.length, nextSymbolLine - 1) : lines.length;

  let endIdx = startIdx;
  for (let i = startIdx + 1; i < hardLimit; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      const indent = line.length - line.trimStart().length;
      if (indent <= baseIndent) break;
    }
    endIdx = i;
  }

  while (endIdx > startIdx && (lines[endIdx] ?? "").trim() === "") {
    endIdx--;
  }
  return lines.slice(startIdx, endIdx + 1);
}

function extractBraceBodyLines(
  lines: readonly string[],
  startLine: number,
  nextSymbolLine?: number,
): string[] {
  const startIdx = Math.max(0, startLine - 1);
  const state = {
    braceDepth: 0,
    parenDepth: 0,
    bracketDepth: 0,
    sawOpenBrace: false,
    inBlockComment: false,
    inTemplate: false,
  };

  let endIdx = startIdx;
  for (let i = startIdx; i < lines.length; i++) {
    if (
      i > startIdx &&
      !state.sawOpenBrace &&
      state.braceDepth === 0 &&
      state.parenDepth === 0 &&
      state.bracketDepth === 0 &&
      nextSymbolLine !== undefined &&
      i + 1 >= nextSymbolLine
    ) {
      break;
    }
    const line = lines[i] ?? "";
    const { endedWithSemicolonAtDepthZero } = scanBraceLine(line, state);
    endIdx = i;

    const balanced =
      state.braceDepth === 0 &&
      state.parenDepth === 0 &&
      state.bracketDepth === 0 &&
      !state.inBlockComment &&
      !state.inTemplate;

    if (state.sawOpenBrace && balanced) {
      break;
    }
    if (!state.sawOpenBrace && balanced && endedWithSemicolonAtDepthZero) {
      break;
    }
    if (
      !state.sawOpenBrace &&
      balanced &&
      i > startIdx &&
      line.trim() === "" &&
      !lineEndsWithContinuation(lines[i - 1] ?? "")
    ) {
      endIdx = i - 1;
      break;
    }
  }

  while (endIdx > startIdx && (lines[endIdx] ?? "").trim() === "") {
    endIdx--;
  }
  return lines.slice(startIdx, endIdx + 1);
}

function extractSymbolBodies(source: string, ext: string): Map<string, string[]> {
  const symbols = parseSymbols(source, ext);
  if (symbols.length === 0) return new Map();

  const lines = splitLines(source);
  const bodies = new Map<string, string[]>();

  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i];
    if (!sym) continue;
    const nextLine = symbols[i + 1]?.line;
    const body =
      ext === ".py"
        ? extractPythonBodyLines(lines, sym.line, nextLine)
        : extractBraceBodyLines(lines, sym.line, nextLine);
    const existing = bodies.get(sym.name);
    if (existing) {
      existing.push(...body);
    } else {
      bodies.set(sym.name, body);
    }
  }

  return bodies;
}

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function computeLineDelta(
  before: readonly string[],
  after: readonly string[],
): { added: number; removed: number } {
  let start = 0;
  const minLen = Math.min(before.length, after.length);
  while (start < minLen && before[start] === after[start]) start++;

  let beforeEnd = before.length - 1;
  let afterEnd = after.length - 1;
  while (beforeEnd >= start && afterEnd >= start && before[beforeEnd] === after[afterEnd]) {
    beforeEnd--;
    afterEnd--;
  }

  const a = before.slice(start, beforeEnd + 1);
  const b = after.slice(start, afterEnd + 1);
  if (a.length === 0 && b.length === 0) return { added: 0, removed: 0 };
  if (a.length === 0) return { added: b.length, removed: 0 };
  if (b.length === 0) return { added: 0, removed: a.length };

  if (a.length * b.length <= MAX_LCS_CELLS) {
    // Space-optimized LCS length on the trimmed diff window.
    let prev = new Uint32Array(b.length + 1);
    let curr = new Uint32Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
      const lineA = a[i - 1];
      for (let j = 1; j <= b.length; j++) {
        if (lineA === b[j - 1]) {
          curr[j] = (prev[j - 1] ?? 0) + 1;
        } else {
          curr[j] = Math.max(prev[j] ?? 0, curr[j - 1] ?? 0);
        }
      }
      const swap = prev;
      prev = curr;
      curr = swap;
      curr.fill(0);
    }
    const lcs = prev[b.length] ?? 0;
    return {
      added: b.length - lcs,
      removed: a.length - lcs,
    };
  }

  // Linear-time multiset fallback for very large symbol bodies.
  const counts = new Map<string, number>();
  for (const line of a) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  let shared = 0;
  for (const line of b) {
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) {
      shared++;
      counts.set(line, remaining - 1);
    }
  }
  return {
    added: b.length - shared,
    removed: a.length - shared,
  };
}

function sanitizeEntry(entry: string): string {
  const scrubbed = scrubText(entry)
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (scrubbed.length <= SYMBOL_DIFF_MAX_ENTRY_CHARS) return scrubbed;
  return `${scrubbed.slice(0, SYMBOL_DIFF_MAX_ENTRY_CHARS - 1)}…`;
}

/**
 * Scrubs and bounds symbol diff entries to `maxBytes` (serialized UTF-8 JSON bytes)
 * and `maxEntries`, appending a compact `... (+N more)` marker when truncated if it fits.
 */
export function boundSymbolDiffEntries(
  entries: readonly string[],
  opts?: { maxBytes?: number; maxEntries?: number },
): string[] {
  const maxBytes = Math.max(32, opts?.maxBytes ?? SYMBOL_DIFF_MAX_BYTES);
  const maxEntries = Math.max(1, opts?.maxEntries ?? SYMBOL_DIFF_MAX_ENTRIES);
  const fits = (candidate: readonly string[]) =>
    Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes;

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const clean = sanitizeEntry(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }

  const out: string[] = [];
  for (let i = 0; i < unique.length; i++) {
    const entry = unique[i];
    if (!entry) continue;
    if (out.length >= maxEntries || !fits([...out, entry])) {
      const remaining = unique.length - i;
      if (remaining > 0) {
        const marker = `... (+${remaining} more)`;
        if (out.length < maxEntries && fits([...out, marker])) {
          out.push(marker);
        } else if (out.length > 0) {
          const withPopped = [...out.slice(0, -1), `... (+${remaining + 1} more)`];
          if (fits(withPopped)) {
            out.splice(0, out.length, ...withPopped);
          }
        }
      }
      break;
    }
    out.push(entry);
  }

  return out;
}

function collectRawFileSymbolDiff(
  beforeSource: string | null | undefined,
  afterSource: string | null | undefined,
  filePath: string,
  displayFileOverride?: string,
): string[] {
  const normalizedPath = toPosix(filePath.trim());
  if (!normalizedPath) return [];
  const ext = extname(normalizedPath).toLowerCase();
  if (!ext || !CODE_EXT.has(ext)) return [];

  const before = beforeSource ?? "";
  const after = afterSource ?? "";
  if (!before && !after) return [];
  if (isBinaryContent(before) || isBinaryContent(after)) return [];
  if (isOversizedSource(before) || isOversizedSource(after)) return [];

  const beforeBodies = before ? extractSymbolBodies(before, ext) : new Map<string, string[]>();
  const afterBodies = after ? extractSymbolBodies(after, ext) : new Map<string, string[]>();
  if (beforeBodies.size === 0 && afterBodies.size === 0) return [];

  const displayFile = displayFileOverride ?? basename(normalizedPath);
  const rawEntries: string[] = [];

  for (const [name, afterLines] of afterBodies) {
    const beforeLines = beforeBodies.get(name);
    if (!beforeLines) {
      rawEntries.push(`Added: ${displayFile}#${name}`);
    } else if (!linesEqual(beforeLines, afterLines)) {
      const { added, removed } = computeLineDelta(beforeLines, afterLines);
      rawEntries.push(`Modified: ${displayFile}#${name} (+${added}/-${removed})`);
    }
  }

  for (const name of beforeBodies.keys()) {
    if (!afterBodies.has(name)) {
      rawEntries.push(`Removed: ${displayFile}#${name}`);
    }
  }

  return rawEntries;
}

/**
 * Computes a compact structural symbol diff between `beforeSource` and `afterSource`
 * for a single source file using the existing graph symbol parsers.
 * Fails gracefully to `[]` for non-code, binary, oversized, or unparsed files.
 */
export function computeStructuralSymbolDiff(
  beforeSource: string | null | undefined,
  afterSource: string | null | undefined,
  filePath: string,
  opts?: SymbolDiffOptions,
): string[] {
  try {
    const rawEntries = collectRawFileSymbolDiff(
      beforeSource,
      afterSource,
      filePath,
      opts?.displayFile,
    );
    if (rawEntries.length === 0) return [];
    return boundSymbolDiffEntries(rawEntries, opts);
  } catch {
    return [];
  }
}

function normalizeGitRelPath(raw: string): string | null {
  const posix = toPosix(raw.trim())
    .replace(/^(\.\/)+/, "")
    .replace(/\/+/g, "/");
  if (!posix || posix.includes("\0") || posix.startsWith("-") || isAbsolute(posix)) return null;
  if (/^[a-zA-Z]:\//.test(posix)) return null;
  const segments = posix.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return posix;
}

function buildDisplayFileMap(paths: readonly string[]): Map<string, string> {
  const baseCounts = new Map<string, number>();
  for (const path of paths) {
    const base = basename(path);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const map = new Map<string, string>();
  for (const path of paths) {
    const base = basename(path);
    if ((baseCounts.get(base) ?? 0) <= 1) {
      map.set(path, base);
    } else {
      const parts = path.split("/");
      map.set(path, parts.length >= 2 ? `${parts[parts.length - 2]}/${base}` : base);
    }
  }
  return map;
}

async function readGitObject(
  gitBin: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  spec: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      [
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        `core.hooksPath=${devNull}`,
        "-c",
        "core.quotepath=false",
        "show",
        spec,
      ],
      {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
      },
    );
    return stdout;
  } catch {
    return null;
  }
}

/**
 * Computes a bounded, scrubbed structural symbol diff for `files` changed in `commitSha`
 * (comparing `${commitSha}^` vs `${commitSha}`). Fails gracefully to `[]` on any git or parse error.
 */
export async function computeCommitSymbolDiff(
  repoRoot: string,
  commitSha: string,
  files: readonly string[],
  opts?: SymbolDiffOptions,
): Promise<string[]> {
  try {
    const sha = commitSha.trim();
    if (!SAFE_COMMIT_SHA.test(sha) || files.length === 0) return [];

    const uniqueFiles: string[] = [];
    const seen = new Set<string>();
    for (const raw of files) {
      const clean = normalizeGitRelPath(raw);
      if (!clean || seen.has(clean)) continue;
      const ext = extname(clean).toLowerCase();
      if (!ext || !CODE_EXT.has(ext)) continue;
      seen.add(clean);
      uniqueFiles.push(clean);
    }
    if (uniqueFiles.length === 0) return [];

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const gitBin = resolveBin("git", { cwd: repoRoot, env, exclude: [repoRoot] });
    if (!gitBin) return [];

    const displayFiles = buildDisplayFileMap(uniqueFiles);
    const maxBytes = Math.max(32, opts?.maxBytes ?? SYMBOL_DIFF_MAX_BYTES);
    const maxEntries = Math.max(1, opts?.maxEntries ?? SYMBOL_DIFF_MAX_ENTRIES);
    const allEntries: string[] = [];

    for (const relPath of uniqueFiles) {
      const [beforeSource, afterSource] = await Promise.all([
        readGitObject(gitBin, repoRoot, env, `${sha}^:${relPath}`),
        readGitObject(gitBin, repoRoot, env, `${sha}:${relPath}`),
      ]);
      if (beforeSource === null && afterSource === null) continue;
      const fileEntries = collectRawFileSymbolDiff(
        beforeSource,
        afterSource,
        relPath,
        displayFiles.get(relPath),
      );
      allEntries.push(...fileEntries);
    }

    if (allEntries.length === 0) return [];
    return boundSymbolDiffEntries(allEntries, { maxBytes, maxEntries });
  } catch {
    return [];
  }
}
