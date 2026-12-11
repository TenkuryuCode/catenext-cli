import { createHash } from "node:crypto";
import {
  isMcpCrudTool,
  ManageTaskAgentInput,
  MCP_CRUD_TOOLS,
  MCP_PROFILES,
  MCP_TOOL_NAMES,
  MCP_TOOLS,
  type McpConfig,
  type McpModuleName,
  type McpProfile,
  type McpToolName,
} from "@catenext/shared";
import { z } from "zod";

export const MCP_ROLES = ["orchestrator", "worker", "reviewer"] as const;
export const McpRoleSchema = z.enum(MCP_ROLES);
export type McpRole = z.infer<typeof McpRoleSchema>;

/** Tool subsets exposed when `--role` is passed; omitted `--role` exposes all tools. */
export const ROLE_TOOLS: Record<McpRole, readonly McpToolName[]> = {
  orchestrator: [
    "session_brief",
    "interview_setup",
    "get_project_board",
    "get_project_context",
    "list_epics",
    "create_epic",
    "create_tasks",
    "manage_task",
    "list_personas",
    "upsert_persona",
    "remove_persona",
    "get_document",
    "save_document",
    "archive_document",
    "restore_document",
    "search_context",
    "load_skill",
    "save_repo_skill",
    "manage_roots",
    "graph_neighbors",
    "symbol_search",
    "symbol_references",
    "graph_summary",
    "graph_impact",
    "code_map",
    "find_files",
    "read_symbol",
    "review_pull_request",
    "worktree_status",
    "epic_run",
    "request_approval",
  ],
  worker: [
    "get_project_context",
    "get_ready_tasks",
    "claim_task",
    "release_task",
    "report_blocker",
    "complete_handoff",
    "review_pull_request",
    "get_document",
    "search_context",
    "load_skill",
    "graph_neighbors",
    "symbol_search",
    "symbol_references",
    "graph_summary",
    "graph_impact",
    "code_map",
    "find_files",
    "read_symbol",
  ],
  reviewer: [
    "get_project_board",
    "get_project_context",
    "list_epics",
    "get_document",
    "search_context",
    "load_skill",
    "graph_neighbors",
    "symbol_search",
    "symbol_references",
    "graph_summary",
    "graph_impact",
    "code_map",
    "find_files",
    "read_symbol",
    "review_pull_request",
  ],
};

/** Crisp <=12-word 1-line tool descriptions to minimize MCP tools/list token overhead. */
export const TOOL_DESCRIPTIONS: Record<McpToolName, string> = {
  update_task: "Edit task fields without approving or changing status.",
  update_epic: "Edit an epic title or description.",
  set_dependencies: "Replace a task's dependencies, with cycle checks.",
  cancel_task: "Remove a task with no active lease or dependents.",
  release_task: "Release a held task lease so another session can claim it.",
  get_project_board: "Project board across repos with epics, tasks, and statuses.",
  search_context: "Search local documents, skill index, tasks, and code by keyword.",
  get_document: "Read a local project document, outline, or specific markdown section.",
  save_document: "Create or update a local markdown document with version check.",
  archive_document: "Archive a project document (hides from default indexes).",
  restore_document: "Restore an archived project document to default indexes.",
  manage_task: "Assign, revise, unblock, draft, or release leases; MCP cannot approve.",
  review_pull_request: "Local review queue; submit recommends, human CLI approves.",
  get_project_context:
    "Read repo identity, persona rules, skill index, docs, and dependency handoffs.",
  get_ready_tasks: "List claimable tasks for this repo whose dependencies are all done.",
  claim_task: "Lock task lease and fetch instructions, handoffs, and optional context pack.",
  complete_handoff: "Submit structured task handoff with commit hash; moves task to NEEDS_REVIEW.",
  report_blocker: "Release task lease and mark task BLOCKED with a specific reason.",
  create_tasks: "Propose a dependency-ordered list of DRAFT tasks for an epic.",
  list_epics: "List project epics with task counts grouped by status.",
  create_epic: "Create a new project epic to organize planned tasks.",
  list_personas: "List configured project agent personas, roles, and rules.",
  upsert_persona: "Create or update a project agent persona, role, rules, and repos.",
  remove_persona: "Remove a project persona with no active lease or owned roots.",
  load_skill: "Load full markdown instructions for a repo skill from .catenext/skills.",
  save_repo_skill: "Create or update a concise repo skill in .catenext/skills.",
  interview_setup: "Return compact setup option cards for platform, personas, or locale.",
  session_brief: "Return compact ready, blocked, draft counts and next action hints.",
  manage_roots: "List, add, or remove external workspace roots owned by a persona.",
  graph_neighbors: "List code-graph import neighbors and symbols for up to 5 paths.",
  symbol_search: "Search indexed symbols in the local SQLite code graph.",
  symbol_references: "Find indexed imports and references for a symbol.",
  graph_summary:
    "Summarize module architecture, dependency groups, hubs, and Mermaid graph by prefix.",
  graph_impact: "Analyze reverse transitive dependents of a file before editing.",
  code_map: "Bundle symbols, imports, impact, tests, and code hits within byte cap.",
  find_files: "Find indexed files by prefix, pattern, or extension with symbol counts.",
  read_symbol: "Read one indexed symbol body and optional imports within byte cap.",
  worktree_status: "Inspect git worktrees, dirty/ahead counts, leases, and overlaps.",
  epic_run: "Preview, start, resume, pause, or close a local stepped epic run.",
  request_approval: "Orchestrator-only: request human approval or revision via chat elicitation.",
};

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

