import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { PlatformId } from "@catenext/shared";
import {
  hasVersionedSegment,
  isCmdShim,
  stableNodeCommand,
  stableScriptPath,
} from "../core/node-command.js";
import { samePath } from "../core/paths.js";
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
  retiredServerKeysFor,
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
  RETIRED_WORKER_SERVER_KEY,
  retiredServerKeysFor,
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

/** Correct `--mcp-command` / `--mcp-arg` example (no shell is ever invoked). */
export const MCP_LAUNCHER_EXAMPLE =
  '--mcp-command "C:\\Program Files\\nodejs\\node.exe" --mcp-arg "C:\\Users\\Jo Doe\\catenext\\dist\\index.js"';

/**
 * Build the launcher from `--mcp-command` (one program, taken verbatim so paths with spaces
 * survive) plus repeatable `--mcp-arg`. Never splits on whitespace and never uses a shell.
 * Legacy "prog arg ..." strings are rejected with a corrective hint unless the whole value is
 * an existing file.
 */
export function parseMcpLauncher(
  command: string | undefined,
  args: readonly string[] = [],
  exists: (path: string) => boolean = existsSync,
): McpServerEntry | undefined {
  const program = command?.trim();
  if (!program) {
    if (args.length > 0) throw new McpConfigError("--mcp-arg butuh --mcp-command.");
    return undefined;
  }
  if (args.length === 0 && /\s/.test(program) && !exists(program)) {
    throw new McpConfigError(
      `--mcp-command "${program}" mengandung spasi tetapi bukan file yang ada. ` +
        `Beri satu program saja dan argumennya lewat --mcp-arg. Contoh: ${MCP_LAUNCHER_EXAMPLE}`,
    );
  }
  return { command: program, args: [...args] };
}

export const MCP_AUTO_ROOT = "auto";
export type McpRootStrategy = "fixed" | "auto";

export function scopedEntry(
  root: string,
  adapter: ClientAdapter,
  base: McpServerEntry,
  role: McpRole = "orchestrator",
  platform: PlatformId | undefined = adapter.ids[0],
  hostPlatform: NodeJS.Platform = process.platform,
  /** True when `base` is an existing user entry being kept: shims are tolerated (doctor warns). */
  keepExistingLauncher = false,
  /** Root strategy: `fixed` pins repo/workspace token (default); `auto` uses MCP client roots. */
  rootStrategy: McpRootStrategy = "fixed",
): McpServerEntry {
  const result = stdioEntry(base.command, base.args);
  if (!result || [result.command, ...result.args].some((value) => value.includes("\0"))) {
    throw new McpConfigError("Perintah MCP harus berupa program dan daftar argumen tanpa NUL.");
  }
  if (!keepExistingLauncher && isCmdShim(result.command, hostPlatform)) {
    throw new McpConfigError(
      `Perintah MCP "${result.command}" adalah shim .cmd/.bat yang tidak bisa dijalankan klien MCP tanpa shell. ` +
        "Pakai path absolut node.exe diikuti path skrip catenext, bukan shim npm. " +
        `Contoh: ${MCP_LAUNCHER_EXAMPLE}`,
    );
  }
  const command = hasVersionedSegment(result.command)
    ? stableNodeCommand(result.command, process.env.PATH)
    : result.command;
  const args = result.args.slice();
  if (args[0] && hasVersionedSegment(args[0])) {
    args[0] = stableScriptPath(args[0]);
  }
  const rootArg =
    rootStrategy === "auto" ? MCP_AUTO_ROOT : (adapter.workspaceToken ?? resolve(root));
  return {
    command,
    args: [
      ...args,
      "mcp",
      "--role",
      role,
      ...(platform ? ["--platform", platform] : []),
      "--root",
      rootArg,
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
    (target === MCP_AUTO_ROOT ||
      target === adapter.workspaceToken ||
      (isAbsolute(target) && samePath(target, root)))
  );
}

/** Managed server keys for an adapter (primary first). */
export function adapterServerKeys(adapter: ClientAdapter): readonly McpServerKey[] {
  return serverKeysFor(adapter.ids[0]);
}

/**
 * Drop retired managed entries (e.g. `catenext-worker`) from an MCP config text. An unmanaged
 * same-name entry is left alone. Returns the new text and the removed keys.
 */
export function pruneRetiredServers(
  text: string | null,
  adapter: ClientAdapter,
): { text: string | null; removed: string[] } {
  const removed: string[] = [];
  if (adapter.kind === "toml") return { text, removed };
  let out = text;
  for (const key of retiredServerKeysFor(adapter.ids[0])) {
    if (out !== null && inspectJson(out, adapter, key).managed) {
      out = editJson(out, adapter, null, key);
      removed.push(key);
    }
  }
  return { text: out, removed };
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
