export function parsePhpImports(content: string): string[] {
  const hits: string[] = [];
  const groupRe =
    /^\s*use\s+(?!(?:function|const)\b)([\\A-Za-z_][\\A-Za-z0-9_]*\\)\s*\{([^}]+)\}\s*;/gm;
  for (const match of content.matchAll(groupRe)) {
    const prefix = (match[1] ?? "").replace(/^\\+/, "");
    const body = match[2] ?? "";
    for (const rawItem of body.split(",")) {
      const trimmed = rawItem.trim();
      if (!trimmed || /^(?:function|const)\s+/i.test(trimmed)) continue;
      const fqn = trimmed
        .replace(/\s+as\s+[A-Za-z_]\w*$/i, "")
        .replace(/^\\+/, "")
        .trim();
      if (fqn) hits.push(`${prefix}${fqn}`);
    }
  }

  const singleRe =
    /^\s*use\s+(?!(?:function|const)\b)([\\A-Za-z_][\\A-Za-z0-9_]*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[\\A-Za-z_][\\A-Za-z0-9_]*(?:\s+as\s+[A-Za-z_]\w*)?)*)\s*;/gm;
  for (const match of content.matchAll(singleRe)) {
    const clause = match[1] ?? "";
    for (const rawItem of clause.split(",")) {
      const fqn = rawItem
        .trim()
        .replace(/\s+as\s+[A-Za-z_]\w*$/i, "")
        .replace(/^\\+/, "")
        .trim();
      if (fqn) hits.push(fqn);
    }
  }
  return [...new Set(hits)];
}

function stripGoComments(content: string): string {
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
      i += 2;
      while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) {
        if (content[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      out += " ";
      continue;
    }
    if (ch === '"') {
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
        if (sc === '"') break;
      }
      continue;
    }
    if (ch === "`") {
      out += ch;
      i++;
      while (i < content.length) {
        const rc = content[i] ?? "";
        out += rc;
        i++;
        if (rc === "`") break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function parseGoImports(content: string): string[] {
  const cleaned = stripGoComments(content);
  const hits: string[] = [];

  const groupRe = /^\s*import\s*\(([\s\S]*?)\)/gm;
  for (const match of cleaned.matchAll(groupRe)) {
    const body = match[1] ?? "";
    for (const strMatch of body.matchAll(/"([^"\n]+)"|`([^`\n]+)`/g)) {
      const spec = (strMatch[1] ?? strMatch[2] ?? "").trim();
      if (spec) hits.push(spec);
    }
  }

  const singleRe = /^\s*import\s+(?:(?:[A-Za-z_]\w*|\.|_)\s+)?(?:"([^"\n]+)"|`([^`\n]+)`)/gm;
  for (const match of cleaned.matchAll(singleRe)) {
    const spec = (match[1] ?? match[2] ?? "").trim();
    if (spec) hits.push(spec);
  }

  return [...new Set(hits)];
}

export function parsePythonImports(content: string): string[] {
  const hits: string[] = [];

  const relRe = /^\s*from\s+(\.+)([A-Za-z_][A-Za-z0-9_.]*)?\s+import\b/gm;
  for (const match of content.matchAll(relRe)) {
    const dots = match[1] ?? ".";
    const mod = match[2] ?? "";
    const prefix = dots.length === 1 ? "./" : "../".repeat(dots.length - 1);
    if (mod) {
      hits.push(`${prefix}${mod.replaceAll(".", "/")}`);
    } else {
      hits.push(dots.length === 1 ? "." : prefix.slice(0, -1));
    }
  }

  const fromRe = /^\s*from\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s+import\b/gm;
  for (const match of content.matchAll(fromRe)) {
    const mod = match[1];
    if (mod) hits.push(mod);
  }

  const importRe = /^\s*import\s+([^\n#;]+)/gm;
  for (const match of content.matchAll(importRe)) {
    const clause = match[1] ?? "";
    for (const rawItem of clause.split(",")) {
      const mod = rawItem
        .trim()
        .replace(/\s+as\s+[A-Za-z_]\w*$/, "")
        .trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(mod)) {
        hits.push(mod);
      }
    }
  }

  return [...new Set(hits)];
}
