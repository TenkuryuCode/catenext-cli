import { McpConfigError } from "../../init/mcp-entry.js";
import { inspectJson } from "../../init/mcp-json.js";
import { readRepoFile } from "../../init/repo-files.js";
import type { ClientAdapter, PlatformAdapter } from "../types.js";
import { buildOpenCodeFrontmatter } from "./frontmatter.js";
import {
  OPENCODE_CONFIG_PATHS,
  OPENCODE_DEFAULT_CONFIG_PATH,
  OPENCODE_ENTRY_FILE,
  OPENCODE_SUBAGENT_DIR,
} from "./paths.js";

export * from "./frontmatter.js";
export * from "./global-discovery.js";
export * from "./paths.js";

export async function resolveOpenCodeMcpAdapters(root: string): Promise<ClientAdapter[]> {
  // https://opencode.ai/docs/config/ and https://opencode.ai/docs/mcp-servers/
  const existing: ClientAdapter[] = [];
  const withEntry: ClientAdapter[] = [];
  for (const path of OPENCODE_CONFIG_PATHS) {
    const source = await readRepoFile(root, path);
    if (source === null) continue;
    const adapter: ClientAdapter = {
      ids: ["opencode"],
      label: "OpenCode",
      path,
      kind: "opencode",
    };
    existing.push(adapter);
    try {
      if (inspectJson(source, adapter).count) withEntry.push(adapter);
    } catch (error) {
      if (!(error instanceof McpConfigError)) throw error;
      withEntry.push(adapter); // diagnostics must not silently skip malformed files
    }
  }
  return withEntry.length
    ? withEntry
    : [
        existing[0] ?? {
          ids: ["opencode"],
          label: "OpenCode",
          path: OPENCODE_DEFAULT_CONFIG_PATH,
          kind: "opencode",
        },
      ];
}

export const opencodeAdapter: PlatformAdapter = {
  id: "opencode",
  label: "OpenCode",
  entryFile: OPENCODE_ENTRY_FILE,
  entryMeta: (agentsHref) => ({
    title: "OpenCode · Catenext entry",
    agentsNote: agentsHref
      ? `Persona agents: [\`.opencode/agents/\`](${agentsHref}).`
      : "Persona agents: `.opencode/agents/`.",
    syncHint: "`catenext sync --platform opencode`",
  }),
  subagentDir: OPENCODE_SUBAGENT_DIR,
  subagentExtension: "md",
  subagentFrontmatter: buildOpenCodeFrontmatter,
  mcp: {
    resolveAdapters: resolveOpenCodeMcpAdapters,
  },
};
