import { type PlatformId, PlatformIdSchema } from "@catenext/shared";

export interface McpServerEntry {
  command: string;
  args: string[];
}

/** Single managed server key used by every platform except Claude Code. */
export const MCP_SERVER_KEY = "catenext";

/**
 * One managed server everywhere: only the orchestrator talks to Catenext. Subagents run from the
 * delegated brief and get no MCP server.
 */
export const MCP_SERVER_KEYS = {
  orchestrator: MCP_SERVER_KEY,
} as const;

export type McpServerKey = (typeof MCP_SERVER_KEYS)[keyof typeof MCP_SERVER_KEYS];

/** Worker server older CLIs wrote for Claude Code; `init`/`sync --fix`/`uninstall` remove it. */
export const RETIRED_WORKER_SERVER_KEY = "catenext-worker";

/** Managed server keys for a platform (one entry on every platform). */
export function serverKeysFor(_platform: PlatformId | undefined): readonly McpServerKey[] {
  return [MCP_SERVER_KEY];
}

/** Server keys Catenext once managed for a platform and now removes. */
export function retiredServerKeysFor(platform: PlatformId | undefined): readonly string[] {
  return platform === "claude-code" ? [RETIRED_WORKER_SERVER_KEY] : [];
}

export class McpConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "McpConfigError";
  }
}

export interface EntryInspection {
  count: number;
  entry: McpServerEntry | null;
  managed: boolean;
  compatible: boolean;
}

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function stdioEntry(command: unknown, args: unknown): McpServerEntry | null {
  return typeof command === "string" &&
    command.trim() !== "" &&
    Array.isArray(args) &&
    args.every((arg): arg is string => typeof arg === "string")
    ? { command, args }
    : null;
}

/** Roles older entries may still carry (`worker`/`reviewer` only to recognize legacy launches). */
export type McpRole = "orchestrator" | "worker" | "reviewer";

/** Role a managed key is pinned to; the primary key keeps its explicit `--role` (none pinned). */
export function pinnedRole(_key: string): "orchestrator" | null {
  return null;
}

function isMcpRole(value: string | undefined): value is McpRole {
  return value === "orchestrator" || value === "worker" || value === "reviewer";
}

function isPlatformId(value: string | undefined): value is PlatformId {
  return value !== undefined && PlatformIdSchema.safeParse(value).success;
}

function parseTrailingFlags(entry: McpServerEntry): {
  args: string[];
  role: McpRole | null;
  platform: PlatformId | null;
} {
  const args = entry.args.slice();
  if (args.at(-2) === "--root") args.splice(-2);
  let role: McpRole | null = null;
  let platform: PlatformId | null = null;
  // Optional flags after `mcp`: --role <orchestrator|worker|reviewer>, --platform <id>, --allow-crud
  while (args.length > 0) {
    if (args.length >= 2 && args.at(-2) === "--role" && isMcpRole(args.at(-1))) {
      role ??= args.at(-1) as McpRole;
      args.splice(-2);
    } else if (args.length >= 2 && args.at(-2) === "--platform" && isPlatformId(args.at(-1))) {
      platform ??= args.at(-1) as PlatformId;
      args.splice(-2);
    } else if (args.at(-1) === "--allow-crud") {
      args.pop();
    } else {
      break;
    }
  }
  return { args, role, platform };
}

/** Extract explicit `--role <role>` override from a managed entry, if present. */
export function entryRole(entry: McpServerEntry): McpRole | null {
  return parseTrailingFlags(entry).role;
}

/** Extract explicit `--platform <id>` override from a managed entry, if present. */
export function entryPlatform(entry: McpServerEntry): PlatformId | null {
  return parseTrailingFlags(entry).platform;
}

/** Recognize generated local launches; never take over another server named catenext. */
export function entryBase(entry: McpServerEntry): McpServerEntry | null {
  const { args } = parseTrailingFlags(entry);
  if (args.pop() !== "mcp") return null;
  return { command: entry.command, args };
}
