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
  init: "Jalankan `catenext init` (atau `catenext init --platform <id>`) bila repo ini belum disiapkan.",
  sync: "Jalankan `catenext sync` untuk menyelaraskan entri MCP, `.gitignore`, blok Catenext di AGENTS.md, dan pointer platform.",
  "sync-force":
    "Jalankan `catenext sync --force` untuk memperbarui CATENEXT.md, pointer entri platform, blok AGENTS.md, dan stub agen.",
  "sync-fix":
    "Jalankan `catenext sync --fix` untuk entri MCP yang ganda, basi, atau tidak sesuai repo.",
  skills:
    "Perbaiki file tidak valid di `.catenext/skills/` (frontmatter, name=file, aturan isi); periksa dengan `catenext skill list`.",
  verify: "Jalankan `catenext verify` setelah sync, lalu mulai ulang IDE Anda.",
};

/** Heading init/sync print above fix tips (Indonesian output). */
export const FIX_TIPS_HEADING_ID = "Langkah perbaikan:";

/**
 * Ordered, de-duplicated numbered tips for artifact/MCP/skill hygiene failures.
 * `heading` defaults to the doctor/verify heading; init and sync pass {@link FIX_TIPS_HEADING_ID}.
 */
export function formatNextFixTips(lines: CheckLine[], opts: { heading?: string } = {}): string {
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
  return [opts.heading ?? "Next steps:", ...tips].join("\n");
}

export function formatChecks(
  lines: CheckLine[],
  opts: { styler?: Styler; heading?: string } = {},
): string {
  const styler = opts.styler ?? createStyler();
  const body = lines
    .map(
      ({ ok, warn, label, hint }) =>
        `${checkBadge(warn && ok ? "warn" : ok, styler)} ${label}${hint && (!ok || warn) ? `\n${styler.dim(`    → ${hint}`)}` : ""}`,
    )
    .join("\n");
  const nextFix = formatNextFixTips(lines, { heading: opts.heading });
  return nextFix ? `${body}\n\n${nextFix}` : body;
}
