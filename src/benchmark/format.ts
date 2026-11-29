import { checkBadge, createStyler, renderTable, type Styler } from "../ui/index.js";
import type { BenchmarkReport } from "./types.js";

const COLS = ["TOOL", "CALLS", "P50 (ms)", "P95 (ms)", "AVG TOKENS", "BASELINE", "SAVED"].map(
  (label, i) => ({ key: String(i), label, ...(i ? { align: "right" as const } : {}) }),
);

/** Format a BenchmarkReport as a compact terminal table and summary. */
export function formatBenchmarkReport(
  report: BenchmarkReport,
  opts: { styler?: Styler; color?: boolean; json?: boolean } = {},
): string {
  const styler = opts.styler ?? createStyler({ color: opts.color, json: opts.json });
  const rows = report.tools.map(
    (t) =>
      [
        t.tool,
        t.calls,
        t.p50Ms.toFixed(1),
        t.p95Ms.toFixed(1),
        t.avgTokens,
        t.baselineTokens,
        `${t.savedPct}%`,
      ] as unknown as Record<string, unknown>,
  );

  const badge = checkBadge(
    report.verdict === "strong" ? "pass" : report.verdict === "moderate" ? "warn" : "fail",
    styler,
  );
  return [
    styler.bold(`MCP Benchmark (${report.repoName}, ${report.iterations}x)`),
    renderTable(COLS, rows, { styler }),
    `${badge} ${report.verdict} — ${report.totalSavedPct}% saved (${report.totalMcpTokens}/${report.totalBaselineTokens} tokens)`,
  ].join("\n");
}
