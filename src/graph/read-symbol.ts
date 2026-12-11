import { lstat, realpath } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  READ_SYMBOL_DEFAULT_MAX_LINES,
  READ_SYMBOL_MAX_BYTES,
  ReadSymbolInput,
  type ReadSymbolOutputType,
  type ReadSymbolSuggestion,
} from "@catenext/shared";
import type { z } from "zod";
import { LocalServiceError } from "../core/errors.js";
import { toPosix } from "../core/paths.js";
import { scrubText } from "../core/scrubber.js";
import { DEFAULT_MAX_FILE_BYTES, isWithinRoot, readBoundedUtf8File } from "../workspace/index.js";
import type { GraphRootDirs } from "./db-helpers.js";
import { microReindexModifiedFiles } from "./micro-reindex.js";
import { parseSymbols } from "./parser.js";
import { toRelInsideRoot } from "./resolvers/shared.js";

const MAX_SUGGESTIONS = 10;

export interface ReadSymbolOptions {
  projectId?: string;
  rootDirs?: GraphRootDirs;
  autoReindex?: boolean;
  maxBytes?: number;
}

type IndexedSymbolRow = {
  name: string;
  kind: string;
  line: number;
};

function normalizeAndValidateRelPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new LocalServiceError("invalid_path", "Path file tidak valid.");
  }
  const posix = toPosix(trimmed);
  if (isAbsolute(trimmed) || isAbsolute(posix) || /^[a-zA-Z]:\//.test(posix)) {
    throw new LocalServiceError("invalid_path", "Path harus relatif terhadap root repo.");
  }
  const normalized = posix.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!normalized) {
    throw new LocalServiceError("invalid_path", "Path file tidak boleh kosong.");
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new LocalServiceError(
      "invalid_path",
      "Path traversal tidak diizinkan (path harus berada di dalam root repo).",
    );
  }
  return normalized;
}

function resolveProjectId(db: DatabaseSync, explicit?: string): string | undefined {
  if (explicit) return explicit;
  try {
    const row = db.prepare("SELECT id FROM projects LIMIT 1").get() as { id: string } | undefined;
    return row?.id;
  } catch {
    return undefined;
  }
}

function queryFileSymbols(
  db: DatabaseSync,
  projectId: string | undefined,
  relPath: string,
): { fileId: number; mtimeMs: number | null; symbols: IndexedSymbolRow[] } | null {
  try {
    const fileRow = projectId
      ? (db
          .prepare("SELECT id, mtime_ms FROM files WHERE project_id = ? AND path = ?")
          .get(projectId, relPath) as { id: number; mtime_ms: number | null } | undefined)
      : (db.prepare("SELECT id, mtime_ms FROM files WHERE path = ? LIMIT 1").get(relPath) as
          | { id: number; mtime_ms: number | null }
          | undefined);
    if (!fileRow) return null;

    const rows = projectId
      ? (db
          .prepare(
            "SELECT name, kind, line FROM symbols WHERE project_id = ? AND file_id = ? ORDER BY line ASC, id ASC",
          )
          .all(projectId, fileRow.id) as Array<{ name: string; kind: string; line: number | null }>)
      : (db
          .prepare(
            "SELECT name, kind, line FROM symbols WHERE file_id = ? ORDER BY line ASC, id ASC",
          )
          .all(fileRow.id) as Array<{ name: string; kind: string; line: number | null }>);

    const symbols: IndexedSymbolRow[] = [];
    for (const row of rows) {
      if (row.line != null && Number.isSafeInteger(row.line) && row.line >= 1) {
        symbols.push({ name: row.name, kind: row.kind, line: row.line });
      }
    }
    return { fileId: fileRow.id, mtimeMs: fileRow.mtime_ms, symbols };
  } catch {
    return null;
  }
}

function findSuggestions(
  symbols: readonly IndexedSymbolRow[],
  query: string,
): ReadSymbolSuggestion[] {
  const qLower = query.toLowerCase();
  const ciExact: IndexedSymbolRow[] = [];
  const ciPrefix: IndexedSymbolRow[] = [];
  const ciContains: IndexedSymbolRow[] = [];

  for (const sym of symbols) {
    const lower = sym.name.toLowerCase();
    if (lower === qLower) {
      ciExact.push(sym);
    } else if (lower.startsWith(qLower)) {
      ciPrefix.push(sym);
    } else if (lower.includes(qLower)) {
      ciContains.push(sym);
    }
  }

  return [...ciExact, ...ciPrefix, ...ciContains].slice(0, MAX_SUGGESTIONS).map((s) => ({
    name: s.name,
    kind: s.kind,
    line: s.line,
  }));
}

