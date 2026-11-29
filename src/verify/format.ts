import { checkBadge, createStyler, type Styler } from "../ui/index.js";

export interface CheckLine {
  ok: boolean;
  /** Passing but worth attention: shown with a `!` badge and its hint; never fails verify. */
  warn?: boolean;
  label: string;
  hint?: string;
  /** Stable id for doctor JSON reports. */
  id?: string;
  /** Drives numbered `next-fix` suggestions in doctor / verify output. */
  fixKey?: "init" | "sync" | "sync-force" | "sync-fix" | "skills" | "verify";
}

export const NEXT_FIX_TIPS: Record<NonNullable<CheckLine["fixKey"]>, string> = {
  init: "Run `catenext init` (or `catenext init --platform <id>`) if this repo is not set up yet.",
  sync: "Run `catenext sync` to align MCP entries, `.gitignore`, and the AGENTS.md Catenext block.",
  "sync-force":
    "Run `catenext sync --force` to refresh CATENEXT.md, platform entry pointers, AGENTS.md block, and agent stubs.",
  "sync-fix": "Run `catenext sync --fix` for duplicate, stale, or repo-mismatched MCP entries.",
  skills:
    "Fix invalid files under `.catenext/skills/` (frontmatter, name=file, content rules); inspect with `catenext skill list`.",
  verify: "Run `catenext verify` after syncing, then restart your IDE.",
};

/** Ordered, de-duplicated numbered tips for artifact/MCP/skill hygiene failures. */
export function formatNextFixTips(lines: CheckLine[]): string {
  const order: NonNullable<CheckLine["fixKey"]>[] = [
    "init",
    "sync-fix",
    "sync",
    "sync-force",
    "skills",
    "verify",
  ];
  const wanted = new Set(
    lines
      .filter((line) => !line.ok && line.fixKey)
      .map((line) => line.fixKey as NonNullable<CheckLine["fixKey"]>),
  );
  if (wanted.size > 0 && lines.some((line) => !line.ok)) wanted.add("verify");
  if (wanted.size === 0) return "";
  const tips = order
    .filter((key) => wanted.has(key))
    .map((key, index) => `${index + 1}. ${NEXT_FIX_TIPS[key]}`);
  return ["Next steps:", ...tips].join("\n");
}

export function formatChecks(lines: CheckLine[], opts: { styler?: Styler } = {}): string {
  const styler = opts.styler ?? createStyler();
  const body = lines
    .map(
      ({ ok, warn, label, hint }) =>
        `${checkBadge(warn && ok ? "warn" : ok, styler)} ${label}${hint && (!ok || warn) ? `\n${styler.dim(`    → ${hint}`)}` : ""}`,
    )
    .join("\n");
  const nextFix = formatNextFixTips(lines);
  return nextFix ? `${body}\n\n${nextFix}` : body;
}
