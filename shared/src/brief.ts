import { z } from "zod";
import { AgentAliasSchema, IdSchema, IsoDateTimeSchema, RepoNameSchema } from "./common.js";
import { PlatformIdSchema } from "./config.js";
import { SearchHitSchema } from "./search.js";
import { TaskStatusSchema, TaskVerifyCommandSchema } from "./task.js";

/** Cap free-form strings in compact MCP payloads. */
export const BRIEF_LIMITS = {
  title: 120,
  line: 160,
  sessionLines: 24,
  hints: 6,
  instructionPreview: 240,
} as const;

export interface ScopeOverlapCandidate {
  id: string;
  target_repo?: string | null;
  dependencies?: readonly string[];
  scope_files?: readonly string[];
}

export type ScopeMatchKind = "exact" | "prefix" | "glob";

export interface ScopeFileOverlap {
  path: string;
  task_ids: string[];
  /** How the pair matched; only set by planned-scope overlap detection. */
  match?: ScopeMatchKind;
}

function normalizeScopePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function isGlobPattern(p: string): boolean {
  return p.includes("*") || p.includes("?");
}

function scopeGlobToRegExp(globPattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < globPattern.length; i += 1) {
    const ch = globPattern[i] ?? "";
    if (ch === "*") {
      if (globPattern[i + 1] === "*") {
        if (globPattern[i + 2] === "/") {
          regex += "(?:.+/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

// packages/shared has no @types/node; read the platform without importing node.
function hostIsWin32(): boolean {
  const proc = (globalThis as { process?: { platform?: string } }).process;
  return proc?.platform === "win32";
}

export interface ScopeOverlapOptions {
  /** Compare paths case-insensitively. Defaults to `process.platform === "win32"`. */
  caseInsensitive?: boolean;
  /** Also skip pairs linked through transitive dependencies in this task-id -> deps map. */
  dependencyGraph?: ReadonlyMap<string, readonly string[]>;
  /** Emit `match` on each overlap. */
  withMatch?: boolean;
  /** Cap the number of returned overlaps. */
  limit?: number;
}

/** Literal prefix of a glob: text up to the last `/` before the first glob character. */
function globLiteralPrefix(p: string): string {
  const first = p.search(/[*?]/);
  const head = first < 0 ? p : p.slice(0, first);
  const slash = head.lastIndexOf("/");
  return slash < 0 ? "" : head.slice(0, slash);
}

function prefixesOverlap(a: string, b: string): boolean {
  if (a === "" || b === "") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function overlappingScope(
  aRaw: string,
  bRaw: string,
  caseInsensitive: boolean,
): { path: string; match: ScopeMatchKind } | null {
  const a = normalizeScopePath(aRaw);
  const b = normalizeScopePath(bRaw);
  if (!a || !b) return null;
  // Comparison keys only: emitted paths keep their original case.
  const aKey = caseInsensitive ? a.toLowerCase() : a;
  const bKey = caseInsensitive ? b.toLowerCase() : b;
  if (aKey === bKey) return { path: a, match: "exact" };
  const aGlob = isGlobPattern(aKey);
  const bGlob = isGlobPattern(bKey);
  if (!aGlob && !bGlob) {
    if (aKey.startsWith(`${bKey}/`)) return { path: a, match: "prefix" };
    if (bKey.startsWith(`${aKey}/`)) return { path: b, match: "prefix" };
    return null;
  }
  if (aGlob && !bGlob) {
    return scopeGlobToRegExp(aKey).test(bKey) ? { path: b, match: "glob" } : null;
  }
  if (bGlob && !aGlob) {
    return scopeGlobToRegExp(bKey).test(aKey) ? { path: a, match: "glob" } : null;
  }
  const aPrefix = globLiteralPrefix(aKey);
  const bPrefix = globLiteralPrefix(bKey);
  if (!prefixesOverlap(aPrefix, bPrefix)) return null;
  // Report the more specific pattern: longer literal prefix, then longer pattern.
  const aSpecific =
    aPrefix.length !== bPrefix.length ? aPrefix.length > bPrefix.length : a.length >= b.length;
  return { path: aSpecific ? a : b, match: "glob" };
}

function reachableDeps(
  id: string,
  graph: ReadonlyMap<string, readonly string[]>,
  cache: Map<string, Set<string>>,
): Set<string> {
  const cached = cache.get(id);
  if (cached) return cached;
  const seen = new Set<string>();
  const stack = [...(graph.get(id) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(graph.get(next) ?? []));
  }
  cache.set(id, seen);
  return seen;
}

/** Find overlapping `scope_files` across independent parallel tasks in the same repo. */
export function findScopeFileOverlaps(
  tasks: readonly ScopeOverlapCandidate[],
  options: ScopeOverlapOptions = {},
): ScopeFileOverlap[] {
  const caseInsensitive = options.caseInsensitive ?? hostIsWin32();
  const scoped = tasks.filter((t) => t.scope_files && t.scope_files.length > 0);
  if (scoped.length < 2) return [];

  const graph = options.dependencyGraph;
  const depCache = new Map<string, Set<string>>();
  const overlaps = new Map<string, { ids: Set<string>; match: ScopeMatchKind }>();
  for (const [i, a] of scoped.entries()) {
    for (const b of scoped.slice(i + 1)) {
      if (a.id === b.id) continue;
      if (a.target_repo && b.target_repo && a.target_repo !== b.target_repo) continue;
      if (a.dependencies?.includes(b.id) || b.dependencies?.includes(a.id)) continue;
      if (
        graph &&
        (reachableDeps(a.id, graph, depCache).has(b.id) ||
          reachableDeps(b.id, graph, depCache).has(a.id))
      ) {
        continue;
      }

      for (const entryA of a.scope_files ?? []) {
        for (const entryB of b.scope_files ?? []) {
          const hit = overlappingScope(entryA, entryB, caseInsensitive);
          if (!hit) continue;
          let entry = overlaps.get(hit.path);
          if (!entry) {
            entry = { ids: new Set(), match: hit.match };
            overlaps.set(hit.path, entry);
          }
          entry.ids.add(a.id);
          entry.ids.add(b.id);
        }
      }
    }
  }

  const result = [...overlaps.entries()]
    .filter(([, { ids }]) => ids.size >= 2)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, { ids, match }]) => ({
      path,
      task_ids: [...ids],
      ...(options.withMatch ? { match } : {}),
    }));
  return options.limit !== undefined ? result.slice(0, options.limit) : result;
}

export const PLANNED_OVERLAP_STATUSES = ["TODO", "REVISION_REQUESTED", "IN_PROGRESS"] as const;
export const PLANNED_OVERLAP_MAX_CANDIDATES = 50;
export const PLANNED_OVERLAP_MAX_RESULTS = 20;

export interface PlannedScopeTask extends ScopeOverlapCandidate {
  status: string;
  archived_at?: string | null;
}

/**
 * Planned-scope overlap over TODO / REVISION_REQUESTED / IN_PROGRESS tasks of `repo`
 * (DRAFT and archived excluded; IN_PROGRESS first, then input order; cap 50 candidates).
 * `allTasks` feeds the transitive dependency graph; defaults to `tasks`.
 */
export function findPlannedScopeOverlaps(
  tasks: readonly PlannedScopeTask[],
  options: {
    repo?: string;
    caseInsensitive?: boolean;
    allTasks?: readonly ScopeOverlapCandidate[];
  } = {},
): ScopeFileOverlap[] {
  const eligible = tasks.filter(
    (t) =>
      (PLANNED_OVERLAP_STATUSES as readonly string[]).includes(t.status) &&
      !t.archived_at &&
      (t.scope_files?.length ?? 0) > 0 &&
      (!options.repo || !t.target_repo || t.target_repo === options.repo),
  );
  const ordered = [
    ...eligible.filter((t) => t.status === "IN_PROGRESS"),
    ...eligible.filter((t) => t.status !== "IN_PROGRESS"),
  ].slice(0, PLANNED_OVERLAP_MAX_CANDIDATES);
  const graph = new Map<string, readonly string[]>();
  for (const t of options.allTasks ?? tasks) graph.set(t.id, t.dependencies ?? []);
  return findScopeFileOverlaps(ordered, {
    ...(options.caseInsensitive !== undefined ? { caseInsensitive: options.caseInsensitive } : {}),
    dependencyGraph: graph,
    withMatch: true,
    limit: PLANNED_OVERLAP_MAX_RESULTS,
  });
}

export function briefText(text: string, max: number = BRIEF_LIMITS.line): string {
  const one = text.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  return `${one.slice(0, Math.max(0, max - 1))}…`;
}

export const SetupOptionCardSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  recommended: z.boolean(),
  why: z.string().min(1).max(160),
});

