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
