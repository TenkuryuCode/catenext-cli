/**
 * Pure Claude Code permission derivations (ADR claude-permissions-adr v2 §2-§3 + matrix).
 * No I/O: consumers (settings writer, subagent stubs, verify) import these lists.
 * Rule format: `mcp__<server>__<tool>`; every generated name satisfies
 * `tool ∈ toolsForRole(roleOfServer(server))` and no wildcard is ever generated.
 */
import type { McpToolName } from "@catenext/shared";
import { MCP_SERVER_KEYS, type McpServerKey } from "../../init/mcp-entry.js";
import { type McpRole, ROLE_TOOLS, TOOL_ANNOTATIONS, toolsForRole } from "../../mcp/catalog.js";

/** Servers Catenext manages in `.mcp.json` for Claude Code: only the orchestrator's. */
export const CLAUDE_MCP_SERVERS: readonly McpServerKey[] = [MCP_SERVER_KEYS.orchestrator];

const SERVER_ROLES: Record<McpServerKey, McpRole> = {
  [MCP_SERVER_KEYS.orchestrator]: "orchestrator",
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
};

/** Local `enabledMcpjsonServers` values. */
export const CLAUDE_ENABLED_SERVERS: readonly string[] = [...CLAUDE_MCP_SERVERS];

/** Local `permissions.allow` (read-only `catenext` tools + `review_pull_request`). */
export const CLAUDE_ALLOW_RULES: readonly string[] = CLAUDE_MCP_SERVERS.flatMap(
  (server) => CLAUDE_SERVER_RULES[server].allow,
);

/** Exact Bash approval rules in `permissions.ask` (ADR claude-permissions-adr v3 §4). */
export const CLAUDE_ASK_BASH_RULES: readonly string[] = [
  "Bash(catenext task approve *)",
  "Bash(catenext review approve *)",
];

/** Local `permissions.ask` (`catenext` write tools + Bash approve 2). */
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

/** Secret `.env` filename patterns denied for both `Read` and `Grep` (keeps template files readable). */
const ENV_DENY_PATTERNS: readonly string[] = [
  ".env",
  ".env.local",
  ".env.*.local",
  ".env.dev",
  ".env.development",
  ".env.test",
  ".env.testing",
  ".env.e2e",
  ".env.staging",
  ".env.stage",
  ".env.stg",
  ".env.prod",
  ".env.production",
  ".env.preview",
  ".env.qa",
  ".env.uat",
  ".env.ci",
  ".env.docker",
  ".env.vercel",
  ".env.live",
  ".env.sandbox",
  ".env.secret",
  ".env.secrets",
  ".env.keys",
  ".env.vault",
  ".env.private",
  ".env.credentials",
  ".env.bak",
  ".env.backup",
  ".env.override",
];

/** Shared `.claude/settings.json` `permissions.deny`, exact strings (matrix order). */
export const CLAUDE_DENY_RULES: readonly string[] = [
  "Edit(/.mcp.json)",
  "Edit(/.claude/settings.json)",
  "Edit(/.claude/settings.local.json)",
  "Edit(/.claude/agents/**)",
  "Edit(/.catenext/**)",
  ...ENV_DENY_PATTERNS.map((pattern) => `Read(**/${pattern})`),
  ...ENV_DENY_PATTERNS.map((pattern) => `Grep(**/${pattern})`),
];

/** Deny strings Catenext once wrote; pruned by `sync --fix` / `init`. */
export const CLAUDE_DENY_RULES_RETIRED: readonly string[] = [
  ...CLAUDE_ASK_BASH_RULES,
  "Bash(catenext epic run start *)",
  "Read(**/.env.*)",
  "Read(**/.env.dev*)",
  "Read(**/.env.test*)",
  "Read(**/.env.staging*)",
  "Read(**/.env.prod*)",
  "Read(**/.env.secret*)",
];

/**
 * Persona `tools:` allowlists. Subagents execute the orchestrator's brief with built-in tools
 * only: no MCP server (an allowlist also blocks every connector) and no Catenext calls.
 */
export const IMPLEMENTER_PERSONA_TOOLS: readonly string[] = [
  "Read",
  "Edit",
  "Write",
  "Grep",
  "Glob",
  "Bash",
];

/** Read-only personas (architect, reviewer, scribe, docs): Bash stays for read-only verify. */
export const READ_ONLY_PERSONA_TOOLS: readonly string[] = ["Read", "Grep", "Glob", "Bash"];

/** `tools:` allowlist for a persona stub. */
export function personaTools(readOnly: boolean): string[] {
  return readOnly ? [...READ_ONLY_PERSONA_TOOLS] : [...IMPLEMENTER_PERSONA_TOOLS];
}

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