export const InterviewSetupInput = z.object({
  step: z.enum(["platform", "personas", "locale"]).default("platform"),
});
export const InterviewSetupOutput = z.object({
  step: z.string(),
  locale_hint: z.string(),
  options: z.array(SetupOptionCardSchema).max(20),
  recommended_ids: z.array(z.string()).max(20),
  ask: z.string().max(240),
});

export const SessionBriefInput = z.object({
  verbose: z.boolean().optional(),
});
export const LEASE_STATES = ["active", "expired", "worktree_missing"] as const;
export const LeaseStateSchema = z.enum(LEASE_STATES);
export type LeaseState = z.infer<typeof LeaseStateSchema>;

export const SessionBriefLineSchema = z.object({
  kind: z.enum(["ready", "blocked", "decision", "ask", "info", "worktree"]),
  text: z.string().max(BRIEF_LIMITS.line),
  task_id: IdSchema.optional(),
  /** Hanya baris worktree: kedaluwarsa lease (ISO). Dipakai untuk `manage_task release_stale`. */
  lease_expires_at: IsoDateTimeSchema.optional(),
  lease_state: LeaseStateSchema.optional(),
});

/** Compact human-gate card for orchestrator to present in chat. */
export const ApprovalOptionSchema = z.object({
  id: z.enum(["approve", "revise", "next"]),
  label: z.string().max(80),
  /** Approve option: exact human command incl. `--if-snapshot <approval_snapshot>`. */
  command_hint: z.string().max(160).optional(),
});
export const PendingApprovalSchema = z.object({
  task_id: IdSchema,
  title: z.string().max(BRIEF_LIMITS.title),
  status: TaskStatusSchema,
  summary: z.string().max(BRIEF_LIMITS.line),
  options: z.array(ApprovalOptionSchema).max(5).optional(),
  /** Freshness guard for the human's `--if-snapshot` approve command; not an authorization credential. */
  approval_snapshot: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  branch: z.string().max(255).optional(),
  commit: z
    .string()
    .regex(/^[a-f0-9]{7,64}$/)
    .optional(),
  verify_command: TaskVerifyCommandSchema.optional(),
  /** Epic the task belongs to; cards are ordered by epic (see `approvals_by_epic` for labels/counts). */
  epic_id: IdSchema.optional(),
  /** NEEDS_REVIEW only: number of files in the handoff (list via get_project_board/review). */
  files_modified_count: z.number().int().min(0).optional(),
  /** NEEDS_REVIEW only: short scrubbed excerpt of the handoff notes. */
  notes_excerpt: z.string().max(80).optional(),
});

