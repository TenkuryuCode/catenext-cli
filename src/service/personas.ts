import type { McpToolOutput, Persona, PlatformId } from "@catenext/shared";
import { allowsRepo, type LocalProject, type LocalTask } from "../core/state.js";
import { assertFolderMapPersonas } from "../init/answers.js";
import { generateStackPersonas, type StackPersonaOptions } from "../init/seed.js";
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
  activeLeaseOf: (task: LocalTask) => LocalTask["delegation"] | undefined,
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

export type SeedStackPersonasResult = {
  personas: Persona[];
  added: string[];
  updated: string[];
  removed: string[];
};

/**
 * Seed or synchronize stack- and layout-matched personas (`backend-dev`, `frontend-dev`,
 * `mobile-dev`, `qa`) into the project, removing unused personas that hold no leases,
 * workspace roots, or `folder_map` entries.
 */
export function seedStackPersonas(
  wf: WorkflowContext,
  options: StackPersonaOptions & {
    replaceUnused?: boolean;
    activeLeaseOf?: (task: LocalTask) => LocalTask["delegation"] | undefined;
  } = {},
): SeedStackPersonasResult {
  const generated = generateStackPersonas({
    stack: options.stack ?? wf.config.stack ?? [],
    targets: options.targets,
    layout: options.layout ?? wf.config.layout,
    includeQa: options.includeQa,
  });
  const wanted = new Set(generated.map((p) => p.alias));
  const folderOwners = new Set(
    (wf.config.project_context?.folder_map ?? []).map((entry) => entry.persona),
  );
  const ownedRoots = new Set((wf.project.workspace_roots ?? []).map((root) => root.ownerPersona));
  const activeLeaseOf = options.activeLeaseOf ?? ((t) => t.delegation);
  const leasedAliases = new Set(
    wf.project.tasks.filter((t) => t.persona && activeLeaseOf(t)).map((t) => t.persona as string),
  );

  const removed: string[] = [];
  if (options.replaceUnused !== false) {
    const kept: Persona[] = [];
    for (const existing of wf.project.personas) {
      if (
        wanted.has(existing.alias) ||
        folderOwners.has(existing.alias) ||
        ownedRoots.has(existing.alias) ||
        leasedAliases.has(existing.alias)
      ) {
        kept.push(existing);
      } else {
        removed.push(existing.alias);
      }
    }
    wf.project.personas = kept;
  }

  const added: string[] = [];
  const updated: string[] = [];
  for (const next of generated) {
    const existing = wf.project.personas.find((p) => p.alias === next.alias);
    if (existing) {
      const sameRole = existing.role === next.role;
      const sameRules =
        existing.rules.length === next.rules.length &&
        existing.rules.every((r, i) => r === next.rules[i]);
      if (!sameRole || !sameRules) {
        existing.role = next.role;
        existing.rules = [...next.rules];
        for (const task of wf.tasks.values()) {
          if (task.persona === existing.alias && task.status !== "DONE") task.role = existing.role;
        }
        updated.push(next.alias);
      }
    } else {
      wf.project.personas.push({
        ...next,
        rules: [...next.rules],
        repos: [...next.repos],
      });
      added.push(next.alias);
    }
  }

  if (added.length > 0 || updated.length > 0 || removed.length > 0) {
    wf.dirty();
  }

  return {
    personas: sortedPersonas(wf.project),
    added,
    updated,
    removed,
  };
}

/** Validate that every `folder_map` entry in config points to a registered project persona. */
export function assertProjectFolderMapConsistency(
  wf: WorkflowContext,
  source = ".catenext/config.yaml folder_map",
): void {
  const folderMap = wf.config.project_context?.folder_map ?? [];
  if (folderMap.length === 0) return;
  assertFolderMapPersonas(folderMap, wf.project.personas, source);
}