function isDirectiveOrCommentLine(trimmed: string, ext: string): boolean {
  if (trimmed === "") return true;
  if (trimmed.startsWith("#!")) return true;
  if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return true;
  if (ext === ".py" && trimmed.startsWith("#")) return true;
  if (/^["']use\s+(strict|client|server)["'];?$/.test(trimmed)) return true;
  if (ext === ".go" && /^package\s+\w+/.test(trimmed)) return true;
  if (ext === ".php" && (trimmed === "<?php" || /^namespace\s+/.test(trimmed))) return true;
  return false;
}

function isImportStartLine(trimmed: string, ext: string): boolean {
  if (ext === ".py") {
    return /^(?:import\s+|from\s+[\w.]+\s+import\s+)/.test(trimmed);
  }
  if (ext === ".go") {
    return /^import(?:\s+|\()/.test(trimmed);
  }
  if (ext === ".rs") {
    return /^(?:pub\s+)?use\s+/.test(trimmed);
  }
  if (ext === ".php") {
    return /^(?:use\s+|require(?:_once)?\b|include(?:_once)?\b)/.test(trimmed);
  }
  return /^import\b/.test(trimmed);
}

/**
 * Extracts the contiguous leading import block (before `beforeLine`, 1-based) from source lines.
 */
function extractLeadingImports(
  lines: readonly string[],
  ext: string,
  beforeLine: number,
): string | undefined {
  const limit = Math.min(lines.length, Math.max(0, beforeLine - 1));
  const importLines: string[] = [];
  let inBlockComment = false;
  let inMultilineImport = false;
  let openParen = 0;
  let openBrace = 0;
  let seenImport = false;

  for (let i = 0; i < limit; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }

    if (inMultilineImport) {
      importLines.push(line);
      for (const ch of line) {
        if (ch === "(") openParen++;
        else if (ch === ")") openParen = Math.max(0, openParen - 1);
        else if (ch === "{") openBrace++;
        else if (ch === "}") openBrace = Math.max(0, openBrace - 1);
      }
      if (openParen === 0 && openBrace === 0) {
        if (
          ext === ".py" ||
          ext === ".go" ||
          trimmed.endsWith(";") ||
          /\bfrom\s+["'][^"']+["']/.test(trimmed)
        ) {
          inMultilineImport = false;
        }
      }
      continue;
    }

    if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
      inBlockComment = true;
      continue;
    }

    if (isImportStartLine(trimmed, ext)) {
      seenImport = true;
      importLines.push(line);
      openParen = 0;
      openBrace = 0;
      for (const ch of line) {
        if (ch === "(") openParen++;
        else if (ch === ")") openParen = Math.max(0, openParen - 1);
        else if (ch === "{") openBrace++;
        else if (ch === "}") openBrace = Math.max(0, openBrace - 1);
      }
      if (openParen > 0 || openBrace > 0) {
        inMultilineImport = true;
      } else if (ext === ".py" && trimmed.endsWith("\\")) {
        inMultilineImport = true;
      }
      continue;
    }

    if (isDirectiveOrCommentLine(trimmed, ext)) {
      if (seenImport && trimmed === "") {
        importLines.push(line);
      }
      continue;
    }

    break;
  }

  while (importLines.length > 0 && importLines[importLines.length - 1]?.trim() === "") {
    importLines.pop();
  }

  return importLines.length > 0 ? importLines.join("\n") : undefined;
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

    if (ch === "/" && next === "/") {
      break;
    }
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

function extractPythonSymbolBody(
  lines: readonly string[],
  startLine: number,
  maxLines: number,
): { code: string; startLine: number; endLine: number; truncated: boolean } {
  const startIdx = Math.max(0, startLine - 1);
  const firstLine = lines[startIdx] ?? "";
  const baseIndent = firstLine.length - firstLine.trimStart().length;

  let endIdx = startIdx;
  let hitMaxLines = false;
  const maxEndIdx = Math.min(lines.length - 1, startIdx + maxLines - 1);

  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      const indent = line.length - line.trimStart().length;
      if (indent <= baseIndent) {
        break;
      }
    }
    if (i > maxEndIdx) {
      hitMaxLines = true;
      break;
    }
    endIdx = i;
  }

  while (endIdx > startIdx && (lines[endIdx] ?? "").trim() === "") {
    endIdx--;
  }

  return {
    code: lines.slice(startIdx, endIdx + 1).join("\n"),
    startLine: startIdx + 1,
    endLine: endIdx + 1,
    truncated: hitMaxLines,
  };
}

