import { stripVTControlCharacters, styleText } from "node:util";

export type StyleFormat = Parameters<typeof styleText>[0];

export interface ColorOptions {
  /** Explicitly force color on (`true`) or off (`false`). */
  color?: boolean;
  /** Disable color when `--json` output mode is active. */
  json?: boolean;
  /** Override environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Override TTY detection (defaults to `Boolean(process.stdout.isTTY)`). */
  isTTY?: boolean;
}

export interface Styler {
  readonly enabled: boolean;
  style(format: StyleFormat, text: string): string;
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  blue(text: string): string;
  magenta(text: string): string;
  cyan(text: string): string;
  gray(text: string): string;
  white(text: string): string;
}

/**
 * Determine whether ANSI color sequences should be emitted.
 * Respects `--json`, `NO_COLOR`, `FORCE_COLOR=0`, `TERM=dumb`, and `!isTTY`.
 */
export function shouldUseColor(opts: ColorOptions = {}): boolean {
  if (opts.json) return false;
  if (opts.color === false) return false;

  const env = opts.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR === "0") return false;
  if (env.TERM === "dumb") return false;

  if (opts.color === true) return true;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "") return true;

  const isTTY = opts.isTTY ?? Boolean(process.stdout.isTTY);
  return isTTY;
}

/**
 * Create a zero-dependency styler backed by `node:util` `styleText`.
 * Returns raw text untouched whenever color is disabled.
 */
export function createStyler(opts: ColorOptions = {}): Styler {
  const enabled = shouldUseColor(opts);
  const style = (format: StyleFormat, text: string): string => {
    if (!enabled || text.length === 0) return text;
    return styleText(format, text, { validateStream: false });
  };

  return {
    enabled,
    style,
    bold: (text) => style("bold", text),
    dim: (text) => style("dim", text),
    red: (text) => style("red", text),
    green: (text) => style("green", text),
    yellow: (text) => style("yellow", text),
    blue: (text) => style("blue", text),
    magenta: (text) => style("magenta", text),
    cyan: (text) => style("cyan", text),
    gray: (text) => style("gray", text),
    white: (text) => style("white", text),
  };
}

/** Strip ANSI/VT escape sequences from a string. */
export function stripAnsi(text: string): string {
  return stripVTControlCharacters(text);
}

/** Return the visible character length of a string (excluding ANSI escapes). */
export function visibleWidth(text: string): number {
  return stripVTControlCharacters(text).length;
}

export interface GlyphOptions {
  /** Override environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Override platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

/**
 * Whether Unicode glyphs (box drawing, cross marks) are safe to print.
 * `CATENEXT_ASCII=1` forces ASCII, `CATENEXT_ASCII=0` forces Unicode. On win32 Unicode is only
 * assumed for Windows Terminal / known VT hosts / UTF-8 locales; legacy conhost falls back to ASCII.
 */
export function supportsUnicode(opts: GlyphOptions = {}): boolean {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (env.CATENEXT_ASCII === "1") return false;
  if (env.CATENEXT_ASCII === "0") return true;
  if (platform !== "win32") return true;
  if (env.WT_SESSION || env.ConEmuTask || env.TERM_PROGRAM || env.TERM?.startsWith("xterm")) {
    return true;
  }
  const locale = `${env.LC_ALL ?? ""}${env.LC_CTYPE ?? ""}${env.LANG ?? ""}`;
  return /utf-?8/i.test(locale);
}

export interface Glyphs {
  readonly unicode: boolean;
  readonly cross: string;
  readonly bannerTop: string;
  readonly bannerMid: string;
  readonly bannerBottom: string;
}

/** Glyph set for the current terminal capability (deterministic given `opts`). */
export function getGlyphs(opts: GlyphOptions = {}): Glyphs {
  if (supportsUnicode(opts)) {
    return {
      unicode: true,
      cross: "✗",
      bannerTop: "╭─╮╭─╮",
      bannerMid: "│ ╰╯ │",
      bannerBottom: "╰─╮╭─╯",
    };
  }
  return {
    unicode: false,
    cross: "x",
    bannerTop: "/-\\/-\\",
    bannerMid: "| \\/ |",
    bannerBottom: "\\-/\\-/",
  };
}
