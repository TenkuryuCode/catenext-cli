import { createStyler, renderTable, type Styler, statusBadge } from "../../ui/index.js";

type EpicRunPreviewShape = {
  plan: {
    epic_id: string;
    repo: string;
    base: string;
    base_sha: string;
    check: string;
    tasks: Array<{ id: string; persona: string; scope: string[]; check: string }>;
  };
  snapshot: string;
  integration_branch: string;
  max_worktrees: number;
  max_revisions_per_task: number;
};

type EpicRunViewShape = {
  status: string;
  snapshot: string;
  integration_branch: string;
  eligible: string[];
  paused_reason?: string | null;
  last_error?: string | null;
  plan: {
    epic_id: string;
    repo: string;
    base: string;
    check: string;
  };
  tasks: Array<{
    id: string;
    status: string | null;
    revision: number | null;
    branch: string;
    head: string | null;
  }>;
};

function isPreviewResult(result: unknown): result is EpicRunPreviewShape {
  return (
    typeof result === "object" &&
    result !== null &&
    "max_worktrees" in result &&
    "plan" in result &&
    "snapshot" in result
  );
}

function isRunViewResult(result: unknown): result is EpicRunViewShape {
  return (
    typeof result === "object" &&
    result !== null &&
    "status" in result &&
    "tasks" in result &&
    "plan" in result
  );
}

/** Format `catenext epic run` output for terminal display. */
export function formatEpicRunOutput(result: unknown, opts: { styler?: Styler } = {}): string {
  const styler = opts.styler ?? createStyler();
  if (isPreviewResult(result)) {
    const lines = [
      styler.bold("Epic run preview"),
      `  epic:     ${result.plan.epic_id}`,
      `  base:     ${result.plan.base} (${styler.dim(result.plan.base_sha.slice(0, 7))})`,
      `  branch:   ${result.integration_branch}`,
      `  check:    ${result.plan.check}`,
      `  limits:   max_worktrees=${result.max_worktrees}, max_revisions=${result.max_revisions_per_task}`,
      `  snapshot: ${styler.cyan(result.snapshot)}`,
    ];
    if (result.plan.tasks.length > 0) {
      lines.push("");
      lines.push(
        renderTable(
          [
            { key: "id", label: "TASK" },
            { key: "persona", label: "PERSONA" },
            { key: "scope", label: "SCOPE", maxWidth: 40 },
            { key: "check", label: "CHECK", maxWidth: 36 },
          ],
          result.plan.tasks.map((t) => ({
            id: t.id.slice(0, 8),
            persona: `@${t.persona}`,
            scope: t.scope.join(", "),
            check: t.check,
          })),
          { styler },
        ),
      );
    }
    return lines.join("\n");
  }

  if (isRunViewResult(result)) {
    const eligible = result.eligible.length
      ? result.eligible.map((id) => id.slice(0, 8)).join(", ")
      : styler.dim("(none)");
    const lines = [
      `${styler.bold("Epic run")}  ${statusBadge(result.status, styler)}`,
      `  epic:     ${result.plan.epic_id}`,
      `  base:     ${result.plan.base}`,
      `  branch:   ${result.integration_branch}`,
      `  eligible: ${eligible}`,
      `  snapshot: ${styler.dim(result.snapshot.slice(0, 12))}`,
    ];
    if (result.paused_reason) {
      lines.push(`  paused:   ${styler.yellow(result.paused_reason)}`);
    }
    if (result.last_error) {
      lines.push(`  error:    ${styler.red(result.last_error)}`);
    }
    if (result.tasks.length > 0) {
      lines.push("");
      lines.push(
        renderTable(
          [
            { key: "status", label: "STATUS" },
            { key: "id", label: "TASK" },
            { key: "rev", label: "REV", align: "right" },
            { key: "branch", label: "BRANCH" },
            { key: "head", label: "HEAD" },
          ],
          result.tasks.map((t) => ({
            status: statusBadge(t.status ?? "UNKNOWN", styler),
            id: t.id.slice(0, 8),
            rev: t.revision ?? "-",
            branch: t.branch,
            head: t.head ? t.head.slice(0, 7) : "-",
          })),
          { styler },
        ),
      );
    }
    return lines.join("\n");
  }

  return JSON.stringify(result, null, 2);
}