/** Per-epic pending approval counts over ALL pending tasks (not just the capped cards). */
export const ApprovalEpicGroupSchema = z.object({
  epic_id: IdSchema,
  epic_title: z.string().max(60),
  draft: z.number().int().min(0),
  needs_review: z.number().int().min(0),
});

export const WorkspaceRootSchema = z.object({
  id: IdSchema,
  path: z.string(),
  owner_persona: AgentAliasSchema.nullable(),
  label: z.string().optional(),
});

export const RuntimeContextSchema = z.object({
  platform: PlatformIdSchema.optional(),
  client_name: z.string().min(1).max(120).optional(),
  client_version: z.string().min(1).max(80).optional(),
  subagent_dir: z.string().min(1).max(200).optional(),
});
export type RuntimeContext = z.infer<typeof RuntimeContextSchema>;

export const SessionBriefOutput = z.object({
  lines: z.array(SessionBriefLineSchema).max(BRIEF_LIMITS.sessionLines),
  ready_count: z.number().int().min(0),
  blocked_count: z.number().int().min(0),
  draft_count: z.number().int().min(0),
  /**
   * Human decisions the orchestrator must present (chat or numbered options). Compact (default)
   * returns only the next complete card; `verbose: true` returns up to 10 cards.
   */
  pending_approvals: z.array(PendingApprovalSchema).max(10).default([]),
  /** Total pending approvals (DRAFT + NEEDS_REVIEW); `pending_approvals` is capped for display. */
  pending_approvals_total: z.number().int().min(0).default(0),
  /** Pending approvals grouped by epic (same order as `pending_approvals`); counts cover all pending. */
  approvals_by_epic: z.array(ApprovalEpicGroupSchema).max(10).optional(),
  /** Info-only pointer for the human; the orchestrator never runs approve. */
  approval_hint: z.string().max(120).optional(),
  /** Registered external/extra workspace roots for this project. */
  workspace_roots: z.array(WorkspaceRootSchema).max(20).default([]),
  /** Cold-start file: master prompt, then AGENTS.md for full rules. */
  read_first: z.literal("CATENEXT.md").default("CATENEXT.md"),
  /** Session locale preference from session_prefs (when configured). */
  locale: z.string().optional(),
  /** Active repository root path served by this MCP session (for workspace mismatch detection). */
  repo_root: z.string().min(1).optional(),
  /** Active repository name served by this MCP session (for workspace mismatch detection). */
  repo_name: z.string().min(1).optional(),
  /** Optional host IDE/CLI runtime context detected from --platform or MCP clientInfo. */
  runtime: RuntimeContextSchema.optional(),
  /** Optional concise next-step hints for the orchestrator. */
  hints: z.array(z.string().max(BRIEF_LIMITS.line)).max(BRIEF_LIMITS.hints).optional(),
  /** Count of unarchived 100%-DONE epics eligible for soft-archiving. */
  done_epics_unarchived_count: z.number().int().min(0).optional(),
  /** IN_PROGRESS tasks whose lease is expired or whose worktree path is gone (max 10). */
  stale_lease_task_ids: z.array(IdSchema).max(10).optional(),
});

