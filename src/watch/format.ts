import { briefText } from "@catenext/shared";
import { formatStatusCounts } from "../ui/badges.js";
import {
  createStyler,
  formatRelativeTime,
  renderTable,
  type Styler,
  statusBadge,
} from "../ui/index.js";
import type { WatchSnapshot, WatchStatusCounts } from "./snapshot.js";

function formatCounts(counts: WatchStatusCounts, styler: Styler): string {
  return formatStatusCounts(counts, {
    styler,
    pair: (status, count) => `${count} ${status}`,
    separator: ", ",
  });
}

export function formatWatchSnapshot(
  snapshot: WatchSnapshot,
  opts: { styler?: Styler } = {},
): string {
  const styler = opts.styler ?? createStyler();
  const lines: string[] = [];
  const filter = snapshot.epic_filter ? ` · epic=${snapshot.epic_filter.slice(0, 8)}` : "";
  lines.push(
    `${styler.bold("catenext watch")}  ${styler.dim(formatRelativeTime(snapshot.generated_at))} ${styler.dim(`(${snapshot.generated_at})`)}${filter}`,
  );
  lines.push("");

  lines.push(styler.bold("## Board"));
  if (snapshot.epics.length === 0) {
    lines.push(styler.dim("  (no epics)"));
  } else {
    const epicRows = snapshot.epics.map((epic) => ({
      epic: `# ${briefText(epic.title, 60)}`,
      counts: `{${formatCounts(epic.counts, styler) || "empty"}}`,
    }));
    lines.push(
      renderTable(
        [
          { key: "epic", label: "EPIC" },
          { key: "counts", label: "COUNTS" },
        ],
        epicRows,
        { styler, header: false },
      ),
    );
  }
  const totals = formatCounts(snapshot.status_totals, styler);
  if (totals) lines.push(styler.dim(`  totals: ${totals}`));

  lines.push("");
  lines.push(styler.bold("## Active leases / worktrees"));
  if (snapshot.leases.length === 0) {
    lines.push(styler.dim("  (none)"));
  } else {
    const leaseRows = snapshot.leases.map((lease) => {
      const who = lease.persona ?? "?";
      const branch = lease.branch
        ? lease.base_branch
          ? `${lease.branch} (base=${lease.base_branch})`
          : lease.branch
        : "no-branch";
      return {
        task: lease.task_id.slice(0, 8),
        who: `@${who}`,
        branch,
        worktree: lease.worktree_path ?? "-",
        expires: formatRelativeTime(lease.expires_at),
        title: briefText(lease.title, 40),
      };
    });
    lines.push(
      renderTable(
        [
          { key: "task", label: "TASK" },
          { key: "who", label: "WHO" },
          { key: "branch", label: "BRANCH" },
          { key: "worktree", label: "WORKTREE" },
          { key: "expires", label: "EXPIRES" },
          { key: "title", label: "TITLE" },
        ],
        leaseRows,
        { styler },
      ),
    );
  }

  lines.push("");
  lines.push(styler.bold("## Pending human approvals"));
  if (snapshot.approvals.length === 0) {
    lines.push(styler.dim("  (none)"));
  } else {
    const approvalRows = snapshot.approvals.map((row) => ({
      status: statusBadge(row.status, styler),
      task: row.task_id.slice(0, 8),
      title: row.title,
      summary: briefText(row.summary, 48),
    }));
    lines.push(
      renderTable(
        [
          { key: "status", label: "STATUS" },
          { key: "task", label: "TASK" },
          { key: "title", label: "TITLE" },
          { key: "summary", label: "SUMMARY" },
        ],
        approvalRows,
        { styler },
      ),
    );
  }

  lines.push("");
  lines.push(styler.bold("## Recent task_events"));
  if (snapshot.events.length === 0) {
    lines.push(styler.dim("  (none)"));
  } else {
    const eventRows = snapshot.events.map((ev) => {
      const title = ev.task_title ? `(${ev.task_title})` : "";
      const note = ev.note ? ` — ${ev.note}` : "";
      return {
        when: formatRelativeTime(ev.created_at),
        event: ev.event,
        actor: ev.actor,
        task: ev.task_id.slice(0, 8),
        detail: `${title}${note}`.trim(),
      };
    });
    lines.push(
      renderTable(
        [
          { key: "when", label: "WHEN" },
          { key: "event", label: "EVENT" },
          { key: "actor", label: "ACTOR" },
          { key: "task", label: "TASK" },
          { key: "detail", label: "DETAIL", maxWidth: 60 },
        ],
        eventRows,
        { styler },
      ),
    );
  }

  return `${lines.join("\n")}\n`;
}
