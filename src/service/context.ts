import { existsSync, lstatSync, statSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ContextSection, McpToolOutput } from "@catenext/shared";
import type { LocalTask } from "../core/state.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import type { GraphRootDir } from "../db/graph-summary.js";
import { newRootId } from "../db/store.js";
import { applyProjectSeed } from "../init/seed.js";
import { resolveEpicSummaryText } from "../retention/index.js";
import { discoverSkillCatalog, toSkillIndexEntries } from "../skills/index.js";
import { projectRepos } from "./board.js";
import { dependencyHandoffs } from "./claim-response.js";
import { filterVisibleDocuments, recordIndex } from "./documents-markdown.js";
import { leaseMatches } from "./lease.js";
import { findPersona } from "./personas.js";
import {
  directives,
  fail,
  type Parsed,
  type ServiceContext,
  type WorkflowContext,
} from "./types.js";

/** Seed default personas/docs/permissions once (idempotent). */
export async function ensureSeed(
  ctx: ServiceContext,
  options: {
    platforms?: string[];
    locale?: string;
    personaSeed?: "matched" | "all" | "minimal" | "none" | "default";
    stack?: string[];
  } = {},
): Promise<void> {
  if (ctx.caller === "agent") {
    fail("permission_denied", "Inisialisasi proyek hanya lewat CLI manusia.");
  }
  await ctx.store.transaction(ctx.config.project_id, ctx.config.repo_name, (project, dirty) => {
    const beforePersonas = project.personas.length;
    const beforeDocs = project.documents.length;
    const beforePerms = project.permissions.length;
    applyProjectSeed(project, {
      ...options,
      stack: options.stack ?? ctx.config.stack ?? [],
    });
    if (
      project.personas.length !== beforePersonas ||
      project.documents.length !== beforeDocs ||
      project.permissions.length !== beforePerms ||
      options.platforms?.length ||
      options.locale
    ) {
      dirty();
    }
  });
  if (process.platform !== "win32" && existsSync(ctx.stateFile)) {
    await chmod(ctx.stateFile, 0o600);
  }
  const { ensureDefaultSkills } = await import("../skills/seed-skills.js");
  await ensureDefaultSkills(ctx.repoRoot);
}

export function workspaceRootSummaries(wf: WorkflowContext) {
  return (wf.project.workspace_roots ?? []).slice(0, 20).map((root) => ({
    id: root.id,
    path: root.path,
    owner_persona: root.ownerPersona,
    ...(root.label ? { label: root.label } : {}),
  }));
}

export function graphRootDirs(wf: WorkflowContext): GraphRootDir[] {
  return [
    { rootId: null, dir: wf.root },
    ...(wf.project.workspace_roots ?? []).map((r) => ({ rootId: r.id, dir: r.path })),
  ];
}

export function graphFreshness(
  wf: WorkflowContext,
  rootDirs: GraphRootDir[],
): { stale?: boolean; stale_reason?: string } {
  const freshness = checkGraphFreshness(wf.db, wf.config.project_id, rootDirs);
  if (!freshness.stale) return {};
  return {
    stale: true,
    ...(freshness.reason ? { stale_reason: freshness.reason } : {}),
  };
}

export function manageRoots(
  wf: WorkflowContext,
  input: Parsed<"manage_roots">,
): McpToolOutput<"manage_roots"> {
  wf.project.workspace_roots ??= [];
  if (input.action === "list") {
    return {
      roots: wf.project.workspace_roots.map((root) => ({
        id: root.id,
        path: root.path,
        owner_persona: root.ownerPersona,
        ...(root.label ? { label: root.label } : {}),
      })),
    };
  }
  if (wf.caller === "agent") {
    const allowed = (wf.project.permissions ?? []).some(
      (row) => row.action === "manage_roots" && row.principal === "orchestrator",
    );
    if (!allowed) fail("permission_denied", "manage_roots requires edit permission.");
  }
  if (input.action === "add") {
    const path = input.path ? resolve(input.path) : fail("invalid_input", "path required for add");
    let lstat: ReturnType<typeof lstatSync>;
    try {
      lstat = lstatSync(path);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") {
        fail("invalid_input", `Root path does not exist: ${path}`);
      }
      if (code === "EACCES" || code === "EPERM") {
        fail("permission_denied", `Root path cannot be accessed: ${path}`);
      }
      throw error;
    }
    if (lstat.isSymbolicLink()) {
      fail("permission_denied", `Root path must not be a symlink: ${path}`);
    }
    const stat = statSync(path);
    if (!stat.isDirectory()) {
      fail("invalid_input", `Root path must be a directory: ${path}`);
    }
    if (wf.project.workspace_roots.some((root) => root.path === path)) {
      fail("already_exists", "Root path already registered.");
    }
    if (input.persona) findPersona(wf.project, input.persona);
    wf.project.workspace_roots.push({
      id: newRootId(),
      path,
      ownerPersona: input.persona ?? null,
      ...(input.label ? { label: input.label } : {}),
    });
    wf.dirty();
  } else if (input.action === "remove") {
    const before = wf.project.workspace_roots.length;
    wf.project.workspace_roots = wf.project.workspace_roots.filter((root) => {
      if (input.root_id) return root.id !== input.root_id;
      if (input.path) return root.path !== resolve(input.path);
      return true;
    });
    if (wf.project.workspace_roots.length === before)
      fail("not_found", "Workspace root not found.");
    wf.dirty();
  }
  return {
    roots: wf.project.workspace_roots.map((root) => ({
      id: root.id,
      path: root.path,
      owner_persona: root.ownerPersona,
      ...(root.label ? { label: root.label } : {}),
    })),
  };
}

