import { createStyler, type GlyphOptions, getGlyphs, type Styler } from "./color.js";

export interface BannerOptions {
  /** CLI version string (e.g. `"0.20.1"` or `"v0.20.1"`). */
  version?: string;
  /** Optional subtitle displayed alongside the wordmark. */
  subtitle?: string;
  /** Optional styler instance (defaults to `createStyler()`). */
  styler?: Styler;
  /** Glyph capability override (env/platform), for deterministic tests. */
  glyphs?: GlyphOptions;
}

function formatVersion(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

/**
 * Render a crisp, compact Unicode `catenext` logo + wordmark banner.
 * Degrades cleanly to plain text when `NO_COLOR` or non-TTY is active.
 */
export function renderCatenextBanner(opts: BannerOptions = {}): string {
  const styler = opts.styler ?? createStyler();
  const versionText = opts.version ? formatVersion(opts.version) : "";
  const subtitleText = opts.subtitle?.trim() ?? "";

  const wordmark = styler.bold(styler.white("catenext"));
  const versionBadge = versionText ? `  ${styler.dim(versionText)}` : "";
  const subtitleSuffix = subtitleText ? `  ${styler.dim(subtitleText)}` : "";

  const g = getGlyphs(opts.glyphs);
  const line1 = `${styler.cyan(g.bannerTop)}  ${wordmark}${versionBadge}`;
  const line2 = `${styler.cyan(g.bannerMid)}${subtitleSuffix}`;
  const line3 = styler.cyan(g.bannerBottom);

  return `${line1}\n${line2}\n${line3}`;
}
