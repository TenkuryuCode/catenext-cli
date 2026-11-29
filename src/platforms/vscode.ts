import { join } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "./shared/serialize.js";
import type { PlatformAdapter } from "./types.js";

export const vscodeAdapter: PlatformAdapter = {
  id: "vscode",
  label: "VS Code",
  entryFile: ".vscode/CATENEXT.md",
  entryMeta: (agentsHref) => ({
    title: "VS Code · Catenext entry",
    agentsNote: agentsHref
      ? `Custom agents (Copilot harness): [\`.github/agents/\`](${agentsHref}). MCP: \`.vscode/mcp.json\`.`
      : "Custom agents: `.github/agents/`. MCP: `.vscode/mcp.json`.",
    syncHint: "`catenext sync --platform vscode`",
  }),
  /** VS Code Copilot harness discovers workspace agents under `.github/agents/`. */
  subagentDir: join(".github", "agents"),
  subagentExtension: "md",
  subagentFrontmatter: (name, description, persona) => {
    if (!persona) return markdownFrontmatterLines(name, description);
    const readVerify = isReadVerifyPersona(persona);
    const { explicitModel } = resolveModel(persona.platform_models?.vscode);
    return markdownFrontmatterLines(name, description, [
      ...(explicitModel ? [`model: ${yamlScalar(explicitModel)}`] : []),
      readVerify
        ? "tools: ['search', 'fetch', 'usages']"
        : "tools: ['edit', 'search', 'runCommands', 'fetch', 'usages']",
    ]);
  },
  mcp: {
    // VS Code editor-managed workspace configuration (Local harness).
    // https://code.visualstudio.com/docs/agents/reference/mcp-configuration
    resolveAdapters: async () => [
      {
        ids: ["vscode"],
        label: "VS Code",
        path: ".vscode/mcp.json",
        kind: "json",
        vscode: true,
      },
    ],
  },
};