export async function getProjectContext(
  wf: WorkflowContext,
  input: Parsed<"get_project_context">,
  readyTasksFor: (
    input: { agent_alias?: string | undefined; role?: string | undefined },
    limit: number,
  ) => LocalTask[],
): Promise<McpToolOutput<"get_project_context">> {
  const compact = input.compact ?? true;
  const sectionSet = input.sections ? new Set<ContextSection>(input.sections) : null;
  const want = (section: ContextSection) => !sectionSet || sectionSet.has(section);

  const alias = input.agent_alias ?? wf.config.overrides?.default_agent_alias;
  const persona = want("persona") && alias ? findPersona(wf.project, alias) : undefined;
  const active =
    input.lease_id === undefined
      ? undefined
      : wf.project.tasks.find(
          (task) => task.lease?.repo === wf.repo && leaseMatches(task.lease.id, input.lease_id),
        );
  const epic =
    want("epic_summary") && active
      ? wf.project.epics.find((item) => item.id === active.epicId)
      : undefined;

  const recentHandoffs: NonNullable<McpToolOutput<"get_project_context">["recent_handoffs"]> = [];
  if (want("recent_handoffs")) {
    const recent = new Map<string, ReturnType<typeof dependencyHandoffs>[number]>();
    for (const task of active ? [active] : readyTasksFor(input, 5)) {
      for (const handoff of dependencyHandoffs(task, wf.tasks))
        recent.set(handoff.task_id, handoff);
    }
    for (const entry of [...recent.values()].slice(0, active ? undefined : 5)) {
      if (compact) {
        recentHandoffs.push({
          task_id: entry.task_id,
          title: entry.title,
          compact_handoff: {
            files_modified: entry.handoff_summary.files_modified,
            key_decisions: entry.handoff_summary.key_decisions,
            notes_for_next_agent: entry.handoff_summary.notes_for_next_agent,
          },
          ...(entry.integrated_commit ? { integrated_commit: entry.integrated_commit } : {}),
        });
      } else {
        recentHandoffs.push(entry);
      }
    }
  }

  const skills = want("skills")
    ? toSkillIndexEntries(
        (await discoverSkillCatalog(wf.root, { platforms: wf.config.platforms })).entries,
        wf.repo,
      )
    : undefined;
  const directivesList = want("directives")
    ? [...directives, ...(wf.config.overrides?.extra_rules ?? [])]
    : undefined;
  const projectReposList = want("project_repos") ? projectRepos(wf.project, wf.tasks) : undefined;
  const documents = want("documents")
    ? filterVisibleDocuments(wf.project.documents, input.include_archived)
        .map(recordIndex)
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.slug.localeCompare(b.slug))
    : undefined;
  const workspaceRoots = want("workspace_roots") ? workspaceRootSummaries(wf) : undefined;

  return {
    ...(want("project")
      ? {
          project: {
            id: wf.config.project_id,
            name: wf.config.project_name ?? (basename(wf.root) || wf.repo),
            repo_name: wf.repo,
            stack: wf.config.stack,
            layout: wf.config.layout,
          },
        }
      : {}),
    ...(directivesList && (!compact || directivesList.length > 0)
      ? { directives: directivesList }
      : {}),
    ...(persona ? { persona } : {}),
    ...(epic
      ? {
          epic_summary: resolveEpicSummaryText(epic, wf.project.tasks, compact ? 400 : 1000),
        }
      : {}),
    ...(skills && (!compact || skills.length > 0) ? { skills } : {}),
    ...(!compact || recentHandoffs.length > 0
      ? want("recent_handoffs")
        ? { recent_handoffs: recentHandoffs }
        : {}
      : {}),
    ...(projectReposList && (!compact || projectReposList.length > 0)
      ? { project_repos: projectReposList }
      : {}),
    ...(documents && (!compact || documents.length > 0) ? { documents } : {}),
    ...(workspaceRoots && (!compact || workspaceRoots.length > 0)
      ? { workspace_roots: workspaceRoots }
      : {}),
    ...(want("project") && wf.project.session_prefs?.locale
      ? { locale: wf.project.session_prefs.locale }
      : {}),
    ...(want("runtime") && wf.runtime ? { runtime: wf.runtime } : {}),
  };
}
