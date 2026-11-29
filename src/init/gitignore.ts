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
];

/** Per-user Claude Code settings (managed allows); `.claude/settings.json` stays shared. */
export const CLAUDE_LOCAL_SETTINGS_IGNORE =
  claudeCodeAdapter.gitignorePatterns?.[0] ?? ".claude/settings.local.json";

const covered = (lines: readonly string[], ...patterns: string[]) =>
  patterns.some((pattern) => lines.includes(pattern) || lines.includes(`/${pattern}`));

/**
 * Keep local state private, including after remove. Preserve existing ignore patterns.
 * `claudeCode` also ignores `.claude/settings.local.json` (Claude Code platform only).
 */
export function ensureGitignore(
  source: string | null,
  opts: { claudeCode?: boolean } = {},
): string {
  const text = source ?? "";
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const missing = covered(lines, ".catenext/")
    ? []
    : LOCAL_PATHS.filter((path) => !covered(lines, path));
  if (opts.claudeCode && !covered(lines, CLAUDE_LOCAL_SETTINGS_IGNORE, ".claude/", ".claude")) {
    missing.push(CLAUDE_LOCAL_SETTINGS_IGNORE);
  }
  if (missing.length === 0) return text;
  const prefix = text === "" ? "" : text.endsWith("\n") ? eol : `${eol}${eol}`;
  return `${text}${prefix}# Catenext: state dan cache lokal, jangan di-commit${eol}${missing.join(eol)}${eol}`;
}
