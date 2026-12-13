import { claudeCodeAdapter } from "../platforms/claude-code/index.js";

const LOCAL_PATHS = [
  ".catenext/catenext.sqlite",
  ".catenext/catenext.sqlite.lock/",
  ".catenext/catenext.sqlite-journal",
  ".catenext/catenext.sqlite-wal",
  ".catenext/catenext.sqlite-shm",
  ".catenext/state.json",
  ".catenext/state.json.bak",
  ".catenext/state.json.lock/",
  ".catenext/state.json.*.tmp",
  ".catenext/cache/",
  ".catenext/runs/",
];

export const SECURITY_IGNORE_PATTERNS: readonly string[] = [
  ".env",
  ".env.*",
  "!.env.example",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.crt",
  "*.cer",
  "*.der",
  "*.keystore",
  "*.jks",
  "keystore.properties",
  "*.mobileprovision",
  "*.ipa",
  "*.apk",
  "*.aab",
  "secrets.*",
  "*.secret",
];

/** Per-user Claude Code settings (managed allows); `.claude/settings.json` stays shared. */
export const CLAUDE_LOCAL_SETTINGS_IGNORE =
  claudeCodeAdapter.gitignorePatterns?.[0] ?? ".claude/settings.local.json";

const covered = (lines: readonly string[], ...patterns: string[]) =>
  patterns.some((pattern) => lines.includes(pattern) || lines.includes(`/${pattern}`));

function appendIgnoreSection(
  source: string | null,
  header: string,
  patterns: readonly string[],
): string {
  const text = source ?? "";
  if (patterns.length === 0) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const prefix = text === "" ? "" : text.endsWith("\n") ? eol : `${eol}${eol}`;
  return `${text}${prefix}${header}${eol}${patterns.join(eol)}${eol}`;
}

/** Ensure env, private key, and mobile keystore secrets are never committed. */
export function ensureSecurityGitignore(source: string | null): string {
  const text = source ?? "";
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const missing = SECURITY_IGNORE_PATTERNS.filter((pattern) => !covered(lines, pattern));
  return appendIgnoreSection(text, "# Security: env, keys, and keystores — never commit", missing);
}

/**
 * Keep local state private, including after remove. Preserve existing ignore patterns.
 * `claudeCode` also ignores `.claude/settings.local.json` (Claude Code platform only).
 * `security` also ignores `.env`, private keys, and mobile keystores.
 */
export function ensureGitignore(
  source: string | null,
  opts: { claudeCode?: boolean; security?: boolean } = {},
): string {
  const text = source ?? "";
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const missing = covered(lines, ".catenext/")
    ? []
    : LOCAL_PATHS.filter((path) => !covered(lines, path));
  if (opts.claudeCode && !covered(lines, CLAUDE_LOCAL_SETTINGS_IGNORE, ".claude/", ".claude")) {
    missing.push(CLAUDE_LOCAL_SETTINGS_IGNORE);
  }
  const withLocal = appendIgnoreSection(
    text,
    "# Catenext: state dan cache lokal, jangan di-commit",
    missing,
  );
  return opts.security ? ensureSecurityGitignore(withLocal) : withLocal;
}
