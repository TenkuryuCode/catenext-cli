import { isAbsolute, resolve } from "node:path";
import type { PlatformId } from "@catenext/shared";
import { hasVersionedSegment, stableNodeCommand, stableScriptPath } from "../core/node-command.js";
import { CURSOR_WORKSPACE_FOLDER } from "../platforms/cursor.js";
import { PLATFORM_ADAPTERS } from "../platforms/index.js";
import type { ClientAdapter } from "../platforms/types.js";
import { WINDSURF_UNSUPPORTED } from "../platforms/windsurf.js";
import {
  type EntryInspection,
  MCP_SERVER_KEY,
  McpConfigError,
  type McpRole,
  type McpServerEntry,
  type McpServerKey,
  serverKeysFor,
  stdioEntry,
} from "./mcp-entry.js";
import { editJson, inspectJson } from "./mcp-json.js";
import { editToml, inspectToml } from "./mcp-toml.js";

export type { ClientAdapter } from "../platforms/types.js";
export {
  type EntryInspection,
  entryBase,
  entryPlatform,
  entryRole,
  MCP_SERVER_KEY,
  MCP_SERVER_KEYS,
  McpConfigError,
  type McpRole,
  type McpServerEntry,
  type McpServerKey,
  pinnedRole,
  serverKeysFor,
} from "./mcp-entry.js";
export { CURSOR_WORKSPACE_FOLDER, WINDSURF_UNSUPPORTED };

/** Current workspace formats; no home paths or shell commands are generated. */
export async function selectedAdapters(
  root: string,
  platforms: readonly PlatformId[],
): Promise<ClientAdapter[]> {
  const out: ClientAdapter[] = [];
  const selected = new Set(platforms);
  for (const platform of Object.keys(PLATFORM_ADAPTERS) as PlatformId[]) {
    if (!selected.has(platform)) continue;
    const adapter = PLATFORM_ADAPTERS[platform];
    if (adapter.mcp) {
      out.push(...(await adapter.mcp.resolveAdapters(root)));
    }
  }
  return out;
}

export function scopedEntry(
  root: string,
  adapter: ClientAdapter,
  base: McpServerEntry,
  role: McpRole = "orchestrator",
  platform: PlatformId | undefined = adapter.ids[0],
): McpServerEntry {
  const result = stdioEntry(base.command, base.args);
  if (!result || [result.command, ...result.args].some((value) => value.includes("\0"))) {
    throw new McpConfigError("Perintah MCP harus berupa program dan daftar argumen tanpa NUL.");
  }
  const command = hasVersionedSegment(result.command)
    ? stableNodeCommand(result.command, process.env.PATH)
    : result.command;
  const args = result.args.slice();
  if (args[0] && hasVersionedSegment(args[0])) {
    args[0] = stableScriptPath(args[0]);
  }
  return {
    command,
    args: [
      ...args,
      "mcp",
      "--role",
      role,
      ...(platform ? ["--platform", platform] : []),
      "--root",
      adapter.workspaceToken ?? resolve(root),
    ],
  };
}

export function entryMatchesRoot(
  entry: McpServerEntry,
  root: string,
  adapter: ClientAdapter,
): boolean {
  if (entry.args.at(-2) !== "--root") return false;
  const target = entry.args.at(-1);
  return (
    !!target &&
    (target === adapter.workspaceToken || (isAbsolute(target) && resolve(target) === resolve(root)))
  );
}

/** Managed server keys for an adapter (primary first). */
export function adapterServerKeys(adapter: ClientAdapter): readonly McpServerKey[] {
  return serverKeysFor(adapter.ids[0]);
}

function tomlKey(adapter: ClientAdapter, serverKey: string): void {
  if (serverKey !== MCP_SERVER_KEY) {
    throw new McpConfigError(`${adapter.path}: entri ${serverKey} tidak didukung untuk TOML.`);
  }
}

export function inspectMcp(
  source: string | null,
  adapter: ClientAdapter,
  serverKey: string = MCP_SERVER_KEY,
): EntryInspection {
  if (adapter.kind !== "toml") return inspectJson(source, adapter, serverKey);
  tomlKey(adapter, serverKey);
  return inspectToml(source, adapter.path);
}

export function changeMcp(
  source: string | null,
  adapter: ClientAdapter,
  entry: McpServerEntry | null,
  serverKey: string = MCP_SERVER_KEY,
): string | null {
  if (adapter.kind !== "toml") return editJson(source, adapter, entry, serverKey);
  tomlKey(adapter, serverKey);
  return editToml(source, adapter.path, entry);
}