export const ManageRootsInput = z.object({
  action: z.enum(["list", "add", "remove"]),
  path: z.string().min(1).max(500).optional(),
  persona: AgentAliasSchema.optional(),
  label: z.string().min(1).max(80).optional(),
  root_id: IdSchema.optional(),
});
export const ManageRootsOutput = z.object({
  roots: z.array(WorkspaceRootSchema),
});

export const GRAPH_DIRECTIONS = ["both", "in", "out"] as const;
export const GraphDirectionSchema = z.enum(GRAPH_DIRECTIONS);
export type GraphDirection = z.infer<typeof GraphDirectionSchema>;

export const GraphNeighborsInput = z
  .object({
    path: z.string().min(1).max(500).optional(),
    paths: z.array(z.string().min(1).max(500)).min(1).max(5).optional(),
    direction: GraphDirectionSchema.default("both"),
    depth: z.number().int().min(1).max(2).default(1),
    limit: z.number().int().min(1).max(40).default(20),
    include_symbols: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.path && (!v.paths || v.paths.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Provide path or paths (1..5 file paths).",
      });
    }
    if (v.path && v.paths && v.paths.length > 0 && !v.paths.includes(v.path)) {
      ctx.addIssue({
        code: "custom",
        path: ["paths"],
        message: "Do not pass conflicting path and paths; use one or include path in paths.",
      });
    }
  });