function extractBraceSymbolBody(
  lines: readonly string[],
  startLine: number,
  maxLines: number,
  nextSymbolLine?: number,
): { code: string; startLine: number; endLine: number; truncated: boolean } {
  const startIdx = Math.max(0, startLine - 1);
  const maxEndIdx = Math.min(lines.length - 1, startIdx + maxLines - 1);
  const state = {
    braceDepth: 0,
    parenDepth: 0,
    bracketDepth: 0,
    sawOpenBrace: false,
    inBlockComment: false,
    inTemplate: false,
  };

  let endIdx = startIdx;
  let hitMaxLines = false;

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
    if (i > maxEndIdx) {
      hitMaxLines = true;
      break;
    }

    const line = lines[i] ?? "";
    endIdx = i;
    const { endedWithSemicolonAtDepthZero } = scanBraceLine(line, state);

    const allBalanced =
      state.braceDepth === 0 &&
      state.parenDepth === 0 &&
      state.bracketDepth === 0 &&
      !state.inBlockComment &&
      !state.inTemplate;

    if (allBalanced) {
      if (state.sawOpenBrace) {
        break;
      }
      if (endedWithSemicolonAtDepthZero) {
        break;
      }
      if (!lineEndsWithContinuation(line)) {
        const nextLine = lines[i + 1]?.trim() ?? "";
        // Continue if next line starts a union/intersection/block continuation
        if (!/^(?:\||&|\{|\.|=>)/.test(nextLine)) {
          break;
        }
      }
    }
  }

  while (endIdx > startIdx && (lines[endIdx] ?? "").trim() === "") {
    endIdx--;
  }

  return {
    code: lines.slice(startIdx, endIdx + 1).join("\n"),
    startLine: startIdx + 1,
    endLine: endIdx + 1,
    truncated: hitMaxLines,
  };
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = text.slice(0, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  // Avoid splitting a UTF-16 surrogate pair
  if (low > 0) {
    const code = text.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      low--;
    }
  }
  return text.slice(0, low);
}

function enforceByteCap(output: ReadSymbolOutputType, maxBytes: number): ReadSymbolOutputType {
  if (Buffer.byteLength(JSON.stringify(output), "utf8") <= maxBytes) {
    return output;
  }

  const out: ReadSymbolOutputType = { ...output, truncated: true };

  // First trim code line-by-line from the bottom, keeping start_line/end_line accurate
  if (out.code !== undefined) {
    const codeLines = out.code.split("\n");
    while (codeLines.length > 1 && Buffer.byteLength(JSON.stringify(out), "utf8") > maxBytes) {
      codeLines.pop();
      out.code = codeLines.join("\n");
      if (out.start_line !== undefined) {
        out.end_line = out.start_line + codeLines.length - 1;
      }
    }
  }

  // If still over budget, trim imports line-by-line
  if (out.imports !== undefined && Buffer.byteLength(JSON.stringify(out), "utf8") > maxBytes) {
    const importLines = out.imports.split("\n");
    while (importLines.length > 0 && Buffer.byteLength(JSON.stringify(out), "utf8") > maxBytes) {
      importLines.pop();
      out.imports = importLines.length > 0 ? importLines.join("\n") : undefined;
    }
  }

  // If a single remaining code line still exceeds maxBytes, truncate it safely on UTF-8 boundary
  if (out.code !== undefined && Buffer.byteLength(JSON.stringify(out), "utf8") > maxBytes) {
    const baseWithoutCode = Buffer.byteLength(JSON.stringify({ ...out, code: "" }), "utf8");
    const available = Math.max(0, maxBytes - baseWithoutCode - 16);
    out.code = truncateUtf8(out.code, available);
    while (out.code.length > 0 && Buffer.byteLength(JSON.stringify(out), "utf8") > maxBytes) {
      out.code = truncateUtf8(out.code, Math.max(0, Buffer.byteLength(out.code, "utf8") - 16));
    }
  }

  return out;
}

