import { basename, isAbsolute, relative, resolve } from "node:path";
import type { ProjectLayout } from "@catenext/shared";
import { ConfigError } from "../core/config.js";
import { assertFolderMapPersonas, type KnownPersona, type ProjectTarget } from "../init/answers.js";

export const MONOREPO_WORKSPACE_TOOLS = ["pnpm", "turbo", "nx"] as const;
export type MonorepoWorkspaceTool = (typeof MONOREPO_WORKSPACE_TOOLS)[number];

export type FolderMapEntry = {
  glob: string;
  persona: string;
};

export type PolyrepoTargetRepo = {
  target: ProjectTarget;
  label: string;
  path: string;
  ownerPersona: string;
  apiContract: string;
};

export type MonorepoLayoutPlan = {
  layout: "monorepo";
  workspaceTool: MonorepoWorkspaceTool;
  sharedPackage: {
    path: string;
    ownerPersona: string;
    purpose: string;
  };
  ciStrategy: "per-path";
  folder_map: FolderMapEntry[];
  roots: [];
};

export type PolyrepoLayoutPlan = {
  layout: "polyrepo";
  apiContractStrategy: "separate-openapi-resource";
  folder_map: [];
  roots: PolyrepoTargetRepo[];
};

export type RepoLayoutPlan = MonorepoLayoutPlan | PolyrepoLayoutPlan;

export type BuildRepoLayoutPlanInput = {
  layout: ProjectLayout;
  targets: readonly ProjectTarget[];
  knownPersonas: readonly KnownPersona[];
  workspaceTool?: MonorepoWorkspaceTool;
  folderMap?: readonly FolderMapEntry[];
  sharedOwner?: string;
  includeSharedPackage?: boolean;
  repoPaths?: Partial<Record<ProjectTarget, string>>;
  repoOwners?: Partial<Record<ProjectTarget, string>>;
  repoLabels?: Partial<Record<ProjectTarget, string>>;
};

const DEFAULT_PERSONA_MAP: Record<
  ProjectTarget,
  {
    glob: string;
    preferredAliases: readonly string[];
    roles: readonly string[];
    fallbackAlias: string;
  }
> = {
  web: {
    glob: "apps/web/**",
    preferredAliases: ["frontend-dev", "fe"],
    roles: ["frontend"],
    fallbackAlias: "fe",
  },
  api: {
    glob: "apps/api/**",
    preferredAliases: ["backend-dev", "be"],
    roles: ["backend"],
    fallbackAlias: "be",
  },
  extension: {
    glob: "apps/extension/**",
    preferredAliases: ["frontend-dev", "fe"],
    roles: ["frontend"],
    fallbackAlias: "fe",
  },
  apk: {
    glob: "apps/mobile/**",
    preferredAliases: ["mobile-dev", "android"],
    roles: ["android", "mobile"],
    fallbackAlias: "android",
  },
};

function resolveDefaultOwner(
  target: ProjectTarget,
  knownPersonas: readonly KnownPersona[],
): string {
  const def = DEFAULT_PERSONA_MAP[target];
  for (const alias of def.preferredAliases) {
    if (knownPersonas.some((p) => p.alias === alias)) {
      return alias;
    }
  }
  const byRole = knownPersonas.find((p) => p.role !== undefined && def.roles.includes(p.role));
  return byRole ? byRole.alias : def.fallbackAlias;
}

function uniqueTargets(targets: readonly ProjectTarget[]): ProjectTarget[] {
  const seen = new Set<ProjectTarget>();
  const out: ProjectTarget[] = [];
  for (const target of targets) {
    if (!seen.has(target)) {
      seen.add(target);
      out.push(target);
    }
  }
  return out;
}

/**
 * Bangun rencana struktur repositori (`monorepo` atau `polyrepo`) dari target dan pilihan user,
 * lalu validasi seluruh owner (`folder_map` atau owner per repo) terhadap persona nyata.
 */
