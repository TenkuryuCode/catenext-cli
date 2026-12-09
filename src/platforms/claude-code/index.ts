import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "../shared/serialize.js";
import type { PersonaItem, PlatformAdapter } from "../types.js";
import type { ClaudeGlobalAgentFrontmatter } from "./global-discovery.js";
import { CLAUDE_ENTRY_FILE, CLAUDE_MCP_CONFIG_PATH, CLAUDE_SUBAGENT_DIR } from "./paths.js";
import { ORCHESTRATOR_DISALLOWED_TOOLS, personaDisallowedTools } from "./rules.js";

export * from "./global-discovery.js";
export * from "./paths.js";
export * from "./rules.js";
export * from "./settings.js";
export * from "./settings-jsonc.js";
export * from "./settings-plan.js";

export function buildClaudeCodeFrontmatter(
  name: string,
  description: string,
  persona?: PersonaItem,
  globalConfig?: ClaudeGlobalAgentFrontmatter,
): string[] {
  const readVerify = Boolean(persona && isReadVerifyPersona(persona));
  const localModel = persona?.platform_models?.["claude-code"]?.trim();
  const { model } = resolveModel(localModel || globalConfig?.model);
  // Exact tool names only (ADR claude-permissions-adr v2 §3): never `Bash(...)` or a
  // server-wide `mcp__catenext` form, which would also prefix-hit `catenext-worker`.
  const denied = persona ? personaDisallowedTools(readVerify) : ORCHESTRATOR_DISALLOWED_TOOLS;
  return markdownFrontmatterLines(name, description, [
    // Always explicit (`inherit` when unset) so verify can tell new stubs from old ones.
    `model: ${yamlScalar(model)}`,
    `disallowedTools: ${denied.join(", ")}`,
  ]);
}

export const claudeCodeAdapter: PlatformAdapter = {
  id: "claude-code",
  label: "Claude Code",
  entryFile: CLAUDE_ENTRY_FILE,
  entryMeta: (agentsHref) => ({
    title: "Claude Code · Catenext entry",
    agentsNote: agentsHref
      ? `Persona agents (Markdown): [\`.claude/agents/\`](${agentsHref}).`
      : "Persona agents: `.claude/agents/`.",
    syncHint: "`catenext sync --platform claude-code`",
  }),
  subagentDir: CLAUDE_SUBAGENT_DIR,
  subagentExtension: "md",
  subagentFrontmatter: (name, description, persona) =>
    buildClaudeCodeFrontmatter(name, description, persona),
  mcp: {
    // https://code.claude.com/docs/en/mcp
    resolveAdapters: async () => [
      { ids: ["claude-code"], label: "Claude Code", path: CLAUDE_MCP_CONFIG_PATH, kind: "json" },
    ],
  },
  gitignorePatterns: [".claude/settings.local.json"],
};
