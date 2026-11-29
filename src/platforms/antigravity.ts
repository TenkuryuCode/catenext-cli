import { join } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "./shared/serialize.js";
import type { PlatformAdapter } from "./types.js";

export const antigravityAdapter: PlatformAdapter = {
  id: "antigravity",
  label: "Antigravity",
  entryFile: ".agents/CATENEXT.md",
  entryMeta: (agentsHref) => ({
    title: "Antigravity · Catenext entry",
    agentsNote: agentsHref
      ? `Custom agents (Markdown under native discovery): [\`.agents/agents/\`](${agentsHref}).`
      : "Custom agents: `.agents/agents/`.",
    syncHint: "`catenext sync --platform antigravity`",
  }),
  /** Antigravity discovers `.agents/agents/*.md` (native). */
  subagentDir: join(".agents", "agents"),
  /** Pre-v0.11 Antigravity path — still cleaned on remove/sync. */
  legacySubagentDirs: [join(".agents", "catenext")],
  subagentExtension: "md",
  subagentFrontmatter: (name, description, persona) => {
    const readVerify = Boolean(persona && isReadVerifyPersona(persona));
    const { model } = resolveModel(persona?.platform_models?.antigravity);
    return markdownFrontmatterLines(name, description, [
      `model: ${yamlScalar(model)}`,
      ...(persona
        ? [
            "subagent: true",
            "mainAgent: false",
            ...(readVerify ? ["disallowedTools: [write_file, edit_file]"] : []),
          ]
        : []),
    ]);
  },
  mcp: {
    // https://antigravity.google/docs/mcp
    resolveAdapters: async () => [
      { ids: ["antigravity"], label: "Antigravity", path: ".agents/mcp_config.json", kind: "json" },
    ],
  },
};
