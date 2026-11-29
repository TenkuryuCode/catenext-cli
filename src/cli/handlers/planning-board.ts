import { GetProjectBoardInput } from "@catenext/shared";
import type { LocalService } from "../../service/index.js";
import { createStyler, renderTable, statusBadge } from "../../ui/index.js";
import { prepare } from "./planning-context.js";

/** Papan proyek lintas repo untuk orchestrator (setara get_project_board). */
export async function boardShow(
  service: LocalService,
  opts: {
    epic?: string;
    task?: string;
    status?: string[];
    includeArchived?: boolean;
    all?: boolean;
    verbose?: boolean;
    json?: boolean;
    pretty?: boolean;
  },
) {
  const body = prepare(
    GetProjectBoardInput,
    {
      ...(opts.epic ? { epic_id: opts.epic } : {}),
      ...(opts.task ? { task_id: opts.task } : {}),
      ...(opts.status?.length ? { status: opts.status } : {}),
      ...(opts.includeArchived ? { include_archived: true } : {}),
      ...(opts.all ? { include_done_epics: true } : {}),
      ...(opts.verbose ? { compact: false, verbose: true } : { compact: true }),
    },
    [
      "epic_id",
      "task_id",
      "status",
      "include_archived",
      "include_done_epics",
      "compact",
      "verbose",
    ],
  );
  const res = await service.callTool("get_project_board", body);
  if (opts.json) {
    return console.log(opts.pretty ? JSON.stringify(res, null, 2) : JSON.stringify(res));
  }
  const styler = createStyler();
  console.log(styler.bold("Repo:"));
  for (const r of res.repos) {
    const personas = r.personas.length ? r.personas.join(", ") : styler.dim("(belum ada persona)");
    console.log(`  ${styler.cyan(r.repo)}: ${personas}`);
  }
  for (const e of res.epics) {
    const counts =
      Object.entries(e.counts)
        .map(([k, v]) => `${k}:${v}`)
        .join(" ") || "empty";
    console.log(`\n${styler.bold(`# ${e.title}`)}  ${styler.dim(`[${counts}]`)}`);
    const epicTasks = res.tasks.filter((x) => x.epic_id === e.id);
    if (epicTasks.length === 0) {
      console.log(styler.dim("  (belum ada task)"));
      continue;
    }
    const rows = epicTasks.map((t) => {
      const who = t.persona ? `@${t.persona}` : t.role ? `role ${t.role}` : "-";
      const flags = [t.is_ready ? "siap" : null, t.is_stale ? "stale" : null]
        .filter(Boolean)
        .join(",");
      return {
        status: statusBadge(t.status, styler),
        id: t.id,
        title: t.title,
        owner: `${t.target_repo ?? "repo bebas"} · ${who}`,
        flags,
      };
    });
    console.log(
      renderTable(
        [
          { key: "status", label: "STATUS" },
          { key: "id", label: "ID" },
          { key: "title", label: "TITLE", maxWidth: 48 },
          { key: "owner", label: "OWNER" },
          { key: "flags", label: "FLAGS" },
        ],
        rows,
        { styler },
      ),
    );
  }
  if (res.done_epic_count && res.done_epic_count > 0) {
    console.log(
      `\n${styler.dim(`+ ${res.done_epic_count} completed epics (use --all or catenext epic list)`)}`,
    );
  }
  if (res.truncated) {
    console.log(`\n${styler.dim("(daftar dipotong; pakai --epic untuk mempersempit)")}`);
  }
}