const READ_ONLY: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const IDEMPOTENT_MUTATE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const DESTRUCTIVE_MUTATE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const DESTRUCTIVE_IDEMPOTENT_MUTATE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

/** Standard MCP tool annotations for every tool exposed in tools/list. */
export const TOOL_ANNOTATIONS: Record<McpToolName, McpToolAnnotations> = {
  update_task: IDEMPOTENT_MUTATE,
  update_epic: IDEMPOTENT_MUTATE,
  set_dependencies: IDEMPOTENT_MUTATE,
  cancel_task: DESTRUCTIVE_MUTATE,
  release_task: MUTATE,
  get_project_board: READ_ONLY,
  search_context: READ_ONLY,
  get_document: READ_ONLY,
  save_document: MUTATE,
  archive_document: DESTRUCTIVE_IDEMPOTENT_MUTATE,
  restore_document: IDEMPOTENT_MUTATE,
  manage_task: MUTATE,
  review_pull_request: MUTATE,
  get_project_context: READ_ONLY,
  get_ready_tasks: READ_ONLY,
  claim_task: MUTATE,
  complete_handoff: MUTATE,
  report_blocker: MUTATE,
  create_tasks: MUTATE,
  list_epics: READ_ONLY,
  create_epic: MUTATE,
  list_personas: READ_ONLY,
  upsert_persona: IDEMPOTENT_MUTATE,
  remove_persona: DESTRUCTIVE_MUTATE,
  load_skill: READ_ONLY,
  save_repo_skill: IDEMPOTENT_MUTATE,
  interview_setup: READ_ONLY,
  session_brief: READ_ONLY,
  manage_roots: DESTRUCTIVE_MUTATE,
  graph_neighbors: READ_ONLY,
  symbol_search: READ_ONLY,
  symbol_references: READ_ONLY,
  graph_summary: READ_ONLY,
  graph_impact: READ_ONLY,
  code_map: READ_ONLY,
  find_files: READ_ONLY,
  read_symbol: READ_ONLY,
  worktree_status: READ_ONLY,
  epic_run: MUTATE,
  request_approval: MUTATE,
};

export interface CompactToolInputSchema {
  type: "object";
  properties?: Record<string, object>;
  required?: string[];
  [key: string]: unknown;
}

export type CompactToolOutputSchema = CompactToolInputSchema;

export const COMPACT_OBJECT_OUTPUT_SCHEMA: CompactToolOutputSchema = {
  type: "object",
};

export interface CompactMcpTool {
  name: McpToolName;
  description: string;
  inputSchema: CompactToolInputSchema;
  outputSchema?: CompactToolOutputSchema;
  annotations: McpToolAnnotations;
}

/** Tool groups controlled by `mcp.modules.*` toggles in `.catenext/config.yaml`. */
export const MCP_MODULE_TOOLS: Record<McpModuleName, readonly McpToolName[]> = {
  graph: [
    "graph_neighbors",
    "symbol_search",
    "symbol_references",
    "graph_summary",
    "graph_impact",
    "code_map",
    "find_files",
    "read_symbol",
  ],
  docs: ["get_document", "save_document", "archive_document", "restore_document", "search_context"],
  review: ["review_pull_request"],
  worktree: ["worktree_status"],
  personas: ["list_personas", "upsert_persona", "remove_persona"],
  skills: ["load_skill", "save_repo_skill"],
};