export function buildRepoLayoutPlan(input: BuildRepoLayoutPlanInput): RepoLayoutPlan {
  const targets = uniqueTargets(input.targets);
  if (targets.length === 0) {
    throw new ConfigError("Minimal satu target proyek harus dipilih sebelum menyusun layout.");
  }

  if (input.layout === "monorepo") {
    const workspaceTool = input.workspaceTool ?? "pnpm";
    if (!MONOREPO_WORKSPACE_TOOLS.includes(workspaceTool)) {
      throw new ConfigError(
        `Workspace tool monorepo tidak didukung: ${String(workspaceTool)}. Gunakan pnpm, turbo, atau nx.`,
      );
    }

    const sharedOwner =
      input.sharedOwner?.trim() || resolveDefaultOwner("api", input.knownPersonas);
    const includeShared = input.includeSharedPackage ?? targets.length > 1;

    const folderMap: FolderMapEntry[] = input.folderMap
      ? input.folderMap.map((entry) => ({
          glob: entry.glob.trim(),
          persona: entry.persona.trim(),
        }))
      : [
          ...targets.map((target) => ({
            glob: DEFAULT_PERSONA_MAP[target].glob,
            persona:
              input.repoOwners?.[target]?.trim() ||
              resolveDefaultOwner(target, input.knownPersonas),
          })),
          ...(includeShared ? [{ glob: "packages/shared/**", persona: sharedOwner }] : []),
        ];

    assertFolderMapPersonas(folderMap, input.knownPersonas, "folder_map");
    assertFolderMapPersonas(
      [{ glob: "packages/shared/**", persona: sharedOwner }],
      input.knownPersonas,
      "folder_map",
    );

    return {
      layout: "monorepo",
      workspaceTool,
      sharedPackage: {
        path: "packages/shared",
        ownerPersona: sharedOwner,
        purpose: "Kontrak tipe, skema validasi, dan utilitas bersama lintas workspace.",
      },
      ciStrategy: "per-path",
      folder_map: folderMap,
      roots: [],
    };
  }

  const roots: PolyrepoTargetRepo[] = targets.map((target) => {
    const rawPath = input.repoPaths?.[target]?.trim();
    if (!rawPath) {
      throw new ConfigError(
        `Path repo untuk target "${target}" wajib diisi pada mode polyrepo (didaftarkan via manage_roots).`,
      );
    }
    const label = input.repoLabels?.[target]?.trim() || target;
    const ownerPersona =
      input.repoOwners?.[target]?.trim() || resolveDefaultOwner(target, input.knownPersonas);
    const apiContract =
      target === "api"
        ? "OpenAPI/Resource contract publisher (terversi terpisah antar repo)"
        : "OpenAPI/Resource contract consumer (terpisah per repo)";

    return {
      target,
      label,
      path: rawPath,
      ownerPersona,
      apiContract,
    };
  });

  assertFolderMapPersonas(
    roots.map((root) => ({ glob: root.label, persona: root.ownerPersona })),
    input.knownPersonas,
    "repo_owners",
  );

  return {
    layout: "polyrepo",
    apiContractStrategy: "separate-openapi-resource",
    folder_map: [],
    roots,
  };
}

/**
 * WORKDIR for a brief: only when the task has a target repo and the workspace has more than one
 * root (the orchestrator root plus at least one registered root). The repo is matched to a
 * registered root by label, then by directory name. Relative to `orchestratorRoot` when the root
 * lives inside or beside it via `..`, absolute only when no relative path is possible.
 */
export function resolveTaskWorkdir(
  orchestratorRoot: string,
  targetRepo: string | null,
  roots: ReadonlyArray<{ path: string; label?: string | null }>,
): string | null {
  if (!targetRepo || roots.length === 0) return null;
  const match =
    roots.find((r) => r.label === targetRepo) ?? roots.find((r) => basename(r.path) === targetRepo);
  if (!match) return null;
  const abs = resolve(orchestratorRoot, match.path);
  const rel = relative(resolve(orchestratorRoot), abs);
  if (rel === "") return ".";
  if (isAbsolute(rel)) return abs;
  return rel.split("\\").join("/");
}
