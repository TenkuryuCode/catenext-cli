import type { DatabaseSync } from "node:sqlite";
import type { ProjectDocument } from "@catenext/shared";
import type {
  LocalEpic,
  LocalPermission,
  LocalProject,
  LocalRoot,
  LocalTask,
} from "../../core/state.js";
import {
  documentsSelectSql,
  emptyExtendedProject,
  epicsSelectSql,
  hydrateTaskRow,
  parseEpicSummary,
  parseJson,
  parsePlatformDisplayNames,
  parsePlatformModels,
  personasSelectSql,
  tasksSelectSql,
} from "./schema.js";

export function loadProjectState(
  db: DatabaseSync,
  projectId: string,
): { exists: boolean; project: LocalProject } {
  const project = emptyExtendedProject();
  const exists = db.prepare("SELECT 1 AS ok FROM projects WHERE id = ?").get(projectId) as
    | { ok: number }
    | undefined;
  if (!exists) return { exists: false, project };

  project.repos = (
    db
      .prepare("SELECT repo FROM project_repos WHERE project_id = ? ORDER BY repo")
      .all(projectId) as {
      repo: string;
    }[]
  ).map((row) => row.repo);

  const epicSelect = epicsSelectSql(db);
  project.epics = (
    db
      .prepare(`SELECT ${epicSelect} FROM epics WHERE project_id = ? ORDER BY title, id`)
      .all(projectId) as {
      id: string;
      title: string;
      description: string | null;
      summary_json?: string | null;
      archived_at?: string | null;
    }[]
  ).map((row): LocalEpic => {
    const summary = parseEpicSummary(row.summary_json);
    const archivedAt =
      typeof row.archived_at === "string" && row.archived_at.length > 0 ? row.archived_at : null;
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      ...(summary ? { summary } : {}),
      ...(archivedAt ? { archived_at: archivedAt } : {}),
    };
  });

  const personaSelect = personasSelectSql(db);
  const personaRows = db
    .prepare(`SELECT ${personaSelect} FROM personas WHERE project_id = ? ORDER BY alias`)
    .all(projectId) as {
    alias: string;
    role: string;
    rules_json: string;
    platform_models_json?: string | null;
    platform_display_names_json?: string | null;
  }[];
  const repoRows = db
    .prepare("SELECT alias, repo FROM persona_repos WHERE project_id = ?")
    .all(projectId) as { alias: string; repo: string }[];
  const reposByAlias = new Map<string, string[]>();
  for (const row of repoRows) {
    const list = reposByAlias.get(row.alias) ?? [];
    list.push(row.repo);
    reposByAlias.set(row.alias, list);
  }
  project.personas = personaRows.map((row) => {
    const platformModels = parsePlatformModels(row.platform_models_json);
    const platformDisplayNames = parsePlatformDisplayNames(row.platform_display_names_json);
    return {
      alias: row.alias,
      role: row.role,
      rules: parseJson<string[]>(row.rules_json, []),
      repos: reposByAlias.get(row.alias) ?? [],
      ...(platformModels ? { platform_models: platformModels } : {}),
      ...(platformDisplayNames ? { platform_display_names: platformDisplayNames } : {}),
    };
  });

  const documentSelect = documentsSelectSql(db);
  project.documents = (
    db
      .prepare(`SELECT ${documentSelect} FROM documents WHERE project_id = ? ORDER BY slug`)
      .all(projectId) as {
      slug: string;
      title: string;
      kind: string;
      version: number;
      updated_by: string;
      updated_at: string;
      size: number;
      content: string;
      archived_at?: string | null;
    }[]
  ).map((row) => ({
    slug: row.slug,
    title: row.title,
    kind: row.kind as LocalProject["documents"][number]["kind"],
    version: row.version,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
    size: row.size,
    content: row.content,
    archived_at: row.archived_at ?? null,
  }));

  const depRows = db
    .prepare("SELECT task_id, depends_on FROM task_deps WHERE project_id = ?")
    .all(projectId) as { task_id: string; depends_on: string }[];
  const depsByTask = new Map<string, string[]>();
  for (const row of depRows) {
    const list = depsByTask.get(row.task_id) ?? [];
    list.push(row.depends_on);
    depsByTask.set(row.task_id, list);
  }

  const taskRows = db
    .prepare(
      `SELECT ${tasksSelectSql(db)} FROM tasks WHERE project_id = ? ORDER BY position, rowid`,
    )
    .all(projectId) as Record<string, unknown>[];

  project.tasks = taskRows.map((row) => hydrateTaskRow(row, depsByTask.get(String(row.id)) ?? []));

  project.permissions = (
    db.prepare("SELECT action, principal FROM permissions WHERE project_id = ?").all(projectId) as {
      action: string;
      principal: string;
    }[]
  ).map((row) => ({ action: row.action as LocalPermission["action"], principal: row.principal }));

  project.workspace_roots = (
    db
      .prepare(
        "SELECT id, path, owner_persona, label FROM workspace_roots WHERE project_id = ? ORDER BY path",
      )
      .all(projectId) as {
      id: string;
      path: string;
      owner_persona: string | null;
      label: string | null;
    }[]
  ).map(
    (row): LocalRoot => ({
      id: row.id,
      path: row.path,
      ownerPersona: row.owner_persona,
      label: row.label ?? undefined,
    }),
  );

  const prefs = db
    .prepare("SELECT locale FROM session_prefs WHERE project_id = ?")
    .get(projectId) as { locale: string | null } | undefined;
  project.session_prefs = { locale: prefs?.locale ?? undefined };

  project.platform_setup = (
    db
      .prepare("SELECT platform FROM platform_setup WHERE project_id = ? AND installed = 1")
      .all(projectId) as { platform: string }[]
  ).map((row) => row.platform);

  return { exists: true, project };
}

export function loadProject(db: DatabaseSync, projectId: string): LocalProject {
  return loadProjectState(db, projectId).project;
}

/** Load a single task (and its dependencies) without hydrating the other 10 tables. */
export function loadTask(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): LocalTask | undefined {
  const row = db
    .prepare(`SELECT ${tasksSelectSql(db)} FROM tasks WHERE project_id = ? AND id = ?`)
    .get(projectId, taskId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const deps = (
    db
      .prepare("SELECT depends_on FROM task_deps WHERE project_id = ? AND task_id = ?")
      .all(projectId, taskId) as { depends_on: string }[]
  ).map((d) => d.depends_on);
  return hydrateTaskRow(row, deps);
}

/** Load a single document by slug without hydrating unrelated tables. */
export function loadDocument(
  db: DatabaseSync,
  projectId: string,
  slug: string,
): ProjectDocument | undefined {
  const row = db
    .prepare(`SELECT ${documentsSelectSql(db)} FROM documents WHERE project_id = ? AND slug = ?`)
    .get(projectId, slug) as
    | {
        slug: string;
        title: string;
        kind: string;
        version: number;
        updated_by: string;
        updated_at: string;
        size: number;
        content: string;
        archived_at?: string | null;
      }
    | undefined;
  if (!row) return undefined;
  return {
    slug: row.slug,
    title: row.title,
    kind: row.kind as ProjectDocument["kind"],
    version: row.version,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
    size: row.size,
    content: row.content,
    archived_at: row.archived_at ?? null,
  };
}