export const GraphNeighborsInputSchema = GraphNeighborsInput;
export const GraphEdgeSchema = z.object({
  kind: z.string(),
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
});
export const GraphNeighborFileSchema = z.object({
  path: z.string(),
  edges: z.array(GraphEdgeSchema),
  symbols: z.array(z.string()).optional(),
  in_count: z.number().int().min(0).optional(),
  out_count: z.number().int().min(0).optional(),
});
export const MAX_CLAIM_SYMBOL_LOCATIONS = 3;
export const ClaimGraphFileSchema = GraphNeighborFileSchema.extend({
  /** Indexed 1-based start lines, returned only in the claim graph slice. */
  symbol_locations: z
    .array(z.object({ name: z.string(), line: z.number().int().min(1) }))
    .min(1)
    .max(MAX_CLAIM_SYMBOL_LOCATIONS)
    .optional(),
  impact_count: z.number().int().min(0).optional(),
});
export type ClaimGraphFile = z.infer<typeof ClaimGraphFileSchema>;

/** A requested path that is not a file node in the graph (folder or unindexed path). */
export const GraphMissingTargetSchema = z.object({
  path: z.string(),
  reason: z.enum(["directory", "not_indexed"]),
  message: z.string(),
  suggestions: z.array(z.string()).max(5).optional(),
});
export type GraphMissingTarget = z.infer<typeof GraphMissingTargetSchema>;

export const GraphNeighborsOutput = z.object({
  path: z.string().optional(),
  edges: z.array(GraphEdgeSchema).max(40),
  files: z.array(GraphNeighborFileSchema).optional(),
  missing: z.array(GraphMissingTargetSchema).max(5).optional(),
  stale: z.boolean().optional(),
  stale_reason: z.string().optional(),
});
export const GraphNeighborsOutputSchema = GraphNeighborsOutput;

export const SYMBOL_MATCH_MODES = ["exact", "prefix", "contains"] as const;
export const SymbolMatchModeSchema = z.enum(SYMBOL_MATCH_MODES);
export type SymbolMatchMode = z.infer<typeof SymbolMatchModeSchema>;

export const SymbolSearchInput = z.object({
  query: z.string().min(1).max(120),
  limit: z.number().int().min(1).max(40).default(20),
  kind: z.string().trim().min(1).max(40).optional(),
  path_prefix: z.string().trim().min(1).max(300).optional(),
  match: SymbolMatchModeSchema.default("contains"),
});
export const SymbolSearchInputSchema = SymbolSearchInput;
export const SymbolHitSchema = z.object({
  name: z.string(),
  kind: z.string(),
  path: z.string(),
  line: z.number().int().optional(),
});
export const SymbolSearchOutput = z.object({
  hits: z.array(SymbolHitSchema).max(40),
  stale: z.boolean().optional(),
  stale_reason: z.string().optional(),
});
export const SymbolSearchOutputSchema = SymbolSearchOutput;

export const GraphImpactInput = z
  .object({
    path: z.string().min(1).max(500).optional(),
    paths: z.array(z.string().min(1).max(500)).min(1).max(5).optional(),
    depth: z.number().int().min(1).max(3).default(2),
    limit: z.number().int().min(1).max(40).default(20),
    include_tests: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (!v.path && (!v.paths || v.paths.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Provide path or paths (1..5 file paths).",
      });
    }
  });
export const GraphImpactInputSchema = GraphImpactInput;
export type GraphImpactInputType = z.infer<typeof GraphImpactInput>;

export const GraphImpactHitSchema = z.object({
  path: z.string(),
  distance: z.number().int().min(1),
  kind: z.enum(["direct", "transitive"]),
  via: z.string().optional(),
  symbols_count: z.number().int().min(0).optional(),
});

export const GraphImpactOutput = z.object({
  target: z.string(),
  indexed: z.boolean(),
  stale: z.boolean().optional(),
  stale_reason: z.string().optional(),
  total_affected: z.number().int().min(0),
  truncated: z.boolean(),
  impacted: z.array(GraphImpactHitSchema).max(40),
});
export const GraphImpactOutputSchema = GraphImpactOutput;
export type GraphImpactOutputType = z.infer<typeof GraphImpactOutput>;