const MINIMAL_PROFILE_TOOLS = new Set<McpToolName>([
  "session_brief",
  "get_project_board",
  "get_project_context",
  "list_epics",
  "create_epic",
  "create_tasks",
  "manage_task",
  "request_approval",
  "get_ready_tasks",
  "claim_task",
  "release_task",
  "report_blocker",
  "complete_handoff",
  "get_document",
  "search_context",
  "review_pull_request",
]);

const CODE_INTEL_PROFILE_TOOLS = new Set<McpToolName>([
  ...MCP_MODULE_TOOLS.graph,
  "get_project_context",
  "get_document",
  "search_context",
  "load_skill",
  "session_brief",
]);

/** Infrequent administrative/setup tools excluded from the `standard` profile by default. */
export const STANDARD_PROFILE_EXCLUDED_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  "interview_setup",
  "epic_run",
  "upsert_persona",
  "remove_persona",
  "archive_document",
  "restore_document",
  "manage_roots",
  "save_repo_skill",
]);

export type McpToolCatalogModule = "core" | McpModuleName;

export interface McpToolCatalogSummaryItem {
  name: McpToolName;
  description: string;
  module: McpToolCatalogModule;
  default_profiles: readonly McpProfile[];
  read_only: boolean;
}

const TOOL_MODULE_MAP = new Map<McpToolName, McpModuleName>(
  (Object.entries(MCP_MODULE_TOOLS) as Array<[McpModuleName, readonly McpToolName[]]>).flatMap(
    ([mod, tools]) => tools.map((name) => [name, mod] as const),
  ),
);

function defaultProfilesForTool(name: McpToolName): McpProfile[] {
  return MCP_PROFILES.filter((profile) => {
    if (profile === "minimal") return MINIMAL_PROFILE_TOOLS.has(name);
    if (profile === "code-intel") return CODE_INTEL_PROFILE_TOOLS.has(name);
    if (profile === "standard") return !STANDARD_PROFILE_EXCLUDED_TOOLS.has(name);
    return true;
  });
}

/**
 * Read-only metadata summary of MCP tools for UI pickers and diagnostics.
 * Excludes launch-gated CRUD tools by default since they cannot be enabled via config.yaml alone.
 */
export function listMcpToolCatalogSummary(opts?: {
  includeCrud?: boolean;
}): McpToolCatalogSummaryItem[] {
  const includeCrud = opts?.includeCrud === true;
  return MCP_TOOL_NAMES.filter((name) => includeCrud || !isMcpCrudTool(name)).map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    module: TOOL_MODULE_MAP.get(name) ?? "core",
    default_profiles: defaultProfilesForTool(name),
    read_only: TOOL_ANNOTATIONS[name].readOnlyHint,
  }));
}

/** Only trusted launch options grant CRUD; role can narrow but never grant it. */
export function mcpCrudEnabled(role?: McpRole, allowCrud = false): boolean {
  return allowCrud === true && role !== "worker" && role !== "reviewer";
}

/**
 * Resolve exposed MCP tools for a role, optional CRUD launch flag, and optional `mcp:` config.
 * Role boundaries and launch-time CRUD gates are hard ceilings: `mcpConfig` can narrow or
 * selectively re-enable within the role's allowed set, but can never broaden beyond it or
 * expose human-only approval actions.
 */
