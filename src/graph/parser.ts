import {
  DOC_EXT,
  MAX_INDEXED_FILE_SYMBOLS,
  patternsForExt,
  SFC_EXT,
  TS_JS_EXT,
  TS_JS_SYMBOL_PATTERNS,
} from "./parser-constants.js";
import { parseGoImports, parsePhpImports, parsePythonImports } from "./parser-langs.js";
import { parseRustImports } from "./parser-rust.js";
import { extractSfcScriptBlocks } from "./parser-sfc.js";
import {
  MAX_SYMBOL_IMPORTS_PER_FILE,
  MAX_SYMBOL_REFERENCES_PER_FILE,
  maskTsJsComments,
  parseTsJsImports,
  parseTsJsSymbolRefs,
  type TsJsSymbolRef,
} from "./parser-ts-js.js";

export {
  CODE_EXT,
  DOC_EXT,
  INDEXABLE_EXT,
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
  if (normalizedExt && DOC_EXT.has(normalizedExt)) return parseMarkdownImports(content);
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

function forEachUnfencedMarkdownLine(
  content: string,
  visit: (line: string, lineNumber: number) => boolean | undefined,
): void {
  const lines = content.split(/\r?\n/);
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.replace(/^ {0,3}/, "");
    if (fenceChar !== null) {
      if (trimmed.startsWith(fenceChar)) {
        const closeMatch = trimmed.match(/^(`{3,}|~{3,})[ \t]*$/);
        if (closeMatch?.[1] && closeMatch[1].length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
      }
      continue;
    }

    const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (openMatch?.[1]) {
      const char = openMatch[1][0] as "`" | "~";
      const rest = trimmed.slice(openMatch[1].length);
      if (char === "~" || !rest.includes("`")) {
        fenceChar = char;
        fenceLen = openMatch[1].length;
        continue;
      }
    }

    if (visit(line, i + 1) === false) break;
  }
}

function parseMarkdownImports(content: string): string[] {
  const hits: string[] = [];
  const linkRe = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g;

  forEachUnfencedMarkdownLine(content, (line) => {
    const withoutInlineCode = line.replace(/`+[^`]*`+/g, "");
    for (const match of withoutInlineCode.matchAll(linkRe)) {
      const raw = match[1]?.trim();
      if (!raw) continue;
      let target: string;
      if (raw.startsWith("<")) {
        const closeIdx = raw.indexOf(">");
        if (closeIdx === -1) continue;
        target = raw.slice(1, closeIdx).trim();
      } else {
        target = raw.split(/\s+/)[0] ?? "";
      }
      if (!target || /^(?:https?|mailto):/i.test(target)) continue;
      if (!target.startsWith("./") && !target.startsWith("../")) continue;
      const hashIdx = target.indexOf("#");
      if (hashIdx !== -1) target = target.slice(0, hashIdx);
      if (!target || target === "./" || target === "../") continue;
      hits.push(target);
    }
    return undefined;
  });

  return [...new Set(hits)];
}

function parseMarkdownSymbols(
  content: string,
): Array<{ name: string; kind: string; line: number }> {
  const symbols: Array<{ name: string; kind: string; line: number }> = [];
  const headingRe = /^ {0,3}(#{1,3})[ \t]+(.+?)[ \t]*$/;

  forEachUnfencedMarkdownLine(content, (line, lineNumber) => {
    const match = line.match(headingRe);
    if (!match?.[2]) return undefined;
    const name = match[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (!name) return undefined;
    symbols.push({ name, kind: "heading", line: lineNumber });
    return symbols.length < MAX_INDEXED_FILE_SYMBOLS ? undefined : false;
  });

  return symbols;
}

/**
 * Extracts top-level symbol declarations and TS/JS barrel re-exports from source content.
 */
export function parseSymbols(
  content: string,
  ext?: string,
): Array<{ name: string; kind: string; line: number }> {
  const normalizedExt = ext?.toLowerCase();
  if (normalizedExt && DOC_EXT.has(normalizedExt)) {
    return parseMarkdownSymbols(content);
  }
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

/** Named bindings and lexical usages in TS/JS, including embedded SFC scripts. */
export function parseSymbolReferences(
  content: string,
  ext: string,
  symbols: ReadonlyArray<{ line: number }>,
): TsJsSymbolRef[] {
  const declarationLines = new Set(symbols.map((symbol) => symbol.line));
  if (TS_JS_EXT.has(ext)) return parseTsJsSymbolRefs(content, 0, declarationLines);
  if (!SFC_EXT.has(ext)) return [];

  const imports: TsJsSymbolRef[] = [];
  const usages: TsJsSymbolRef[] = [];
  for (const block of extractSfcScriptBlocks(content)) {
    for (const ref of parseTsJsSymbolRefs(block.code, block.startLine - 1, declarationLines)) {
      if (ref.kind === "imports_symbol" && imports.length < MAX_SYMBOL_IMPORTS_PER_FILE) {
        imports.push(ref);
      } else if (ref.kind === "references" && usages.length < MAX_SYMBOL_REFERENCES_PER_FILE) {
        usages.push(ref);
      }
    }
    if (
      imports.length >= MAX_SYMBOL_IMPORTS_PER_FILE &&
      usages.length >= MAX_SYMBOL_REFERENCES_PER_FILE
    )
      break;
  }
  return [...imports, ...usages];
}
