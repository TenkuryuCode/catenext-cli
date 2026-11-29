function sanitizeRustCode(content: string): string {
  let out = "";
  let i = 0;
  while (i < content.length) {
    const ch = content[i] ?? "";
    const next = content[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < content.length && content[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < content.length && depth > 0) {
        if (content[i] === "/" && content[i + 1] === "*") {
          depth++;
          i += 2;
          continue;
        }
        if (content[i] === "*" && content[i + 1] === "/") {
          depth--;
          i += 2;
          continue;
        }
        if (content[i] === "\n") out += "\n";
        i++;
      }
      out += " ";
      continue;
    }
    if (ch === "r" && (next === '"' || next === "#")) {
      let hashes = 0;
      let j = i + 1;
      while (j < content.length && content[j] === "#") {
        hashes++;
        j++;
      }
      if (content[j] === '"') {
        j++;
        while (j < content.length) {
          if (content[j] === '"') {
            let matchHashes = 0;
            while (matchHashes < hashes && content[j + 1 + matchHashes] === "#") {
              matchHashes++;
            }
            if (matchHashes === hashes) {
              j += 1 + hashes;
              break;
            }
          }
          if (content[j] === "\n") out += "\n";
          j++;
        }
        out += " ";
        i = j;
        continue;
      }
    }
    if (ch === '"') {
      i++;
      while (i < content.length) {
        const sc = content[i] ?? "";
        i++;
        if (sc === "\\") {
          i++;
          continue;
        }
        if (sc === "\n") out += "\n";
        if (sc === '"') break;
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      if (next === "\\") {
        let j = i + 2;
        while (j < content.length && content[j] !== "'" && content[j] !== "\n") {
          if (j - i > 8) break;
          j++;
        }
        if (content[j] === "'") {
          out += " ";
          i = j + 1;
          continue;
        }
      } else if (next && next !== "'" && content[i + 2] === "'") {
        out += " ";
        i += 3;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function expandRustUseTree(prefix: string, tree: string, out: string[]): void {
  const cleaned = tree.trim();
  if (!cleaned) return;
  const braceStart = cleaned.indexOf("{");
  if (braceStart === -1) {
    let leaf = cleaned.replace(/\s+as\s+[A-Za-z_]\w*$/g, "").trim();
    if (leaf === "*") {
      if (prefix) out.push(prefix);
      return;
    }
    if (leaf.endsWith("::*")) {
      leaf = leaf.slice(0, -3).trim();
    }
    if (!leaf || leaf === "self") {
      if (prefix) out.push(prefix);
      return;
    }
    const full = prefix ? `${prefix}::${leaf}` : leaf;
    out.push(full.replace(/^::+|::+$/g, ""));
    return;
  }

  const head = cleaned
    .slice(0, braceStart)
    .replace(/::\s*$/, "")
    .trim();
  const nextPrefix = head ? (prefix ? `${prefix}::${head}` : head) : prefix;

  let depth = 0;
  let braceEnd = -1;
  for (let i = braceStart; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        braceEnd = i;
        break;
      }
    }
  }
  if (braceEnd === -1) return;

  const inner = cleaned.slice(braceStart + 1, braceEnd);
  const items: string[] = [];
  let itemStart = 0;
  let innerDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "{") innerDepth++;
    else if (ch === "}") innerDepth--;
    else if (ch === "," && innerDepth === 0) {
      items.push(inner.slice(itemStart, i));
      itemStart = i + 1;
    }
  }
  items.push(inner.slice(itemStart));

  for (const item of items) {
    expandRustUseTree(nextPrefix, item, out);
  }
}

export function parseRustImports(content: string): string[] {
  const cleaned = sanitizeRustCode(content);
  const hits: string[] = [];

  const modRe = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm;
  for (const match of cleaned.matchAll(modRe)) {
    const name = match[1];
    if (name) hits.push(`mod::${name}`);
  }

  const useRe = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/gm;
  for (const match of cleaned.matchAll(useRe)) {
    const tree = match[1] ?? "";
    const expanded: string[] = [];
    expandRustUseTree("", tree, expanded);
    for (const item of expanded) {
      const normalized = item.replace(/\s+/g, "").replace(/^::+/, "");
      if (
        normalized.startsWith("crate::") ||
        normalized.startsWith("super::") ||
        normalized.startsWith("self::")
      ) {
        hits.push(normalized);
      }
    }
  }

  return [...new Set(hits)];
}
