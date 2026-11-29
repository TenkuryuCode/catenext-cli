import type { DatabaseSync } from "node:sqlite";
import type { LocalProject } from "../../core/state.js";
import { hasEpicSummaryFtsTable, syncEpicSummaryFts } from "./fts.js";
import {
  serializePlatformDisplayNames,
  serializePlatformModels,
  serializeTask,
  tableColumnNames,
} from "./schema.js";
import { prepareInsertTask, runInsertTask } from "./write-tasks.js";

export { saveProjectDiff } from "./write-diff.js";
export { saveDocumentRow, saveTask } from "./write-tasks.js";

export function saveProject(db: DatabaseSync, projectId: string, project: LocalProject): void {
  const now = new Date().toISOString();
  db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(
    projectId,
    now,
  );

  db.prepare("DELETE FROM task_deps WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM tasks WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM documents WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM persona_repos WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM personas WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM epics WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM project_repos WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM permissions WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM workspace_roots WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM platform_setup WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM session_prefs WHERE project_id = ?").run(projectId);
  if (hasEpicSummaryFtsTable(db)) {
    db.prepare("DELETE FROM epic_summary_fts WHERE project_id = ?").run(projectId);
  }

  const insertRepo = db.prepare("INSERT INTO project_repos (project_id, repo) VALUES (?, ?)");
  for (const repo of project.repos) insertRepo.run(projectId, repo);

  const epicCols = tableColumnNames(db, "epics");
  if (epicCols.has("summary_json") && epicCols.has("archived_at")) {
    const insertEpic = db.prepare(
      "INSERT INTO epics (id, project_id, title, description, summary_json, archived_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const epic of project.epics) {
      insertEpic.run(
        epic.id,
        projectId,
        epic.title,
        epic.description ?? null,
        epic.summary ? JSON.stringify(epic.summary) : null,
        epic.archived_at ?? null,
      );
      if (epic.summary) syncEpicSummaryFts(db, projectId, epic);
    }
  } else {
    const insertEpic = db.prepare(
      "INSERT INTO epics (id, project_id, title, description) VALUES (?, ?, ?, ?)",
    );
    for (const epic of project.epics) {
      insertEpic.run(epic.id, projectId, epic.title, epic.description ?? null);
    }
  }

  const personaCols = tableColumnNames(db, "personas");
  const hasPlatformModelsCol = personaCols.has("platform_models_json");
  const hasDisplayNamesCol = personaCols.has("platform_display_names_json");
  const insertPersona = db.prepare(
    hasDisplayNamesCol
      ? "INSERT INTO personas (project_id, alias, role, rules_json, platform_models_json, platform_display_names_json) VALUES (?, ?, ?, ?, ?, ?)"
      : hasPlatformModelsCol
        ? "INSERT INTO personas (project_id, alias, role, rules_json, platform_models_json) VALUES (?, ?, ?, ?, ?)"
        : "INSERT INTO personas (project_id, alias, role, rules_json) VALUES (?, ?, ?, ?)",
  );
  const insertPersonaRepo = db.prepare(
    "INSERT INTO persona_repos (project_id, alias, repo) VALUES (?, ?, ?)",
  );
  for (const persona of project.personas) {
    if (hasDisplayNamesCol) {
      insertPersona.run(
        projectId,
        persona.alias,
        persona.role,
        JSON.stringify(persona.rules),
        serializePlatformModels(persona.platform_models),
        serializePlatformDisplayNames(persona.platform_display_names),
      );
    } else if (hasPlatformModelsCol) {
      insertPersona.run(
        projectId,
        persona.alias,
        persona.role,
        JSON.stringify(persona.rules),
        serializePlatformModels(persona.platform_models),
      );
    } else {
      insertPersona.run(projectId, persona.alias, persona.role, JSON.stringify(persona.rules));
    }
    for (const repo of persona.repos) insertPersonaRepo.run(projectId, persona.alias, repo);
  }

  const insertDoc = db.prepare(
    `INSERT INTO documents
      (project_id, slug, title, kind, version, updated_by, updated_at, size, content, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const doc of project.documents) {
    insertDoc.run(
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

  const hasTaskArchivedCol = tableColumnNames(db, "tasks").has("archived_at");
  const insertTask = prepareInsertTask(db, hasTaskArchivedCol);
  const insertDep = db.prepare(
    "INSERT INTO task_deps (project_id, task_id, depends_on) VALUES (?, ?, ?)",
  );
  for (const task of project.tasks) {
    runInsertTask(insertTask, task.id, projectId, serializeTask(task), hasTaskArchivedCol);
    for (const dep of task.dependencies) insertDep.run(projectId, task.id, dep);
  }

  const insertPerm = db.prepare(
    "INSERT INTO permissions (project_id, action, principal) VALUES (?, ?, ?)",
  );
  for (const perm of project.permissions ?? []) {
    insertPerm.run(projectId, perm.action, perm.principal);
  }

  const insertRoot = db.prepare(
    "INSERT INTO workspace_roots (id, project_id, path, owner_persona, label) VALUES (?, ?, ?, ?, ?)",
  );
  for (const root of project.workspace_roots ?? []) {
    insertRoot.run(root.id, projectId, root.path, root.ownerPersona, root.label ?? null);
  }

  const insertPlatform = db.prepare(
    "INSERT INTO platform_setup (project_id, platform, installed) VALUES (?, ?, 1)",
  );
  for (const platform of project.platform_setup ?? []) {
    insertPlatform.run(projectId, platform);
  }

  db.prepare("INSERT INTO session_prefs (project_id, locale) VALUES (?, ?)").run(
    projectId,
    project.session_prefs?.locale ?? null,
  );
}
