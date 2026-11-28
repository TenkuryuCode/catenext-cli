import { createStyler, type Styler, stripAnsi, visibleWidth } from "./color.js";

export interface TableColumn {
  key: string;
  label?: string;
  align?: "left" | "right";
  maxWidth?: number;
  minWidth?: number;
}

export interface RenderTableOptions {
  styler?: Styler;
  /** Number of spaces between columns (default: 2). */
  gap?: number;
  /** Show header row (default: true). */
  header?: boolean;
  /** Show separator line under header (default: true). */
  separator?: boolean;
  /** Ellipsis character(s) used when truncating (default: "…"). */
  ellipsis?: string;
  /** Optional message returned when `rows` is empty. */
  emptyText?: string;
}

function truncateCell(text: string, maxWidth: number | undefined, ellipsis: string): string {
  if (maxWidth === undefined) return text;
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;

  const plain = stripAnsi(text);
  if (maxWidth <= ellipsis.length) {
    return plain.slice(0, maxWidth);
  }
  return `${plain.slice(0, maxWidth - ellipsis.length)}${ellipsis}`;
}

function padCell(text: string, width: number, align: "left" | "right"): string {
  const pad = Math.max(0, width - visibleWidth(text));
  if (pad === 0) return text;
  const spaces = " ".repeat(pad);
  return align === "right" ? `${spaces}${text}` : `${text}${spaces}`;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

/**
 * Render an aligned plain/ANSI table with optional truncation and header separator.
 */
export function renderTable(
  columns: readonly TableColumn[],
  rows: readonly Record<string, unknown>[],
  opts: RenderTableOptions = {},
): string {
  if (columns.length === 0) return "";
  if (rows.length === 0 && opts.emptyText !== undefined) {
    return opts.emptyText;
  }

  const styler = opts.styler ?? createStyler();
  const gap = " ".repeat(Math.max(1, opts.gap ?? 2));
  const showHeader = opts.header !== false;
  const showSeparator = showHeader && opts.separator !== false;
  const ellipsis = opts.ellipsis ?? "…";

  const headers = columns.map((col) => truncateCell(col.label ?? col.key, col.maxWidth, ellipsis));

  const formattedRows = rows.map((row) =>
    columns.map((col) => truncateCell(formatCellValue(row[col.key]), col.maxWidth, ellipsis)),
  );

  const widths = columns.map((col, idx) => {
    let width = Math.max(col.minWidth ?? 0, showHeader ? visibleWidth(headers[idx] ?? "") : 0);
    for (const row of formattedRows) {
      width = Math.max(width, visibleWidth(row[idx] ?? ""));
    }
    if (col.maxWidth !== undefined) {
      width = Math.min(width, Math.max(0, col.maxWidth));
    }
    return width;
  });

  const lines: string[] = [];

  if (showHeader) {
    const headerLine = columns
      .map((col, idx) =>
        styler.bold(padCell(headers[idx] ?? "", widths[idx] ?? 0, col.align ?? "left")),
      )
      .join(gap)
      .trimEnd();
    lines.push(headerLine);

    if (showSeparator) {
      const sepLine = widths
        .map((w) => styler.dim("─".repeat(w)))
        .join(gap)
        .trimEnd();
      lines.push(sepLine);
    }
  }

  for (const row of formattedRows) {
    const line = columns
      .map((col, idx) => padCell(row[idx] ?? "", widths[idx] ?? 0, col.align ?? "left"))
      .join(gap)
      .trimEnd();
    lines.push(line);
  }

  return lines.join("\n");
}
