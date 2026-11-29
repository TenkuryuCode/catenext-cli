export type GitignoreRule = {
  baseRel: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
};

function trimGitignoreTrailingSpaces(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "\r") end -= 1;
  let trimmedEnd = end;
  while (trimmedEnd > 0 && raw[trimmedEnd - 1] === " ") {
    let backslashes = 0;
    for (let i = trimmedEnd - 2; i >= 0 && raw[i] === "\\"; i -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) break;
    trimmedEnd -= 1;
  }
  return raw.slice(0, trimmedEnd);
}

function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function findCharClassEnd(pattern: string, start: number): number {
  let i = start;
  if (pattern[i] === "!" || pattern[i] === "^") i += 1;
  if (pattern[i] === "]") i += 1;
  while (i < pattern.length) {
    if (pattern[i] === "\\") {
      i += 2;
      continue;
    }
    if (pattern[i] === "]") return i;
    i += 1;
  }
  return -1;
}

function globToRegexSource(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] ?? "";
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next !== undefined) {
        out += escapeRegexChar(next);
        i += 2;
        continue;
      }
      out += "\\\\";
      i += 1;
      continue;
    }
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const prev = i > 0 ? pattern[i - 1] : "";
        const next = pattern[i + 2];
        if ((i === 0 || prev === "/") && next === "/") {
          out += "(?:.+/)?";
          i += 3;
          continue;
        }
        if ((i === 0 || prev === "/") && next === undefined) {
          out += ".*";
          i += 2;
          continue;
        }
        out += "[^/]*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = findCharClassEnd(pattern, i + 1);
      if (close !== -1) {
        let body = pattern.slice(i + 1, close);
        if (body.startsWith("!")) {
          const rest = body.slice(1);
          body = `^${rest.startsWith("]") ? `\\]${rest.slice(1)}` : rest}`;
        } else if (body.startsWith("^")) {
          const rest = body.slice(1);
          body = `\\^${rest.startsWith("]") ? `\\]${rest.slice(1)}` : rest}`;
        } else if (body.startsWith("]")) {
          body = `\\]${body.slice(1)}`;
        }
        out += `[${body}]`;
        i = close + 1;
        continue;
      }
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  return out;
}

export function parseGitignore(content: string, baseRel = ""): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  const normalizedBase = baseRel.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = trimGitignoreTrailingSpaces(rawLine);
    if (!line || line.startsWith("#")) continue;

    let pattern = line;
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    } else if (pattern.startsWith("\\#") || pattern.startsWith("\\!")) {
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;

    let dirOnly = false;
    if (pattern.endsWith("/") && !pattern.endsWith("\\/")) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
    }
    if (!pattern) continue;

    const startsWithSlash = pattern.startsWith("/");
    if (startsWithSlash) pattern = pattern.slice(1);
    if (!pattern) continue;

    const anchored = startsWithSlash || pattern.includes("/");
    const regexSource = globToRegexSource(pattern);
    try {
      rules.push({
        baseRel: normalizedBase,
        negated,
        dirOnly,
        anchored,
        regex: new RegExp(`^${regexSource}$`),
      });
    } catch {
      // Ignore malformed patterns in user .gitignore rather than crashing indexing.
    }
  }
  return rules;
}

function matchesRulesForEntry(
  normalizedPath: string,
  entryIsDir: boolean,
  rules: readonly GitignoreRule[],
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !entryIsDir) continue;
    let relFromBase: string;
    if (!rule.baseRel) {
      relFromBase = normalizedPath;
    } else if (normalizedPath.startsWith(`${rule.baseRel}/`)) {
      relFromBase = normalizedPath.slice(rule.baseRel.length + 1);
    } else {
      continue;
    }
    if (!relFromBase) continue;

    const target = rule.anchored ? relFromBase : (relFromBase.split("/").pop() ?? relFromBase);
    if (rule.regex.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export function isGitignored(
  relPath: string,
  isDir: boolean,
  rules: readonly GitignoreRule[],
): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalized || rules.length === 0) return false;

  const segments = normalized.split("/");
  if (segments.length > 1) {
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!seg) continue;
      prefix = prefix ? `${prefix}/${seg}` : seg;
      if (matchesRulesForEntry(prefix, true, rules)) {
        return true;
      }
    }
  }

  return matchesRulesForEntry(normalized, isDir, rules);
}