export const CODE_MAP_INCLUDES = [
  "symbols",
  "edges",
  "impact",
  "tests",
  "docs",
  "code_hits",
] as const;
export const CodeMapIncludeSchema = z.enum(CODE_MAP_INCLUDES);
export type CodeMapInclude = z.infer<typeof CodeMapIncludeSchema>;

export const CODE_MAP_DEFAULT_MAX_BYTES = 4096;
export const CODE_MAP_MAX_BYTES = 6144;

export const CodeMapInput = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  paths: z.array(z.string().min(1).max(500)).min(1).max(5).optional(),
  symbols: z.array(z.string().trim().min(1).max(120)).min(1).max(5).optional(),
  include: z.array(CodeMapIncludeSchema).min(1).max(6).optional(),
  direction: GraphDirectionSchema.default("both"),
  depth: z.number().int().min(1).max(2).default(1),
  max_bytes: z.number().int().min(1).max(CODE_MAP_MAX_BYTES).default(CODE_MAP_DEFAULT_MAX_BYTES),
});
export const CodeMapInputSchema = CodeMapInput;
export type CodeMapInputType = z.infer<typeof CodeMapInput>;

export const CodeMapSymbolSchema = z.object({
  name: z.string(),
  kind: z.string(),
  line: z.number().int().min(1),
});
export type CodeMapSymbol = z.infer<typeof CodeMapSymbolSchema>;

export const CodeMapFileSchema = z.object({
  path: z.string(),
  symbols: z.array(CodeMapSymbolSchema),
  imports: z.array(z.string()),
  imported_by: z.array(z.string()),
  impact_count: z.number().int().min(0).optional(),
});
export type CodeMapFile = z.infer<typeof CodeMapFileSchema>;

export const CodeMapOutput = z.object({
  indexed: z.boolean(),
  stale: z.boolean().optional(),
  stale_reason: z.string().optional(),
  stale_files: z.array(z.string()).optional(),
  files: z.array(CodeMapFileSchema),
  tests: z.array(z.string()),
  hits: z.array(SearchHitSchema).optional(),
  truncated: z.boolean(),
});
export const CodeMapOutputSchema = CodeMapOutput;
export type CodeMapOutputType = z.infer<typeof CodeMapOutput>;

