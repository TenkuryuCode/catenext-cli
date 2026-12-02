import { checkBadge, createStyler, renderTable, type Styler } from "../ui/index.js";

export type Status = "ok" | "warning" | "error" | "skipped" | "fixed";

export type Finding = {
  id: string;
  status: Status;
  message: string;
  path?: string;
  /** Copy-ready command to inspect or repair this finding (kept only with `doctor --fix`). */
  fix?: string;
};

export type DoctorReport = { ok: boolean; checks: Finding[]; nextFix: string };

export function finding(id: string, status: Status, message: string, path?: string): Finding {
  return { id, status, message, ...(path ? { path } : {}) };
}

function doctorBadge(status: Status, styler: Styler): string {
  if (status === "ok" || status === "fixed") return checkBadge(true, styler);
  if (status === "warning") return checkBadge("warn", styler);
  if (status === "skipped") return styler.dim("·");
  return checkBadge(false, styler);
}

export function formatDoctorReport(report: DoctorReport, opts: { styler?: Styler } = {}): string {
  const styler = opts.styler ?? createStyler();
  const rows = report.checks.map(({ id, status, message, path }) => ({
    badge: doctorBadge(status, styler),
    check: `[${status}] ${id}${path ? ` (${path})` : ""}`,
    message,
  }));
  const body = renderTable(
    [
      { key: "badge", label: "OK" },
      { key: "check", label: "CHECK" },
      { key: "message", label: "MESSAGE" },
    ],
    rows,
    { styler, header: false },
  );
  const fixes = report.checks.filter((check) => check.fix);
  const fixBlock = fixes.length
    ? [
        "Copy-paste fixes (doctor changed no config; review before running):",
        ...fixes.map(({ id, fix }) => `  ${fix}   # ${id}`),
      ].join("\n")
    : "";
  return [body, fixBlock, report.nextFix].filter(Boolean).join("\n\n");
}
