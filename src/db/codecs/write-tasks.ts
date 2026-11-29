import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { ProjectDocument } from "@catenext/shared";
import type { LocalTask } from "../../core/state.js";
import {
  type SerializedTask,
  sameStringSet,
  serializedTaskEqual,
  serializeTask,
  tableColumnNames,
} from "./schema.js";

const TASK_BASE_COLS = [
  "epic_id",
  "title",
  "instruction",
  "status",
  "target",
  "role",
  "persona",
  "requires_approval",
  "revision",
  "stale",
  "feedback",
  "lease_json",
  "branch_json",
  "handoff_json",
  "review_json",
  "blocker_json",
  "integrated_commit_json",
  "scope_files_json",
  "verify_command",
  "doc_refs_json",
];

function taskCols(hasArchivedAt: boolean): string[] {
  return hasArchivedAt
    ? [...TASK_BASE_COLS, "archived_at", "position"]
    : [...TASK_BASE_COLS, "position"];
}

function taskValues(ser: SerializedTask, hasArchivedAt: boolean): Array<string | number | null> {
  const base: Array<string | number | null> = [
    ser.epicId,
    ser.title,
    ser.instruction,
    ser.status,
    ser.target,
    ser.role,
    ser.persona,
    ser.requiresApproval,
    ser.revision,
    ser.stale,
    ser.feedback,
    ser.leaseJson,
    ser.branchJson,
    ser.handoffJson,
    ser.reviewJson,
    ser.blockerJson,
    ser.integratedCommitJson,
    ser.scopeFilesJson,
    ser.verifyCommand,
    ser.docRefsJson,
  ];
  if (hasArchivedAt) base.push(ser.archivedAt);
  base.push(ser.position);
  return base;
}

export function prepareInsertTask(db: DatabaseSync, hasArchivedAt: boolean): StatementSync {
  const cols = ["id", "project_id", ...taskCols(hasArchivedAt)];
  const placeholders = cols.map(() => "?").join(", ");
  return db.prepare(`INSERT INTO tasks (${cols.join(", ")}) VALUES (${placeholders})`);
}

export function runInsertTask(
  stmt: StatementSync,
  taskId: string,
  projectId: string,
  ser: SerializedTask,
  hasArchivedAt: boolean,
): void {
  stmt.run(taskId, projectId, ...taskValues(ser, hasArchivedAt));
}

function prepareUpdateTask(db: DatabaseSync, hasArchivedAt: boolean): StatementSync {
  const setSql = taskCols(hasArchivedAt)
    .map((c) => `${c} = ?`)
    .join(", ");
  return db.prepare(`UPDATE tasks SET ${setSql} WHERE project_id = ? AND id = ?`);
}

/** Upsert a single task (and diff its dependencies) without touching other tasks or tables. */
export function saveTask(db: DatabaseSync, projectId: string, task: LocalTask): void {
  const ser = serializeTask(task);
  const hasArchivedAt = tableColumnNames(db, "tasks").has("archived_at");
  const cols = ["id", "project_id", ...taskCols(hasArchivedAt)];
  const placeholders = cols.map(() => "?").join(", ");
  const updateSet = taskCols(hasArchivedAt)
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");

  db.prepare(
    `INSERT INTO tasks (${cols.join(", ")}) VALUES (${placeholders})
     ON CONFLICT(project_id, id) DO UPDATE SET ${updateSet}`,
  ).run(task.id, projectId, ...taskValues(ser, hasArchivedAt));

  const existingDeps = new Set(
    (
      db
        .prepare("SELECT depends_on FROM task_deps WHERE project_id = ? AND task_id = ?")
        .all(projectId, task.id) as { depends_on: string }[]
    ).map((r) => r.depends_on),
  );
  const nextDeps = new Set(task.dependencies);
  const delDep = db.prepare(
    "DELETE FROM task_deps WHERE project_id = ? AND task_id = ? AND depends_on = ?",
  );
  for (const dep of existingDeps) {
    if (!nextDeps.has(dep)) delDep.run(projectId, task.id, dep);
  }
  const insDep = db.prepare(
    "INSERT OR IGNORE INTO task_deps (project_id, task_id, depends_on) VALUES (?, ?, ?)",
  );
  for (const dep of nextDeps) {
    if (!existingDeps.has(dep)) insDep.run(projectId, task.id, dep);
  }
}

/** Upsert a single document row without touching unrelated tables. */
export function saveDocumentRow(db: DatabaseSync, projectId: string, doc: ProjectDocument): void {
  db.prepare(
    `INSERT INTO documents
      (project_id, slug, title, kind, version, updated_by, updated_at, size, content, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, slug) DO UPDATE SET
       title = excluded.title,
       kind = excluded.kind,
       version = excluded.version,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at,
       size = excluded.size,
       content = excluded.content,
       archived_at = excluded.archived_at`,
  ).run(
    projectId,
    doc.slug,
    doc.title,
    doc.kind,
    doc.version,
    doc.updated_by,
    doc.updated_at,
    doc.size,
    doc.content,
    doc.archived_at ?? null,
  );
}

export function diffTasks(
  db: DatabaseSync,
  projectId: string,
  beforeTasksList: readonly LocalTask[],
  afterTasksList: readonly LocalTask[],
): void {
  const hasArchivedAt = tableColumnNames(db, "tasks").has("archived_at");
  const beforeTasks = new Map(beforeTasksList.map((t) => [t.id, t]));
  const afterTasks = new Map(afterTasksList.map((t) => [t.id, t]));
  let delTask: StatementSync | undefined;
  let insTask: StatementSync | undefined;
  let updTask: StatementSync | undefined;
  let delDep: StatementSync | undefined;
  let insDep: StatementSync | undefined;

  for (const id of beforeTasks.keys()) {
    if (!afterTasks.has(id)) {
      delTask ??= db.prepare("DELETE FROM tasks WHERE project_id = ? AND id = ?");
      delTask.run(projectId, id);
    }
  }

  for (const task of afterTasksList) {
    const prev = beforeTasks.get(task.id);
    const nextSer = serializeTask(task);
    if (!prev) {
      insTask ??= prepareInsertTask(db, hasArchivedAt);
      runInsertTask(insTask, task.id, projectId, nextSer, hasArchivedAt);
      for (const dep of new Set(task.dependencies)) {
        insDep ??= db.prepare(
          "INSERT OR IGNORE INTO task_deps (project_id, task_id, depends_on) VALUES (?, ?, ?)",
        );
        insDep.run(projectId, task.id, dep);
      }
    } else {
      const prevSer = serializeTask(prev);
      if (!serializedTaskEqual(prevSer, nextSer)) {
        updTask ??= prepareUpdateTask(db, hasArchivedAt);
        updTask.run(...taskValues(nextSer, hasArchivedAt), projectId, task.id);
      }
      if (!sameStringSet(prev.dependencies, task.dependencies)) {
        const prevDeps = new Set(prev.dependencies);
        const nextDeps = new Set(task.dependencies);
        for (const dep of prevDeps) {
          if (!nextDeps.has(dep)) {
            delDep ??= db.prepare(
              "DELETE FROM task_deps WHERE project_id = ? AND task_id = ? AND depends_on = ?",
            );
            delDep.run(projectId, task.id, dep);
          }
        }
        for (const dep of nextDeps) {
          if (!prevDeps.has(dep)) {
            insDep ??= db.prepare(
              "INSERT OR IGNORE INTO task_deps (project_id, task_id, depends_on) VALUES (?, ?, ?)",
            );
            insDep.run(projectId, task.id, dep);
          }
        }
      }
    }
  }
}
