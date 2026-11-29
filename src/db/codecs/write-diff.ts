import type { DatabaseSync } from "node:sqlite";
import type { LocalPermission, LocalProject } from "../../core/state.js";
import { syncEpicSummaryFts } from "./fts.js";
import {
  sameStringSet,
  serializePlatformDisplayNames,
  serializePlatformModels,
  tableColumnNames,
} from "./schema.js";
import { diffTasks } from "./write-tasks.js";

/** Persist only modified rows/tables between `before` and `after` snapshots. */
export function saveProjectDiff(
  db: DatabaseSync,
  projectId: string,
  before: LocalProject,
  after: LocalProject,
  projectExists = false,
): void {
  if (!projectExists) {
    db.prepare(
      "INSERT INTO projects (id, created_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING",
    ).run(projectId, new Date().toISOString());
  }

  // 1. project_repos
  if (!sameStringSet(before.repos, after.repos)) {
    const beforeRepos = new Set(before.repos);
    const afterRepos = new Set(after.repos);
    const delRepo = db.prepare("DELETE FROM project_repos WHERE project_id = ? AND repo = ?");
    const insRepo = db.prepare(
      "INSERT OR IGNORE INTO project_repos (project_id, repo) VALUES (?, ?)",
    );
    for (const repo of beforeRepos) {
      if (!afterRepos.has(repo)) delRepo.run(projectId, repo);
    }
    for (const repo of afterRepos) {
      if (!beforeRepos.has(repo)) insRepo.run(projectId, repo);
    }
  }

  // 2. epics
  const epicCols = tableColumnNames(db, "epics");
  const hasEpicRetentionCols = epicCols.has("summary_json") && epicCols.has("archived_at");
  const beforeEpics = new Map(before.epics.map((e) => [e.id, e]));
  const afterEpics = new Map(after.epics.map((e) => [e.id, e]));
  let delEpic: ReturnType<DatabaseSync["prepare"]> | undefined;
  let insEpic: ReturnType<DatabaseSync["prepare"]> | undefined;
  let updEpic: ReturnType<DatabaseSync["prepare"]> | undefined;
  for (const id of beforeEpics.keys()) {
    if (!afterEpics.has(id)) {
      delEpic ??= db.prepare("DELETE FROM epics WHERE project_id = ? AND id = ?");
      delEpic.run(projectId, id);
      syncEpicSummaryFts(db, projectId, { id, title: "", summary: null });
    }
  }
  for (const epic of after.epics) {
    const prev = beforeEpics.get(epic.id);
    const nextSummaryJson = epic.summary ? JSON.stringify(epic.summary) : null;
    const nextArchivedAt = epic.archived_at ?? null;
    const prevSummaryJson = prev?.summary ? JSON.stringify(prev.summary) : null;
    const prevArchivedAt = prev?.archived_at ?? null;
    if (!prev) {
      if (hasEpicRetentionCols) {
        insEpic ??= db.prepare(
          "INSERT INTO epics (id, project_id, title, description, summary_json, archived_at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        insEpic.run(
          epic.id,
          projectId,
          epic.title,
          epic.description ?? null,
          nextSummaryJson,
          nextArchivedAt,
        );
      } else {
        insEpic ??= db.prepare(
          "INSERT INTO epics (id, project_id, title, description) VALUES (?, ?, ?, ?)",
        );
        insEpic.run(epic.id, projectId, epic.title, epic.description ?? null);
      }
      if (epic.summary) syncEpicSummaryFts(db, projectId, epic);
    } else if (
      prev.title !== epic.title ||
      (prev.description ?? null) !== (epic.description ?? null) ||
      prevSummaryJson !== nextSummaryJson ||
      prevArchivedAt !== nextArchivedAt
    ) {
      if (hasEpicRetentionCols) {
        updEpic ??= db.prepare(
          "UPDATE epics SET title = ?, description = ?, summary_json = ?, archived_at = ? WHERE project_id = ? AND id = ?",
        );
        updEpic.run(
          epic.title,
          epic.description ?? null,
          nextSummaryJson,
          nextArchivedAt,
          projectId,
          epic.id,
        );
      } else {
        updEpic ??= db.prepare(
          "UPDATE epics SET title = ?, description = ? WHERE project_id = ? AND id = ?",
        );
        updEpic.run(epic.title, epic.description ?? null, projectId, epic.id);
      }
      if (prev.title !== epic.title || prevSummaryJson !== nextSummaryJson) {
        syncEpicSummaryFts(db, projectId, epic);
      }
    }
  }

  // 3. personas + persona_repos
  const personaCols = tableColumnNames(db, "personas");
  const hasPlatformModelsCol = personaCols.has("platform_models_json");
  const hasDisplayNamesCol = personaCols.has("platform_display_names_json");
  const beforePersonas = new Map(before.personas.map((p) => [p.alias, p]));
  const afterPersonas = new Map(after.personas.map((p) => [p.alias, p]));
  let delPersona: ReturnType<DatabaseSync["prepare"]> | undefined;
  let insPersona: ReturnType<DatabaseSync["prepare"]> | undefined;
  let updPersona: ReturnType<DatabaseSync["prepare"]> | undefined;
  let delPersonaRepo: ReturnType<DatabaseSync["prepare"]> | undefined;
  let insPersonaRepo: ReturnType<DatabaseSync["prepare"]> | undefined;
  for (const alias of beforePersonas.keys()) {
    if (!afterPersonas.has(alias)) {
      delPersona ??= db.prepare("DELETE FROM personas WHERE project_id = ? AND alias = ?");
      delPersona.run(projectId, alias);
    }
  }
  for (const persona of after.personas) {
    const prev = beforePersonas.get(persona.alias);
    const rulesJson = JSON.stringify(persona.rules);
    const platformModelsJson = serializePlatformModels(persona.platform_models);
    const displayNamesJson = serializePlatformDisplayNames(persona.platform_display_names);
    if (!prev) {
      if (hasDisplayNamesCol) {
        insPersona ??= db.prepare(
          "INSERT INTO personas (project_id, alias, role, rules_json, platform_models_json, platform_display_names_json) VALUES (?, ?, ?, ?, ?, ?)",
        );
        insPersona.run(
          projectId,
          persona.alias,
          persona.role,
          rulesJson,
          platformModelsJson,
          displayNamesJson,
        );
      } else if (hasPlatformModelsCol) {
        insPersona ??= db.prepare(
          "INSERT INTO personas (project_id, alias, role, rules_json, platform_models_json) VALUES (?, ?, ?, ?, ?)",
        );
        insPersona.run(projectId, persona.alias, persona.role, rulesJson, platformModelsJson);
      } else {
        insPersona ??= db.prepare(
          "INSERT INTO personas (project_id, alias, role, rules_json) VALUES (?, ?, ?, ?)",
        );
        insPersona.run(projectId, persona.alias, persona.role, rulesJson);
      }
      for (const repo of new Set(persona.repos)) {
        insPersonaRepo ??= db.prepare(
          "INSERT OR IGNORE INTO persona_repos (project_id, alias, repo) VALUES (?, ?, ?)",
        );
        insPersonaRepo.run(projectId, persona.alias, repo);
      }
    } else {
      const prevPlatformModelsJson = serializePlatformModels(prev.platform_models);
      if (
        prev.role !== persona.role ||
        JSON.stringify(prev.rules) !== rulesJson ||
        prevPlatformModelsJson !== platformModelsJson ||
        (hasDisplayNamesCol &&
          serializePlatformDisplayNames(prev.platform_display_names) !== displayNamesJson)
      ) {
        if (hasDisplayNamesCol) {
          updPersona ??= db.prepare(
            "UPDATE personas SET role = ?, rules_json = ?, platform_models_json = ?, platform_display_names_json = ? WHERE project_id = ? AND alias = ?",
          );
          updPersona.run(
            persona.role,
            rulesJson,
            platformModelsJson,
            displayNamesJson,
            projectId,
            persona.alias,
          );
        } else if (hasPlatformModelsCol) {
          updPersona ??= db.prepare(
            "UPDATE personas SET role = ?, rules_json = ?, platform_models_json = ? WHERE project_id = ? AND alias = ?",
          );
          updPersona.run(persona.role, rulesJson, platformModelsJson, projectId, persona.alias);
        } else {
          updPersona ??= db.prepare(
            "UPDATE personas SET role = ?, rules_json = ? WHERE project_id = ? AND alias = ?",
          );
          updPersona.run(persona.role, rulesJson, projectId, persona.alias);
        }
      }
      if (!sameStringSet(prev.repos, persona.repos)) {
        const prevRepos = new Set(prev.repos);
        const nextRepos = new Set(persona.repos);
        for (const repo of prevRepos) {
          if (!nextRepos.has(repo)) {
            delPersonaRepo ??= db.prepare(
              "DELETE FROM persona_repos WHERE project_id = ? AND alias = ? AND repo = ?",
            );
            delPersonaRepo.run(projectId, persona.alias, repo);
          }
        }
        for (const repo of nextRepos) {
          if (!prevRepos.has(repo)) {
            insPersonaRepo ??= db.prepare(
              "INSERT OR IGNORE INTO persona_repos (project_id, alias, repo) VALUES (?, ?, ?)",
            );
            insPersonaRepo.run(projectId, persona.alias, repo);
          }
        }
      }
    }
  }

  // 4. documents
  const beforeDocs = new Map(before.documents.map((d) => [d.slug, d]));
  const afterDocs = new Map(after.documents.map((d) => [d.slug, d]));
  let delDoc: ReturnType<DatabaseSync["prepare"]> | undefined;
  let insDoc: ReturnType<DatabaseSync["prepare"]> | undefined;
  let updDoc: ReturnType<DatabaseSync["prepare"]> | undefined;
  for (const slug of beforeDocs.keys()) {
    if (!afterDocs.has(slug)) {
      delDoc ??= db.prepare("DELETE FROM documents WHERE project_id = ? AND slug = ?");
      delDoc.run(projectId, slug);
    }
  }
  for (const doc of after.documents) {
    const prev = beforeDocs.get(doc.slug);
    if (!prev) {
      insDoc ??= db.prepare(
        `INSERT INTO documents
          (project_id, slug, title, kind, version, updated_by, updated_at, size, content, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insDoc.run(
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
    } else if (
      prev.title !== doc.title ||
      prev.kind !== doc.kind ||
      prev.version !== doc.version ||
      prev.updated_by !== doc.updated_by ||
      prev.updated_at !== doc.updated_at ||
      prev.size !== doc.size ||
      prev.content !== doc.content ||
      (prev.archived_at ?? null) !== (doc.archived_at ?? null)
    ) {
      updDoc ??= db.prepare(
        `UPDATE documents
         SET title = ?, kind = ?, version = ?, updated_by = ?, updated_at = ?, size = ?, content = ?, archived_at = ?
         WHERE project_id = ? AND slug = ?`,
      );
      updDoc.run(
        doc.title,
        doc.kind,
        doc.version,
        doc.updated_by,
        doc.updated_at,
        doc.size,
        doc.content,
        doc.archived_at ?? null,
        projectId,
        doc.slug,
      );
    }
  }

  // 5. tasks + task_deps
  diffTasks(db, projectId, before.tasks, after.tasks);

  // 6. permissions
  const permKey = (p: LocalPermission) => `${p.action}\0${p.principal}`;
  const beforePerms = new Map((before.permissions ?? []).map((p) => [permKey(p), p]));
  const afterPerms = new Map((after.permissions ?? []).map((p) => [permKey(p), p]));
  let delPerm: ReturnType<DatabaseSync["prepare"]> | undefined;
  let insPerm: ReturnType<DatabaseSync["prepare"]> | undefined;
  for (const [k, perm] of beforePerms) {
    if (!afterPerms.has(k)) {
      delPerm ??= db.prepare(
        "DELETE FROM permissions WHERE project_id = ? AND action = ? AND principal = ?",
      );
      delPerm.run(projectId, perm.action, perm.principal);
    }
  }
  for (const [k, perm] of afterPerms) {
    if (!beforePerms.has(k)) {
      insPerm ??= db.prepare(
        "INSERT OR IGNORE INTO permissions (project_id, action, principal) VALUES (?, ?, ?)",
      );
      insPerm.run(projectId, perm.action, perm.principal);
    }
  }

  // 7. workspace_roots
  const beforeRoots = new Map((before.workspace_roots ?? []).map((r) => [r.id, r]));
  const afterRoots = new Map((after.workspace_roots ?? []).map((r) => [r.id, r]));
  let delRoot: ReturnType<DatabaseSync["prepare"]> | undefined;
  let insRoot: ReturnType<DatabaseSync["prepare"]> | undefined;
  let updRoot: ReturnType<DatabaseSync["prepare"]> | undefined;
  for (const id of beforeRoots.keys()) {
    if (!afterRoots.has(id)) {
      delRoot ??= db.prepare("DELETE FROM workspace_roots WHERE project_id = ? AND id = ?");
      delRoot.run(projectId, id);
    }
  }
  for (const root of after.workspace_roots ?? []) {
    const prev = beforeRoots.get(root.id);
    if (!prev) {
      insRoot ??= db.prepare(
        "INSERT INTO workspace_roots (id, project_id, path, owner_persona, label) VALUES (?, ?, ?, ?, ?)",
      );
      insRoot.run(root.id, projectId, root.path, root.ownerPersona, root.label ?? null);
    } else if (
      prev.path !== root.path ||
      prev.ownerPersona !== root.ownerPersona ||
      (prev.label ?? null) !== (root.label ?? null)
    ) {
      updRoot ??= db.prepare(
        "UPDATE workspace_roots SET path = ?, owner_persona = ?, label = ? WHERE project_id = ? AND id = ?",
      );
      updRoot.run(root.path, root.ownerPersona, root.label ?? null, projectId, root.id);
    }
  }

  // 8. platform_setup
  const beforePlatforms = before.platform_setup ?? [];
  const afterPlatforms = after.platform_setup ?? [];
  if (!sameStringSet(beforePlatforms, afterPlatforms)) {
    const prevSet = new Set(beforePlatforms);
    const nextSet = new Set(afterPlatforms);
    const delPlatform = db.prepare(
      "DELETE FROM platform_setup WHERE project_id = ? AND platform = ?",
    );
    const insPlatform = db.prepare(
      "INSERT OR IGNORE INTO platform_setup (project_id, platform, installed) VALUES (?, ?, 1)",
    );
    for (const platform of prevSet) {
      if (!nextSet.has(platform)) delPlatform.run(projectId, platform);
    }
    for (const platform of nextSet) {
      if (!prevSet.has(platform)) insPlatform.run(projectId, platform);
    }
  }

  // 9. session_prefs
  const prevLocale = before.session_prefs?.locale ?? null;
  const nextLocale = after.session_prefs?.locale ?? null;
  if (!projectExists || prevLocale !== nextLocale) {
    db.prepare(
      "INSERT INTO session_prefs (project_id, locale) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET locale = excluded.locale",
    ).run(projectId, nextLocale);
  }
}
