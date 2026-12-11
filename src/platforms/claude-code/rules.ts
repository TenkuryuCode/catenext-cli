/**
 * Pure Claude Code permission derivations (ADR claude-permissions-adr v2 §2-§3 + matrix).
 * No I/O: consumers (settings writer, subagent stubs, verify) import these lists.
 * Rule format: `mcp__<server>__<tool>`; every generated name satisfies
 * `tool ∈ toolsForRole(roleOfServer(server))` and no wildcard is ever generated.
 */
import { MCP_TOOL_NAMES, type McpToolName } from "@catenext/shared";
import { MCP_SERVER_KEYS, type McpServerKey } from "../../init/mcp-entry.js";
import { type McpRole, ROLE_TOOLS, TOOL_ANNOTATIONS, toolsForRole } from "../../mcp/catalog.js";

/** Servers Catenext manages in `.mcp.json` for Claude Code, in canonical order. */
export const CLAUDE_MCP_SERVERS: readonly McpServerKey[] = [
  MCP_SERVER_KEYS.orchestrator,
  MCP_SERVER_KEYS.worker,
];

const SERVER_ROLES: Record<McpServerKey, McpRole> = {
  [MCP_SERVER_KEYS.orchestrator]: "orchestrator",
  [MCP_SERVER_KEYS.worker]: "worker",
};

/** `--role` a managed Claude server runs with; null for any other server name. */
export function roleOfServer(server: string): McpRole | null {
  return Object.hasOwn(SERVER_ROLES, server) ? SERVER_ROLES[server as McpServerKey] : null;
}

export function mcpRule(server: McpServerKey, tool: McpToolName): string {
  return `mcp__${server}__${tool}`;
}

const RULE_RE = /^mcp__([a-z0-9]+(?:-[a-z0-9]+)*)__([a-z][a-z0-9_]*)$/;

/** Split an exact `mcp__<server>__<tool>` rule; null for wildcards or other tool rules. */
export function parseMcpRule(rule: string): { server: string; tool: string } | null {
  const match = RULE_RE.exec(rule);
  return match?.[1] && match[2] ? { server: match[1], tool: match[2] } : null;
}

/** Invariant: rule targets a managed server and a tool that server's role exposes. */
export function ruleMatchesRole(rule: string): boolean {
  const parsed = parseMcpRule(rule);
  const role = parsed ? roleOfServer(parsed.server) : null;
  return !!parsed && !!role && (toolsForRole(role) as readonly string[]).includes(parsed.tool);
}

const isReadOnly = (tool: McpToolName): boolean => TOOL_ANNOTATIONS[tool].readOnlyHint;

/** Orchestrator tools auto-allowed: read-only ones plus `review_pull_request` (recommend only). */
const ORCHESTRATOR_ALLOW_TOOLS = ROLE_TOOLS.orchestrator.filter(
  (tool) => isReadOnly(tool) || tool === "review_pull_request",
);
const ORCHESTRATOR_ASK_TOOLS = ROLE_TOOLS.orchestrator.filter(
  (tool) => !ORCHESTRATOR_ALLOW_TOOLS.includes(tool),
);

export interface ServerRules {
  allow: readonly string[];
  ask: readonly string[];
}

/** Per-server local rules (`.claude/settings.local.json`), tools in `ROLE_TOOLS` order. */
export const CLAUDE_SERVER_RULES: Readonly<Record<McpServerKey, ServerRules>> = {
  [MCP_SERVER_KEYS.orchestrator]: {
    allow: ORCHESTRATOR_ALLOW_TOOLS.map((tool) => mcpRule(MCP_SERVER_KEYS.orchestrator, tool)),
    ask: ORCHESTRATOR_ASK_TOOLS.map((tool) => mcpRule(MCP_SERVER_KEYS.orchestrator, tool)),
  },
  [MCP_SERVER_KEYS.worker]: {
    allow: ROLE_TOOLS.worker.map((tool) => mcpRule(MCP_SERVER_KEYS.worker, tool)),
    ask: [],
  },
};

/** Local `enabledMcpjsonServers` values. */
export const CLAUDE_ENABLED_SERVERS: readonly string[] = [...CLAUDE_MCP_SERVERS];

/** Local `permissions.allow` (catenext 18 + catenext-worker 17). */
export const CLAUDE_ALLOW_RULES: readonly string[] = CLAUDE_MCP_SERVERS.flatMap(
  (server) => CLAUDE_SERVER_RULES[server].allow,
);