export async function readSymbol(
  root: string,
  db: DatabaseSync,
  rawInput: z.input<typeof ReadSymbolInput>,
  options: ReadSymbolOptions = {},
): Promise<ReadSymbolOutputType> {
  const input = ReadSymbolInput.parse({
    ...rawInput,
    include_imports: rawInput.include_imports ?? true,
    max_lines: rawInput.max_lines ?? READ_SYMBOL_DEFAULT_MAX_LINES,
  });

  const relPath = normalizeAndValidateRelPath(input.path);
  const absRoot = resolve(root);

  let realRoot: string;
  try {
    const rootStat = await lstat(absRoot);
    if (!rootStat.isDirectory()) {
      throw new LocalServiceError("invalid_path", "Root repo tidak valid.");
    }
    realRoot = await realpath(absRoot);
  } catch (err) {
    if (err instanceof LocalServiceError) throw err;
    throw new LocalServiceError("invalid_path", "Root repo tidak dapat diakses.");
  }

  const candidate = resolve(absRoot, relPath);
  if (toRelInsideRoot(absRoot, candidate) !== relPath) {
    throw new LocalServiceError("invalid_path", "Path berada di luar batas root repo.");
  }

  // Reject symlinks or files whose realpath escapes realRoot
  let fileMtimeMs: number;
  try {
    const lst = await lstat(candidate);
    if (lst.isSymbolicLink()) {
      throw new LocalServiceError("invalid_path", "Symlink tidak diizinkan untuk read_symbol.");
    }
    if (!lst.isFile()) {
      return {
        found: false,
        path: scrubText(relPath),
        symbol: scrubText(input.symbol),
        truncated: false,
        error: "Path bukan file reguler.",
      };
    }
    const realFile = await realpath(candidate);
    if (!isWithinRoot(realRoot, realFile)) {
      throw new LocalServiceError("invalid_path", "Path keluar dari root repo.");
    }
    fileMtimeMs = Math.floor(lst.mtimeMs);
  } catch (err) {
    if (err instanceof LocalServiceError) throw err;
    return {
      found: false,
      path: scrubText(relPath),
      symbol: scrubText(input.symbol),
      truncated: false,
      error: "File tidak ditemukan atau tidak dapat dibaca.",
    };
  }

  const content = await readBoundedUtf8File(candidate, realRoot, DEFAULT_MAX_FILE_BYTES);
  if (content === null) {
    return {
      found: false,
      path: scrubText(relPath),
      symbol: scrubText(input.symbol),
      truncated: false,
      error: "File melebihi batas ukuran atau bukan UTF-8 valid.",
    };
  }

  const projectId = resolveProjectId(db, options.projectId);
  const rootDirs: GraphRootDirs = options.rootDirs ?? [{ rootId: null, dir: root }];

  let indexed = queryFileSymbols(db, projectId, relPath);
  if (options.autoReindex !== false && projectId && (!indexed || indexed.mtimeMs !== fileMtimeMs)) {
    try {
      await microReindexModifiedFiles(db, projectId, rootDirs, [relPath]);
      indexed = queryFileSymbols(db, projectId, relPath);
    } catch {
      // Ignore read-only DB or lock errors and continue with existing symbols or parser fallback
    }
  }

  const ext = extname(relPath).toLowerCase();
  const symbols: IndexedSymbolRow[] =
    indexed && indexed.symbols.length > 0
      ? indexed.symbols
      : parseSymbols(content, ext).map((s) => ({ name: s.name, kind: s.kind, line: s.line }));

  const exactMatch = symbols.find((s) => s.name === input.symbol);
  if (!exactMatch) {
    const suggestions = findSuggestions(symbols, input.symbol).map((s) => ({
      ...s,
      name: scrubText(s.name),
      kind: scrubText(s.kind),
    }));
    return {
      found: false,
      path: scrubText(relPath),
      symbol: scrubText(input.symbol),
      truncated: false,
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  }

  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const nextSymbol = symbols.find((s) => s.line > exactMatch.line);

  const extracted =
    ext === ".py"
      ? extractPythonSymbolBody(lines, exactMatch.line, input.max_lines)
      : extractBraceSymbolBody(lines, exactMatch.line, input.max_lines, nextSymbol?.line);

  const rawImports = input.include_imports
    ? extractLeadingImports(lines, ext, extracted.startLine)
    : undefined;

  const scrubbedImports = rawImports !== undefined ? scrubText(rawImports) : undefined;
  const scrubbedCode = scrubText(extracted.code);

  const result: ReadSymbolOutputType = {
    found: true,
    path: scrubText(relPath),
    symbol: scrubText(exactMatch.name),
    kind: scrubText(exactMatch.kind),
    start_line: extracted.startLine,
    end_line: extracted.endLine,
    ...(scrubbedImports !== undefined ? { imports: scrubbedImports } : {}),
    code: scrubbedCode,
    truncated: extracted.truncated,
  };

  const maxBytes = options.maxBytes ?? READ_SYMBOL_MAX_BYTES;
  return enforceByteCap(result, maxBytes);
}
