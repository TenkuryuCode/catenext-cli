export type TsJsImportEntry = {
  spec: string;
  kind: "imports" | "reexport";
};

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "of",
  "else",
  "do",
  "export",
]);

function canPrecedeRegexLiteral(out: string): boolean {
  let k = out.length - 1;
  while (k >= 0 && (out[k] === " " || out[k] === "\t" || out[k] === "\n" || out[k] === "\r")) {
    k--;
  }
  if (k < 0) return true;
  const ch = out[k] ?? "";
  if (ch === "+" || ch === "-") {
    return out[k - 1] !== ch;
  }
  if (ch === ">") {
    return out[k - 1] === "=";
  }
  if ("({[;,:=!?&|^~*%}".includes(ch)) {
    return true;
  }
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/.test(out[start - 1] ?? "")) {
      start--;
    }
    if (start > 0 && out[start - 1] === ".") return false;
    return REGEX_PREFIX_KEYWORDS.has(out.slice(start, k + 1));
  }
  return false;
}

function findRegexLiteralEnd(content: string, startSlash: number): number {
  let j = startSlash + 1;
  let inClass = false;
  while (j < content.length) {
    const rc = content[j] ?? "";
    if (rc === "\n" || rc === "\r") return -1;
    if (rc === "\\") {
      if (j + 1 >= content.length) return -1;
      const escaped = content[j + 1] ?? "";
      if (escaped === "\n" || escaped === "\r") return -1;
      j += 2;
      continue;
    }
    if (rc === "[" && !inClass) {
      inClass = true;
      j++;
      continue;
    }
    if (rc === "]" && inClass) {
      inClass = false;
      j++;
      continue;
    }
    if (rc === "/" && !inClass) {
      return j;
    }
    j++;
  }
  return -1;
}

