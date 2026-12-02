import { TASK_STATUSES } from "@catenext/shared";
import { createStyler, type Styler } from "./color.js";

export type CheckBadgeStatus = boolean | "pass" | "warn" | "fail";

const STATUS_STYLES: Record<string, { icon: string; apply: (s: Styler, text: string) => string }> =
  {
    TODO: { icon: "○", apply: (s, t) => s.blue(t) },
    IN_PROGRESS: { icon: "●", apply: (s, t) => s.cyan(t) },
    NEEDS_REVIEW: { icon: "●", apply: (s, t) => s.yellow(t) },
    REVISION_REQUESTED: { icon: "●", apply: (s, t) => s.magenta(t) },
    DONE: { icon: "✓", apply: (s, t) => s.green(t) },
    BLOCKED: { icon: "✗", apply: (s, t) => s.red(t) },
    DRAFT: { icon: "◌", apply: (s, t) => s.dim(t) },
  };

/**
 * Render a colored/plain status badge for Catenext task statuses.
 */
export function statusBadge(status: string, styler: Styler = createStyler()): string {
  const normalized = status.trim().toUpperCase();
  const entry = STATUS_STYLES[normalized];
  if (!entry) {
    return styler.gray(status);
  }
  return entry.apply(styler, `${entry.icon} ${normalized}`);
}

/**
 * Colour `text` with the colour assigned to a task status (same palette as `statusBadge`).
 * Unknown statuses fall back to gray; a disabled styler (NO_COLOR, non-TTY, --json) returns plain text.
 */
export function statusColor(status: string, text: string, styler: Styler = createStyler()): string {
  const entry = STATUS_STYLES[status.trim().toUpperCase()];
  return entry ? entry.apply(styler, text) : styler.gray(text);
}

export interface FormatStatusCountsOptions {
  styler?: Styler;
  /** Renders one status/count pair (default: `STATUS:n`). */
  pair?: (status: string, count: number) => string;
  /** Joiner between pairs (default: a single space). */
  separator?: string;
}

/**
 * Format per-status counts in canonical lifecycle order (DRAFT → DONE), each coloured by status.
 * Zero counts are skipped; unknown keys follow in their original order. Returns `""` when empty.
 */
export function formatStatusCounts(
  counts: Readonly<Record<string, number | undefined>>,
  opts: FormatStatusCountsOptions = {},
): string {
  const styler = opts.styler ?? createStyler();
  const pair = opts.pair ?? ((status, count) => `${status}:${count}`);
  const known: readonly string[] = TASK_STATUSES;
  const keys = [
    ...TASK_STATUSES.filter((status) => status in counts),
    ...Object.keys(counts).filter((key) => !known.includes(key)),
  ];
  return keys
    .filter((key) => (counts[key] ?? 0) > 0)
    .map((key) => statusColor(key, pair(key, counts[key] ?? 0), styler))
    .join(opts.separator ?? " ");
}

/**
 * Render a compact check status indicator (`✓`, `!`, or `✗`).
 */
export function checkBadge(ok: CheckBadgeStatus, styler: Styler = createStyler()): string {
  if (ok === true || ok === "pass") return styler.green("✓");
  if (ok === "warn") return styler.yellow("!");
  return styler.red("✗");
}

function toEpochMs(value: string | number | Date): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" && value.trim().length > 0) {
    return Date.parse(value);
  }
  return Number.NaN;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

function formatUnit(absMs: number): string {
  if (absMs < HOUR_MS) return `${Math.floor(absMs / MINUTE_MS)}m`;
  if (absMs < DAY_MS) return `${Math.floor(absMs / HOUR_MS)}h`;
  if (absMs < MONTH_MS) return `${Math.floor(absMs / DAY_MS)}d`;
  if (absMs < YEAR_MS) return `${Math.floor(absMs / MONTH_MS)}mo`;
  return `${Math.floor(absMs / YEAR_MS)}y`;
}

/**
 * Format an ISO timestamp, epoch ms, or Date as a compact relative time string
 * (e.g. `just now`, `5m ago`, `2h ago`, `3d ago`).
 */
export function formatRelativeTime(
  isoOrMs: string | number | Date,
  now: string | number | Date = Date.now(),
): string {
  const targetMs = toEpochMs(isoOrMs);
  const nowMs = toEpochMs(now);
  if (Number.isNaN(targetMs) || Number.isNaN(nowMs)) {
    return "-";
  }

  const diffMs = nowMs - targetMs;
  const absMs = Math.abs(diffMs);
  if (absMs < MINUTE_MS) {
    return "just now";
  }

  const unit = formatUnit(absMs);
  return diffMs >= 0 ? `${unit} ago` : `in ${unit}`;
}
