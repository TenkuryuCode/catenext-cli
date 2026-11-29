import type { McpToolOutput, Persona, PlatformId } from "@catenext/shared";
import { allowsRepo, type LocalProject, type LocalTask } from "../core/state.js";
import { fail, type Parsed, projectPersonaId, type WorkflowContext } from "./types.js";

export function findPersona(project: LocalProject, alias: string): Persona {
  return (
    project.personas.find((p) => p.alias === alias) ??
    fail("persona_not_found", `Persona "${alias}" tidak ditemukan di proyek ini.`)
  );
}

export function sortedPersonas(project: LocalProject): Persona[] {
  return [...project.personas].sort((a, b) => a.alias.localeCompare(b.alias));
}

export function personaFor(
  project: LocalProject,
  role: string | null,
  repo: string | null,
): Persona | undefined {
  if (!role) return undefined;
  const matches = project.personas.filter((p) => p.role === role && (!repo || allowsRepo(p, repo)));
  return matches.length === 1 ? matches[0] : undefined;
}

export function listPersonas(wf: WorkflowContext): McpToolOutput<"list_personas"> {
  return {
    personas: sortedPersonas(wf.project).map((persona) => ({
      ...persona,
      id: projectPersonaId(wf.config.project_id, persona.alias),
      scope: "project",
    })),
  };
}

function mergePlatformMap(
  existing: Partial<Record<PlatformId, string>> | undefined,
  incoming: Partial<Record<PlatformId, string>> | undefined,
  clearOnInherit = true,
): Partial<Record<PlatformId, string>> | undefined {
  if (incoming === undefined) {
    return existing && Object.keys(existing).length > 0 ? { ...existing } : undefined;
  }
  const merged: Partial<Record<PlatformId, string>> = existing ? { ...existing } : {};
  for (const [platform, raw] of Object.entries(incoming) as [
    PlatformId,
    string | null | undefined,
  ][]) {
    if (raw === undefined) continue;
    const trimmed = raw === null ? "" : raw.trim();
    if (trimmed.length === 0 || (clearOnInherit && trimmed === "inherit")) {
      delete merged[platform];
    } else {
      merged[platform] = trimmed;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function upsertPersona(
  wf: WorkflowContext,
  input: Parsed<"upsert_persona">,
): McpToolOutput<"upsert_persona"> {
  if (wf.caller === "agent") {
    const allowed = (wf.project.permissions ?? []).some(
      (row) => row.action === "upsert_persona" && row.principal === "orchestrator",
    );
    if (!allowed) fail("permission_denied", "upsert_persona requires edit permission.");
  }
  const existing = wf.project.personas.find((p) => p.alias === input.alias);
  const platformModels = mergePlatformMap(existing?.platform_models, input.platform_models);
  const platformDisplayNames = mergePlatformMap(
    existing?.platform_display_names,
    input.platform_display_names,
    false,
  );
  const persona: Persona = {
    alias: input.alias,
    role: input.role,
    rules: input.rules ?? existing?.rules ?? [],
    repos: [...new Set(input.repos ?? existing?.repos ?? [])],
    ...(platformModels ? { platform_models: platformModels } : {}),
    ...(platformDisplayNames ? { platform_display_names: platformDisplayNames } : {}),
  };
  if (existing) {
    Object.assign(existing, persona);
    if (!platformModels) delete existing.platform_models;
    if (!platformDisplayNames) delete existing.platform_display_names;
    for (const task of wf.tasks.values()) {
      if (task.persona === persona.alias && task.status !== "DONE") task.role = persona.role;
    }
  } else wf.project.personas.push(persona);
  wf.dirty();
  return { persona, created: !existing };
}

export function removePersona(
  wf: WorkflowContext,
  input: Parsed<"remove_persona">,
  activeLeaseOf: (task: LocalTask) => LocalTask["lease"] | undefined,
): McpToolOutput<"remove_persona"> {
  if (wf.caller === "agent") {
    const allowed = (wf.project.permissions ?? []).some(
      (row) => row.action === "upsert_persona" && row.principal === "orchestrator",
    );
    if (!allowed) fail("permission_denied", "remove_persona requires edit permission.");
  }
  const idx = wf.project.personas.findIndex((p) => p.alias === input.alias);
  if (idx < 0) {
    fail("persona_not_found", `Persona "${input.alias}" tidak ditemukan di proyek ini.`);
  }
  const leased = wf.project.tasks.filter(
    (task) => task.persona === input.alias && activeLeaseOf(task),
  );
  if (leased.length > 0) {
    fail(
      "persona_in_use",
      `Persona "${input.alias}" masih memegang lease aktif pada ${leased.length} task; lepas lease dulu.`,
      { task_ids: leased.map((t) => t.id) },
    );
  }
  const ownedRoots = (wf.project.workspace_roots ?? []).filter(
    (root) => root.ownerPersona === input.alias,
  );
  if (ownedRoots.length > 0) {
    fail(
      "persona_owns_roots",
      `Persona "${input.alias}" masih menjadi owner ${ownedRoots.length} workspace root; pindahkan atau hapus root dulu.`,
      { root_ids: ownedRoots.map((r) => r.id) },
    );
  }
  for (const task of wf.project.tasks) {
    if (task.persona === input.alias) task.persona = null;
  }
  wf.project.personas.splice(idx, 1);
  wf.dirty();
  return { alias: input.alias, removed: true };
}