export const FindFilesInput = z.object({
  prefix: z.string().trim().min(1).max(300).optional(),
  pattern: z.string().trim().min(1).max(200).optional(),
  ext: z.string().trim().min(1).max(20).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const FindFilesInputSchema = FindFilesInput;
export type FindFilesInputType = z.infer<typeof FindFilesInput>;

export const FindFileEntrySchema = z.object({
  path: z.string(),
  symbol_count: z.number().int().min(0),
  is_test: z.boolean(),
});
export type FindFileEntry = z.infer<typeof FindFileEntrySchema>;

export const FindFilesOutput = z.object({
  indexed: z.boolean(),
  files: z.array(FindFileEntrySchema),
  truncated: z.boolean(),
});
export const FindFilesOutputSchema = FindFilesOutput;
export type FindFilesOutputType = z.infer<typeof FindFilesOutput>;

export const SYMBOL_REFERENCES_DEFAULT_LIMIT = 20;
export const SYMBOL_REFERENCES_MAX_LIMIT = 50;
/** Serialized UTF-8 response budget for producers; schema caps row counts separately. */
export const SYMBOL_REFERENCES_MAX_BYTES = 6144;
export const SYMBOL_REFERENCE_KINDS = ["imports_symbol", "references"] as const;
export const SymbolReferenceKindSchema = z.enum(SYMBOL_REFERENCE_KINDS);
export type SymbolReferenceKind = z.infer<typeof SymbolReferenceKindSchema>;

export const SymbolReferencesInput = z.object({
  symbol: z.string().trim().min(1).max(120),
  file_path: z.string().trim().min(1).max(500).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(SYMBOL_REFERENCES_MAX_LIMIT)
    .default(SYMBOL_REFERENCES_DEFAULT_LIMIT),
  include_imports: z.boolean().default(true),
});
export const SymbolReferencesInputSchema = SymbolReferencesInput;
export type SymbolReferencesInputType = z.infer<typeof SymbolReferencesInput>;

export const SymbolDefinitionSchema = z.object({
  name: z.string(),
  kind: z.string(),
  path: z.string(),
  line: z.number().int().min(1).optional(),
});

export const SymbolReferenceHitSchema = z.object({
  path: z.string(),
  kind: SymbolReferenceKindSchema,
  /** Referencing symbol name (caller/importer side) when known. */
  from_symbol: z.string().optional(),
  line: z.number().int().min(1).optional(),
  /** Definition path of the referenced symbol. */
  target: z.string(),
});
export type SymbolReferenceHit = z.infer<typeof SymbolReferenceHitSchema>;

export const SymbolReferencesOutput = z.object({
  symbol: z.string(),
  indexed: z.boolean(),
  stale: z.boolean().optional(),
  stale_reason: z.string().optional(),
  definitions: z.array(SymbolDefinitionSchema).max(10),
  references: z.array(SymbolReferenceHitSchema).max(SYMBOL_REFERENCES_MAX_LIMIT),
  total: z.number().int().min(0),
  truncated: z.boolean(),
});
export const SymbolReferencesOutputSchema = SymbolReferencesOutput;
export type SymbolReferencesOutputType = z.infer<typeof SymbolReferencesOutput>;

export const GraphSummaryInput = z.object({
  depth: z.number().int().min(1).max(5).default(2),
  max_hubs: z.number().int().min(1).max(30).default(12),
  include_mermaid: z.boolean().default(true),
  include_tests: z.boolean().default(false),
  prefix: z.string().min(1).max(300).optional(),
});
export type GraphSummaryInputType = z.infer<typeof GraphSummaryInput>;

export const GraphSummaryGroupSchema = z.object({
  group: z.string(),
  files: z.number().int().min(0),
  symbols: z.number().int().min(0),
  edges_in: z.number().int().min(0),
  edges_out: z.number().int().min(0),
});

export const GraphSummaryGroupEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  count: z.number().int().min(1),
});

export const GraphSummaryHubSchema = z.object({
  path: z.string(),
  group: z.string(),
  in_edges: z.number().int().min(0),
  out_edges: z.number().int().min(0),
  symbol_count: z.number().int().min(0),
  key_symbols: z.array(z.string()).max(6),
});

export const GraphSummaryOutput = z.object({
  indexed: z.boolean(),
  stale: z.boolean().optional(),
  stale_reason: z.string().optional(),
  totals: z.object({
    files: z.number().int().min(0),
    symbols: z.number().int().min(0),
    edges: z.number().int().min(0),
  }),
  /**
   * Explains how `totals.files` relates to the indexed file count reported by `catenext index`
   * (every row in the graph `files` table): totals.files + excluded_tests + excluded_by_prefix
   * === indexed_files.
   */
  coverage: z
    .object({
      indexed_files: z.number().int().min(0),
      excluded_tests: z.number().int().min(0),
      excluded_by_prefix: z.number().int().min(0),
      note: z.string().optional(),
    })
    .optional(),
  groups: z.array(GraphSummaryGroupSchema),
  group_edges: z.array(GraphSummaryGroupEdgeSchema),
  hubs: z.array(GraphSummaryHubSchema),
  mermaid: z.string().optional(),
});
export type GraphSummaryOutputType = z.infer<typeof GraphSummaryOutput>;

/** Optional compact flags shared by board/context readers. */
export const CompactQueryFields = {
  verbose: z.boolean().optional(),
};

export const CompactTaskLineSchema = z.object({
  id: IdSchema,
  title: z.string(),
  status: TaskStatusSchema,
  persona: AgentAliasSchema.nullable().optional(),
  target_repo: RepoNameSchema.nullable().optional(),
});