export function maskTsJsComments(content: string): string {
  let out = "";
  let i = 0;
  while (i < content.length) {
    const ch = content[i] ?? "";
    const next = content[i + 1] ?? "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < content.length) {
        const sc = content[i] ?? "";
        out += sc;
        i++;
        if (sc === "\\") {
          if (i < content.length) {
            out += content[i] ?? "";
            i++;
          }
          continue;
        }
        if (sc === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < content.length && content[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      const closeIdx = content.indexOf("*/", i + 2);
      const endIdx = closeIdx !== -1 ? closeIdx + 2 : content.length;
      for (let j = i; j < endIdx; j++) {
        out += content[j] === "\n" ? "\n" : " ";
      }
      i = endIdx;
      continue;
    }
    if (ch === "/" && canPrecedeRegexLiteral(out)) {
      const endSlash = findRegexLiteralEnd(content, i);
      if (endSlash !== -1) {
        out += `/${" ".repeat(endSlash - i - 1)}/`;
        i = endSlash + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extracts TS/JS import and re-export entries, preserving whether each specifier is an import or re-export.
 */
export function parseTsJsImportEntries(
  content: string,
  includeNonRelative = false,
): TsJsImportEntry[] {
  const cleaned = maskTsJsComments(content);
  const bySpec = new Map<string, "imports" | "reexport">();
  const add = (spec: string | undefined, kind: "imports" | "reexport") => {
    if (!spec) return;
    if (!includeNonRelative && !spec.startsWith(".")) return;
    const prev = bySpec.get(spec);
    if (!prev || (prev === "reexport" && kind === "imports")) {
      bySpec.set(spec, kind);
    }
  };

  const stmtRe =
    /(?:^|[;\n{}])\s*(?:(import)\s+(?:[^'";]+?\s+from\s*)?["']([^"']+)["']|(export)(?:\s+|\s*(?=[{*]))[^'";]+?\bfrom\s*["']([^"']+)["'])/g;
  for (const match of cleaned.matchAll(stmtRe)) {
    if (match[1]) {
      add(match[2], "imports");
    } else if (match[3]) {
      add(match[4], "reexport");
    }
  }

  const callRe = /(?<![.\w$])(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of cleaned.matchAll(callRe)) {
    add(match[1], "imports");
  }

  return [...bySpec.entries()].map(([spec, kind]) => ({ spec, kind }));
}

export function parseTsJsImports(content: string, includeNonRelative = false): string[] {
  return parseTsJsImportEntries(content, includeNonRelative).map((entry) => entry.spec);
}

/** Max named-import bindings recorded per file (`imports_symbol` edges). */
export const MAX_SYMBOL_IMPORTS_PER_FILE = 100;
/** Max usage sites recorded per file (`references` edges); bounds edge growth on large files. */
export const MAX_SYMBOL_REFERENCES_PER_FILE = 200;

export type TsJsNamedImport = {
  spec: string;
  /** Name exported by the target module. */
  imported: string;
  /** Local binding name (alias) in the importing file. */
  local: string;
  line: number;
  /** `export { x } from` bindings: recorded as imports but never scanned for usages. */
  reexport: boolean;
};

export type TsJsSymbolRef = {
  spec: string;
  imported: string;
  line: number;
  kind: "imports_symbol" | "references";
  fromLine?: number;
  fromName?: string;
};

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineForOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** Blank string/template literal bodies (length and newlines preserved). Input must be comment-masked. */
function maskTsJsStrings(cleaned: string): string {
  let out = "";
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i] ?? "";
    if (ch !== '"' && ch !== "'" && ch !== "`") {
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
    while (i < cleaned.length) {
      const sc = cleaned[i] ?? "";
      if (sc === "\\") {
        const escaped = cleaned[i + 1];
        out += " ";
        if (escaped !== undefined) out += escaped === "\n" ? "\n" : " ";
        i += 2;
        continue;
      }
      if (sc === ch) {
        out += ch;
        i++;
        break;
      }
      out += sc === "\n" ? "\n" : " ";
      i++;
    }
  }
  return out;
}

function parseNamedImportsFromCleaned(
  cleaned: string,
  lineOffset: number,
  code = maskTsJsStrings(cleaned),
): { imports: TsJsNamedImport[]; spans: Array<[number, number]> } {
  const starts = computeLineStarts(cleaned);
  const imports: TsJsNamedImport[] = [];
  const spans: Array<[number, number]> = [];
  const re =
    /(?:^|[;\n{}])\s*(import|export)(?:\s+type)?\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of cleaned.matchAll(re)) {
    const keyword = match[1];
    const body = match[2] ?? "";
    const spec = match[3];
    if (!keyword || !spec) continue;
    const start = match.index ?? 0;
    const keywordOffset = start + match[0].indexOf(keyword);
    if (code.slice(keywordOffset, keywordOffset + keyword.length) !== keyword) continue;
    spans.push([keywordOffset, start + match[0].length]);
    if (imports.length >= MAX_SYMBOL_IMPORTS_PER_FILE) continue;
    const bodyStart = start + match[0].indexOf("{") + 1;
    let cursor = 0;
    for (const part of body.split(",")) {
      const partOffset = bodyStart + cursor;
      cursor += part.length + 1;
      const trimmed = part
        .trim()
        .replace(/^type\s+/, "")
        .trim();
      const m = trimmed.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      const imported = m?.[1];
      if (!imported || imported === "default") continue;
      const local = m?.[2] ?? imported;
      const leadingWs = part.length - part.trimStart().length;
      imports.push({
        spec,
        imported,
        local,
        line: lineOffset + lineForOffset(starts, partOffset + leadingWs),
        reexport: keyword === "export",
      });
      if (imports.length >= MAX_SYMBOL_IMPORTS_PER_FILE) break;
    }
  }
  return { imports, spans };
}

/** Extracts named import / named re-export bindings (`import { a as b } from "./x"`). */
export function parseTsJsNamedImports(content: string, lineOffset = 0): TsJsNamedImport[] {
  return parseNamedImportsFromCleaned(maskTsJsComments(content), lineOffset).imports;
}

/**
 * Extracts bounded symbol-level refs: one `imports_symbol` per named binding and one
 * `references` per (binding, line) usage of an imported local name. Usages inside comments,
 * strings, import statements, and member accesses (`obj.name`) are ignored.
 */
export function parseTsJsSymbolRefs(
  content: string,
  lineOffset = 0,
  declarationLines: ReadonlySet<number> = new Set(),
): TsJsSymbolRef[] {
  const cleaned = maskTsJsComments(content);
  const code = maskTsJsStrings(cleaned);
  const { imports, spans } = parseNamedImportsFromCleaned(cleaned, lineOffset, code);
  const out: TsJsSymbolRef[] = imports.map((imp) => ({
    spec: imp.spec,
    imported: imp.imported,
    line: imp.line,
    kind: "imports_symbol" as const,
    ...(imp.reexport && declarationLines.has(imp.line)
      ? { fromLine: imp.line, fromName: imp.local }
      : {}),
  }));
  const byLocal = new Map<string, TsJsNamedImport>();
  for (const imp of imports) {
    if (!imp.reexport && !byLocal.has(imp.local)) byLocal.set(imp.local, imp);
  }
  if (byLocal.size === 0) return out;

  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    parts.push(code.slice(cursor, start), code.slice(start, end).replace(/[^\n]/g, " "));
    cursor = end;
  }
  parts.push(code.slice(cursor));
  const masked = parts.join("");
  const starts = computeLineStarts(masked);
  const seen = new Set<string>();
  let refs = 0;
  let braceDepth = 0;
  let blockOwner: number | undefined;
  for (const match of masked.matchAll(/[{}]|[A-Za-z_$][\w$]*/g)) {
    const name = match[0];
    const idx = match.index ?? 0;
    const line = lineOffset + lineForOffset(starts, idx);
    if (name === "{") {
      if (braceDepth++ === 0) blockOwner = declarationLines.has(line) ? line : undefined;
      continue;
    }
    if (name === "}") {
      if (braceDepth > 0 && --braceDepth === 0) blockOwner = undefined;
      continue;
    }
    const imp = byLocal.get(name);
    if (!imp) continue;
    let prev = idx - 1;
    while (prev >= 0 && /\s/.test(masked[prev] ?? "")) prev--;
    if (masked[prev] === "." && masked.slice(prev - 2, prev + 1) !== "...") continue;
    let next = idx + name.length;
    while (next < masked.length && /[ \t]/.test(masked[next] ?? "")) next++;
    if (masked[next] === ":") continue;
    const key = `${name}\0${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fromLine = blockOwner ?? (declarationLines.has(line) ? line : undefined);
    out.push({
      spec: imp.spec,
      imported: imp.imported,
      line,
      kind: "references",
      ...(fromLine === undefined ? {} : { fromLine }),
    });
    if (++refs >= MAX_SYMBOL_REFERENCES_PER_FILE) break;
  }
  return out;
}