export function toolsForRole(
  role?: McpRole,
  allowCrud = false,
  mcpConfig?: McpConfig,
): McpToolName[] {
  const enabled = mcpCrudEnabled(role, allowCrud);
  const roleAllowed = !role
    ? MCP_TOOL_NAMES.filter((name) => enabled || !isMcpCrudTool(name))
    : enabled
      ? [...ROLE_TOOLS[role], ...MCP_CRUD_TOOLS]
      : [...ROLE_TOOLS[role]];
  if (!mcpConfig) return roleAllowed;

  const hasFilter =
    mcpConfig.profile !== undefined ||
    (mcpConfig.modules !== undefined && Object.keys(mcpConfig.modules).length > 0) ||
    (mcpConfig.include_tools !== undefined && mcpConfig.include_tools.length > 0) ||
    (mcpConfig.exclude_tools !== undefined && mcpConfig.exclude_tools.length > 0);
  if (!hasFilter) return roleAllowed;

  const roleAllowedSet = new Set<McpToolName>(roleAllowed);
  let active: Set<McpToolName>;
  switch (mcpConfig.profile ?? "standard") {
    case "minimal":
      active = new Set(roleAllowed.filter((name) => MINIMAL_PROFILE_TOOLS.has(name)));
      break;
    case "code-intel":
      active = new Set(roleAllowed.filter((name) => CODE_INTEL_PROFILE_TOOLS.has(name)));
      break;
    case "standard":
      active = new Set(roleAllowed.filter((name) => !STANDARD_PROFILE_EXCLUDED_TOOLS.has(name)));
      break;
    default:
      active = new Set(roleAllowed);
      break;
  }

  if (mcpConfig.modules) {
    for (const [mod, toggle] of Object.entries(mcpConfig.modules)) {
      const modTools = MCP_MODULE_TOOLS[mod as McpModuleName];
      if (!modTools) continue;
      if (toggle === false) {
        for (const name of modTools) active.delete(name);
      } else if (toggle === true) {
        for (const name of modTools) {
          if (roleAllowedSet.has(name)) active.add(name);
        }
      }
    }
  }

  if (mcpConfig.include_tools) {
    for (const name of mcpConfig.include_tools) {
      if (roleAllowedSet.has(name as McpToolName)) {
        active.add(name as McpToolName);
      }
    }
  }

  if (mcpConfig.exclude_tools) {
    for (const name of mcpConfig.exclude_tools) {
      active.delete(name as McpToolName);
    }
  }

  return roleAllowed.filter((name) => active.has(name));
}

function stripSchemaNode(value: unknown, isRoot = false): unknown {
  if (Array.isArray(value)) return value.map((item) => stripSchemaNode(item, false));
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const isUuidString = record.format === "uuid" && typeof record.pattern === "string";
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(record)) {
    if (isRoot && key === "$schema") continue;
    if (isUuidString && key === "pattern") continue;
    out[key] = stripSchemaNode(inner, false);
  }
  return out;
}

/**
 * Strip verbose JSON Schema boilerplate (root `$schema` and Zod v4's 165-char `z.uuid()` regex
 * `pattern` while keeping `format: "uuid"`).
 */
export function compactJsonSchema(schema: unknown): CompactToolInputSchema {
  const cleaned = stripSchemaNode(schema, true);
  if (cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)) {
    const obj = cleaned as Record<string, unknown>;
    if (obj.type === "object") return obj as CompactToolInputSchema;
    return { type: "object", ...obj };
  }
  return { type: "object" };
}

export function zodToCompactJsonSchema(schema: z.ZodType): CompactToolInputSchema {
  const raw = z.toJSONSchema(schema, { target: "draft-7", io: "input" });
  return compactJsonSchema(raw);
}

export function buildMcpToolCatalog(
  role?: McpRole,
  allowCrud = false,
  mcpConfig?: McpConfig,
): CompactMcpTool[] {
  return toolsForRole(role, allowCrud, mcpConfig).map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: zodToCompactJsonSchema(
      name === "manage_task" ? ManageTaskAgentInput : MCP_TOOLS[name].input,
    ),
    outputSchema: COMPACT_OBJECT_OUTPUT_SCHEMA,
    annotations: TOOL_ANNOTATIONS[name],
  }));
}

/** ADR token-lean budgets (bytes of one `tools/list` result page) per MCP role. */
export const TOOLS_LIST_PAGE_BUDGET: Record<McpRole, number> = {
  orchestrator: 4096,
  worker: 2560,
  reviewer: 2560,
};

/** `CATENEXT_MCP_COMPACT=0` restores the legacy unpaginated catalog. */
export function mcpCompactEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CATENEXT_MCP_COMPACT !== "0";
}

/** Page budget for `tools/list`, or undefined for an unpaginated (legacy/no-role) catalog. */
export function toolsListPageBudget(
  role: McpRole | undefined,
  env: NodeJS.ProcessEnv = process.env,
  mcpConfig?: McpConfig,
): number | undefined {
  if (!mcpCompactEnabled(env)) return undefined;
  const compact = mcpConfig?.compact ?? "auto";
  if (compact === "off") return undefined;
  if (compact === "always") {
    return role ? TOOLS_LIST_PAGE_BUDGET[role] : TOOLS_LIST_PAGE_BUDGET.orchestrator;
  }
  if (!role) return undefined;
  return TOOLS_LIST_PAGE_BUDGET[role];
}

const CURSOR_PREFIX = "catenext-tools-v1";

