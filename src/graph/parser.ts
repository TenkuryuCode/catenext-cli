import {
  MAX_INDEXED_FILE_SYMBOLS,
  patternsForExt,
  SFC_EXT,
  TS_JS_EXT,
  TS_JS_SYMBOL_PATTERNS,
} from "./parser-constants.js";
import { parseGoImports, parsePhpImports, parsePythonImports } from "./parser-langs.js";
import { parseRustImports } from "./parser-rust.js";
import { extractSfcScriptBlocks } from "./parser-sfc.js";
import { maskTsJsComments, parseTsJsImports } from "./parser-ts-js.js";

export {
  CODE_EXT,
  MAX_INDEXED_FILE_SYMBOLS,
  SFC_EXT,
  TS_JS_EXT,
} from "./parser-constants.js";
export { extractSfcScriptBlocks } from "./parser-sfc.js";
export { parseTsJsImportEntries, type TsJsImportEntry } from "./parser-ts-js.js";

/**
 * Parses import specifiers from source content for supported languages.
 */
export function parseImports(
  content: string,
  ext?: string,
  options?: { includeNonRelative?: boolean },
): string[] {
  const includeNonRelative = options?.includeNonRelative ?? false;
  const normalizedExt = ext?.toLowerCase();
  if (normalizedExt && SFC_EXT.has(normalizedExt)) {
    const hits: string[] = [];
    for (const block of extractSfcScriptBlocks(content)) {
      hits.push(...parseTsJsImports(block.code, includeNonRelative));
    }
    return [...new Set(hits)];
  }
  if (normalizedExt === ".php") return parsePhpImports(content);
  if (normalizedExt === ".py") return parsePythonImports(content);
  if (normalizedExt === ".go") return parseGoImports(content);
  if (normalizedExt === ".rs") return parseRustImports(content);
  return parseTsJsImports(content, includeNonRelative);
}

function lineAtOffset(text: string, offset: number): number {
  let line = 1;
  const bound = Math.min(offset, text.length);
  for (let i = 0; i < bound; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function parseTsJsReexportSymbolsFromCleaned(
  cleaned: string,
  lineOffset = 0,
): Array<{ name: string; kind: string; line: number }> {
  const results: Array<{ name: string; kind: string; line: number }> = [];

  const nsRe =
    /(?:^|[;\n{}])\s*export\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["'][^"']+["']/g;
  for (const match of cleaned.matchAll(nsRe)) {
    const name = match[1];
    if (!name) continue;
    const exportIdx = match[0].indexOf("export");
    const offset = (match.index ?? 0) + Math.max(0, exportIdx);
    results.push({ name, kind: "reexport", line: lineOffset + lineAtOffset(cleaned, offset) });
  }

  const starRe = /(?:^|[;\n{}])\s*export\s+(?:type\s+)?\*\s+from\s*["']([^"']+)["']/g;
  for (const match of cleaned.matchAll(starRe)) {
    const spec = match[1]?.trim();
    const exportIdx = match[0].indexOf("export");
    const offset = (match.index ?? 0) + Math.max(0, exportIdx);
    results.push({
      name: spec ? `* (${spec})` : "*",
      kind: "reexport",
      line: lineOffset + lineAtOffset(cleaned, offset),
    });
  }

  const namedRe = /(?:^|[;\n{}])\s*export(?:\s+type)?\s*\{([^}]*)\}\s*from\s*["'][^"']+["']/g;
  for (const match of cleaned.matchAll(namedRe)) {
    const body = match[1] ?? "";
    const braceRelIdx = match[0].indexOf("{");
    const bodyStartOffset = (match.index ?? 0) + braceRelIdx + 1;
    let cursor = 0;
    for (const part of body.split(",")) {
      const partOffset = bodyStartOffset + cursor;
      cursor += part.length + 1;
      const trimmed = part.trim();
      if (!trimmed) continue;
      const withoutType = trimmed.replace(/^type\s+/, "").trim();
      if (!withoutType) continue;
      const asMatch = withoutType.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      const exportedName =
        asMatch?.[2] ?? (/^[A-Za-z_$][\w$]*$/.test(withoutType) ? withoutType : null);
      if (!exportedName) continue;
      const leadingWs = part.length - part.trimStart().length;
      results.push({
        name: exportedName,
        kind: "reexport",
        line: lineOffset + lineAtOffset(cleaned, partOffset + leadingWs),
      });
    }
  }

  const seen = new Set<string>();
  const deduped: Array<{ name: string; kind: string; line: number }> = [];
  for (const sym of results.sort((a, b) => a.line - b.line)) {
    const key = `${sym.kind}\0${sym.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(sym);
  }
  return deduped;
}

function parseTsJsSymbolsForBlock(
  content: string,
  lineOffset = 0,
): Array<{ name: string; kind: string; line: number }> {
  const cleaned = maskTsJsComments(content);
  const symbols: Array<{ name: string; kind: string; line: number }> = [];
  const lines = cleaned.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const [re, kind] of TS_JS_SYMBOL_PATTERNS) {
      const match = line.match(re);
      if (match?.[1]) {
        symbols.push({ name: match[1], kind, line: lineOffset + i + 1 });
        break;
      }
    }
  }
  symbols.push(...parseTsJsReexportSymbolsFromCleaned(cleaned, lineOffset));
  const seen = new Set<string>();
  const deduped: Array<{ name: string; kind: string; line: number }> = [];
  for (const sym of symbols.sort((a, b) => a.line - b.line)) {
    const key = `${sym.line}\0${sym.kind}\0${sym.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(sym);
  }
  return deduped;
}

/**
 * Extracts top-level symbol declarations and TS/JS barrel re-exports from source content.
 */
export function parseSymbols(
  content: string,
  ext?: string,
): Array<{ name: string; kind: string; line: number }> {
  const normalizedExt = ext?.toLowerCase();
  if (normalizedExt && SFC_EXT.has(normalizedExt)) {
    const symbols: Array<{ name: string; kind: string; line: number }> = [];
    for (const block of extractSfcScriptBlocks(content)) {
      symbols.push(...parseTsJsSymbolsForBlock(block.code, block.startLine - 1));
      if (symbols.length >= MAX_INDEXED_FILE_SYMBOLS) break;
    }
    return symbols.slice(0, MAX_INDEXED_FILE_SYMBOLS);
  }

  if (normalizedExt && TS_JS_EXT.has(normalizedExt)) {
    return parseTsJsSymbolsForBlock(content, 0).slice(0, MAX_INDEXED_FILE_SYMBOLS);
  }

  const symbols: Array<{ name: string; kind: string; line: number }> = [];
  const lines = content.split(/\r?\n/);
  const patterns = patternsForExt(normalizedExt);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const [re, kind] of patterns) {
      const match = line.match(re);
      if (match?.[1]) {
        symbols.push({ name: match[1], kind, line: i + 1 });
        break;
      }
    }
  }
  if (!normalizedExt) {
    symbols.push(...parseTsJsReexportSymbolsFromCleaned(maskTsJsComments(content), 0));
    symbols.sort((a, b) => a.line - b.line);
  }
  return symbols.slice(0, MAX_INDEXED_FILE_SYMBOLS);
}
