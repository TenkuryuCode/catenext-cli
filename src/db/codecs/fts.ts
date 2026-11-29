import type { DatabaseSync } from "node:sqlite";
import type { LocalEpic } from "../../core/state.js";

export function hasEpicSummaryFtsTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'epic_summary_fts'")
    .get() as { ok: number } | undefined;
  return Boolean(row);
}

/** Write-through sync of an epic's `summary` into `epic_summary_fts` (no-op if FTS5 is absent). */
export function syncEpicSummaryFts(
  db: DatabaseSync,
  projectId: string,
  epic: Pick<LocalEpic, "id" | "title" | "summary">,
): void {
  if (!hasEpicSummaryFtsTable(db)) return;
  db.prepare("DELETE FROM epic_summary_fts WHERE project_id = ? AND epic_id = ?").run(
    projectId,
    epic.id,
  );
  const summary = epic.summary;
  if (!summary) return;
  db.prepare(
    `INSERT INTO epic_summary_fts
      (project_id, epic_id, title, overview, decisions, outcomes, risks, task_refs)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    projectId,
    epic.id,
    epic.title,
    summary.overview,
    summary.key_decisions.join(" "),
    summary.outcomes.join(" "),
    summary.unresolved_risks.join(" "),
    summary.task_refs
      .flatMap((ref) => [ref.title, ref.commit_sha ?? "", ref.branch ?? ""])
      .filter(Boolean)
      .join(" "),
  );
}