function mcpFilterFingerprint(mcpConfig?: McpConfig): string | undefined {
  if (!mcpConfig) return undefined;
  const profile = mcpConfig.profile;
  const modules = mcpConfig.modules
    ? Object.keys(mcpConfig.modules)
        .sort()
        .filter((k) => mcpConfig.modules?.[k as McpModuleName] !== undefined)
        .map((k) => [k, mcpConfig.modules?.[k as McpModuleName]])
    : [];
  const includeTools = [...new Set(mcpConfig.include_tools ?? [])].sort();
  const excludeTools = [...new Set(mcpConfig.exclude_tools ?? [])].sort();
  if (
    profile === undefined &&
    modules.length === 0 &&
    includeTools.length === 0 &&
    excludeTools.length === 0
  ) {
    return undefined;
  }
  const canonical = JSON.stringify({
    profile: profile ?? "standard",
    modules,
    include_tools: includeTools,
    exclude_tools: excludeTools,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

/** Stable cursor scope binding pagination tokens to role, CRUD gate, and MCP filter config. */
export function toolsCursorScope(
  role: McpRole | undefined,
  allowCrud = false,
  mcpConfig?: McpConfig,
): string {
  const base = `${role ?? "all"}${mcpCrudEnabled(role, allowCrud) ? "+crud" : ""}`;
  const fingerprint = mcpFilterFingerprint(mcpConfig);
  return fingerprint ? `${base}+cfg-${fingerprint}` : base;
}

function cursorScope(role: McpRole | undefined, allowCrud: boolean, mcpConfig?: McpConfig): string {
  return toolsCursorScope(role, allowCrud, mcpConfig);
}

export function encodeToolsCursor(scope: string, offset: number): string {
  return Buffer.from(`${CURSOR_PREFIX}:${scope}:${offset}`, "utf8").toString("base64url");
}

/** Returns the start offset, or undefined when the cursor is malformed or bound to another scope. */
export function decodeToolsCursor(
  cursor: string,
  scope: string,
  total: number,
): number | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) return undefined;
  const parts = Buffer.from(cursor, "base64url").toString("utf8").split(":");
  if (parts.length !== 3 || parts[0] !== CURSOR_PREFIX || parts[1] !== scope) return undefined;
  if (!/^[1-9][0-9]{0,4}$/.test(parts[2] ?? "")) return undefined;
  const offset = Number(parts[2]);
  return offset < total ? offset : undefined;
}

export interface ToolsListPage<T> {
  tools: T[];
  nextCursor?: string;
}

export type ToolsListPageResult<T> = { ok: true; page: ToolsListPage<T> } | { ok: false };

const TOOLS_LIST_ENVELOPE_BYTES = Buffer.byteLength('{"tools":[]}');
const TOOLS_LIST_NEXT_CURSOR_OVERHEAD_BYTES = Buffer.byteLength(',"nextCursor":""');

/**
 * Cursor pagination over a fixed catalog: each page's JSON result stays within `maxBytes`
 * (a single tool larger than the budget is emitted alone). Never adds or reorders tools.
 */
export function paginateToolsList<T extends { name: string }>(
  tools: readonly T[],
  opts: {
    cursor?: unknown;
    maxBytes: number;
    role?: McpRole;
    allowCrud?: boolean;
    mcpConfig?: McpConfig;
  },
): ToolsListPageResult<T> {
  const scope = cursorScope(opts.role, opts.allowCrud === true, opts.mcpConfig);
  let start = 0;
  if (opts.cursor !== undefined) {
    if (typeof opts.cursor !== "string") return { ok: false };
    const decoded = decodeToolsCursor(opts.cursor, scope, tools.length);
    if (decoded === undefined) return { ok: false };
    start = decoded;
  }
  const page: T[] = [];
  let itemsBytes = 0;
  let end = start;
  while (end < tools.length) {
    const tool = tools[end] as T;
    const toolBytes = Buffer.byteLength(JSON.stringify(tool));
    const candidateItemsBytes = itemsBytes + toolBytes + (page.length > 0 ? 1 : 0);
    const nextCursorBytes =
      end + 1 < tools.length
        ? TOOLS_LIST_NEXT_CURSOR_OVERHEAD_BYTES +
          Buffer.byteLength(encodeToolsCursor(scope, end + 1))
        : 0;
    const bytes = TOOLS_LIST_ENVELOPE_BYTES + candidateItemsBytes + nextCursorBytes;
    if (page.length > 0 && bytes > opts.maxBytes) break;
    page.push(tool);
    itemsBytes = candidateItemsBytes;
    end += 1;
  }
  return {
    ok: true,
    page:
      end < tools.length
        ? { tools: page, nextCursor: encodeToolsCursor(scope, end) }
        : { tools: page },
  };
}
