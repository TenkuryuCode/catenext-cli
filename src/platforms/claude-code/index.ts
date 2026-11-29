import { join } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "../shared/serialize.js";
import type { PlatformAdapter } from "../types.js";
import { ORCHESTRATOR_DISALLOWED_TOOLS, personaDisallowedTools } from "./rules.js";

export * from "./rules.js";
export * from "./settings.js";
export * from "./settings-jsonc.js";
export * from "./settings-plan.js";

export const claudeCodeAdapter: PlatformAdapter = {
  id: "claude-code",
  label: "Claude Code",
  entryFile: "CLAUDE.md",
  entryMeta: (agentsHref) => ({
    title: "Claude Code · Catenext entry",
    agentsNote: agentsHref
      ? `Persona agents (Markdown): [\`.claude/agents/\`](${agentsHref}).`
      : "Persona agents: `.claude/agents/`.",
    syncHint: "`catenext sync --platform claude-code`",
  }),
  subagentDir: join(".claude", "agents"),
  subagentExtension: "md",
  subagentFrontmatter: (name, description, persona) => {
    const readVerify = Boolean(persona && isReadVerifyPersona(persona));
    const { model } = resolveModel(persona?.platform_models?.["claude-code"]);
    // Exact tool names only (ADR claude-permissions-adr v2 §3): never `Bash(...)` or a
    // server-wide `mcp__catenext` form, which would also prefix-hit `catenext-worker`.
    const denied = persona ? personaDisallowedTools(readVerify) : ORCHESTRATOR_DISALLOWED_TOOLS;
    return markdownFrontmatterLines(name, description, [
      // Always explicit (`inherit` when unset) so verify can tell new stubs from old ones.
      `model: ${yamlScalar(model)}`,
      `disallowedTools: ${denied.join(", ")}`,
    ]);
  },
  mcp: {
    // https://code.claude.com/docs/en/mcp
    resolveAdapters: async () => [
      { ids: ["claude-code"], label: "Claude Code", path: ".mcp.json", kind: "json" },
    ],
  },
  gitignorePatterns: [".claude/settings.local.json"],
};