/** Exact Bash approval rules in `permissions.ask` (ADR claude-permissions-adr v3 §4). */
export const CLAUDE_ASK_BASH_RULES: readonly string[] = [
  "Bash(catenext task approve *)",
  "Bash(catenext review approve *)",
];

/** Local `permissions.ask` (catenext 12 + Bash approve 2). */
export const CLAUDE_ASK_RULES: readonly string[] = [
  ...CLAUDE_MCP_SERVERS.flatMap((server) => CLAUDE_SERVER_RULES[server].ask),
  ...CLAUDE_ASK_BASH_RULES,
];

/**
 * Shared `.claude/settings.json` `permissions.ask`: the Bash approve rules again, so the host
 * permission prompt also applies where the git-ignored local file is absent (fresh clones,
 * worktrees). Ask beats allow in Claude Code, so a broad user allow cannot silence it.
 */
export const CLAUDE_SHARED_ASK_RULES: readonly string[] = [...CLAUDE_ASK_BASH_RULES];

/** Shared `ask` managed matcher: only the exact Bash approve rules (MCP rules stay local). */
export function isManagedSharedAskRule(rule: string): boolean {
  return CLAUDE_ASK_BASH_RULES.includes(rule);
}

/** Shared `.claude/settings.json` `permissions.deny`, exact strings (matrix order). */
export const CLAUDE_DENY_RULES: readonly string[] = [
  "Bash(catenext epic run start *)",
  "Edit(/.mcp.json)",
  "Edit(/.claude/settings.json)",
  "Edit(/.claude/settings.local.json)",
  "Edit(/.claude/agents/**)",
  "Edit(/.catenext/**)",
  "Read(**/.env)",
  "Read(**/.env.*)",
];

/** Deny strings Catenext once wrote; pruned by `sync --fix` / `init`. */
export const CLAUDE_DENY_RULES_RETIRED: readonly string[] = [...CLAUDE_ASK_BASH_RULES];

/**
 * Persona `disallowedTools`: exact `mcp__catenext__<tool>` for every non-readOnly tool in
 * `MCP_TOOL_NAMES` order. Never a server-wide form (it would prefix-hit `catenext-worker`).
 */
export const MCP_DENY: readonly string[] = MCP_TOOL_NAMES.filter((tool) => !isReadOnly(tool)).map(
  (tool) => mcpRule(MCP_SERVER_KEYS.orchestrator, tool),
);

/**
 * Extra built-in tools denied to read-only personas (architect, reviewer, scribe, docs).
 * Scribe persists managed docs via `save_document` (never direct Edit/Write); Bash remains
 * available for read-only verification commands per `claude-rules.test.ts`.
 */
export const READ_ONLY_PERSONA_DENY: readonly string[] = ["Edit", "Write", "NotebookEdit"];

/** `disallowedTools` for a persona stub. */
export function personaDisallowedTools(readOnly: boolean): string[] {
  return readOnly ? [...READ_ONLY_PERSONA_DENY, ...MCP_DENY] : [...MCP_DENY];
}

/** Orchestrator stub `disallowedTools`: worker lease tools stay with subagents. */
export const ORCHESTRATOR_DISALLOWED_TOOLS: readonly string[] = (
  ["claim_task", "release_task", "report_blocker", "complete_handoff"] as const
).map((tool) => mcpRule(MCP_SERVER_KEYS.worker, tool));

const MANAGED_SERVER_RE = /^catenext(-[a-z0-9]+)*$/;
const MANAGED_RULE_RE = /^mcp__catenext(-[a-z0-9]+)*(__.*)?$/;

/** `enabledMcpjsonServers` value in the Catenext namespace (`catenext`, `catenext-*`). */
export function isManagedServerName(name: string): boolean {
  return MANAGED_SERVER_RE.test(name);
}

/** `permissions.allow`/`ask` string in the Catenext-owned namespace (user wildcards included). */
export function isManagedPermissionRule(rule: string): boolean {
  return MANAGED_RULE_RE.test(rule);
}

/** `local.ask` managed matcher: Catenext MCP namespace plus the two exact Bash approve rules. */
export function isManagedAskRule(rule: string): boolean {
  return isManagedPermissionRule(rule) || CLAUDE_ASK_BASH_RULES.includes(rule);
}
