import type { HUMAN_APPROVAL_COMMANDS } from "../core/approval-policy.js";
import { PERMISSION_ACTIONS } from "../core/state.js";
import { openDatabaseAt } from "../db/open.js";
import type { CheckLine } from "./format.js";

export const APPROVAL_EVENTS = [
  "approve_plan",
  "approve",
] as const satisfies readonly (keyof typeof HUMAN_APPROVAL_COMMANDS)[];

export function verifyApprovalState(state: string, projectId: string): CheckLine[] {
  const label = "Matriks izin dan aktor persetujuan";
  try {
    // No migrations or repairs during verify. Only look at this project in shared state.
    const db = openDatabaseAt(state, { readOnly: true });
    try {
      const placeholders = PERMISSION_ACTIONS.map(() => "?").join(", ");
      const invalidPermission = db
        .prepare(
          `SELECT 1 FROM permissions WHERE project_id = ? AND
          (action NOT IN (${placeholders}) OR trim(principal) = '' OR
           (action = 'approve_plan' AND principal <> 'human')) LIMIT 1`,
        )
        .get(projectId, ...PERMISSION_ACTIONS);
      const hasEvents = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_events'")
        .get();
      const invalidActor =
        hasEvents &&
        db
          .prepare(
            "SELECT 1 FROM task_events WHERE project_id = ? AND event IN (?, ?) AND actor <> 'human' LIMIT 1",
          )
          .get(projectId, ...APPROVAL_EVENTS);
      const lines: CheckLine[] = [];
      if (invalidPermission) {
        lines.push({
          ok: false,
          label,
          hint: "Aturan izin tidak valid. Periksa `catenext permission list`; approve_plan hanya menerima principal human.",
        });
      }
      if (invalidActor) {
        lines.push({
          ok: false,
          label,
          hint: "Audit berisi persetujuan dengan aktor selain human. Periksa event approve_plan dan approve.",
        });
      }
      return lines.length ? lines : [{ ok: true, label }];
    } finally {
      db.close();
    }
  } catch {
    return [
      {
        ok: false,
        label,
        hint: "Tidak dapat membaca matriks izin dan audit SQLite tanpa mengubah state.",
      },
    ];
  }
}
