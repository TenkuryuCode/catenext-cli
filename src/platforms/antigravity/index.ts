import type { PlatformAdapter } from "../types.js";
import { buildAntigravityFrontmatter } from "./frontmatter.js";
import {
  ANTIGRAVITY_ENTRY_FILE,
  ANTIGRAVITY_LEGACY_SUBAGENT_DIRS,
  ANTIGRAVITY_MCP_CONFIG_PATH,
  ANTIGRAVITY_SUBAGENT_DIR,
} from "./paths.js";

export * from "./frontmatter.js";
export * from "./global-discovery.js";
export * from "./global-sync.js";
export * from "./paths.js";
export * from "./prompts.js";
export * from "./verify.js";

export const antigravityAdapter: PlatformAdapter = {
  id: "antigravity",
  label: "Antigravity",
  entryFile: ANTIGRAVITY_ENTRY_FILE,
  entryMeta: (agentsHref) => ({
    title: "Antigravity · Catenext entry",
    agentsNote: agentsHref
      ? `Custom agents (Markdown under native discovery): [\`.agents/agents/\`](${agentsHref}).`
      : "Custom agents: `.agents/agents/`.",
    syncHint: "`catenext sync --platform antigravity`",
  }),
  /** Antigravity discovers `.agents/agents/*.md` (native). */
  subagentDir: ANTIGRAVITY_SUBAGENT_DIR,
  /** Pre-v0.11 Antigravity path — still cleaned on remove/sync. */
  legacySubagentDirs: ANTIGRAVITY_LEGACY_SUBAGENT_DIRS,
  subagentExtension: "md",
  subagentFrontmatter: buildAntigravityFrontmatter,
  mcp: {
    // https://antigravity.google/docs/mcp
    resolveAdapters: async () => [
      {
        ids: ["antigravity"],
        label: "Antigravity",
        path: ANTIGRAVITY_MCP_CONFIG_PATH,
        kind: "json",
      },
    ],
  },
};
