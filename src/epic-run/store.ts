import type { DatabaseSync } from "node:sqlite";
import { LocalServiceError } from "../core/errors.js";
import { type EpicRun, runSchema } from "./schemas.js";

export function fail(code: string, message: string): never {
  throw new LocalServiceError(code, message);
}

export function readRun(db: DatabaseSync, project: string, epic: string): EpicRun | undefined {
  const row = db
    .prepare("SELECT state_json FROM epic_runs WHERE project_id = ? AND epic_id = ?")
    .get(project, epic);
  if (!row) return;
  try {
    return runSchema.parse(JSON.parse(String(row.state_json)));
  } catch {
    fail("corrupt_state", "Invalid epic run journal; restore from backup.");
  }
}

export function saveRun(db: DatabaseSync, project: string, run: EpicRun) {
  db.prepare(`INSERT INTO epic_runs (project_id, epic_id, repo, closed, state_json) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (project_id, epic_id) DO UPDATE SET closed = excluded.closed, state_json = excluded.state_json`).run(
    project,
    run.plan.epic_id,
    run.plan.repo,
    Number(run.status === "CLOSED"),
    JSON.stringify(runSchema.parse(run)),
  );
}
