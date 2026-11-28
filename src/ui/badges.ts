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
