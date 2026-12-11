import { join } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "./shared/serialize.js";
import type { PlatformAdapter } from "./types.js";

export const CURSOR_WORKSPACE_FOLDER = "$" + "{workspaceFolder}";

export const cursorAdapter: PlatformAdapter = {
  id: "cursor",
  label: "Cursor",
  entryFile: ".cursor/CATENEXT.md",
  entryMeta: (agentsHref) => ({
    title: "Cursor · Catenext entry",
    agentsNote: agentsHref
      ? `Subagents (Markdown, \`model: inherit\`): [\`.cursor/agents/\`](${agentsHref}).`
      : "Subagents: `.cursor/agents/`.",
    syncHint: "`catenext sync --platform cursor`",
  }),
  subagentDir: join(".cursor", "agents"),
  subagentExtension: "md",
  subagentFrontmatter: (name, description, persona) => {
    const { model } = resolveModel(persona?.platform_models?.cursor);
    const readVerify = Boolean(persona && isReadVerifyPersona(persona));
    return markdownFrontmatterLines(name, description, [
      `model: ${yamlScalar(model)}`,
      ...(readVerify ? ["readonly: true"] : []),
    ]);
  },
  mcp: {
    // https://cursor.com/docs/context/mcp
    resolveAdapters: async () => [
      {
        ids: ["cursor"],
        label: "Cursor",
        path: ".cursor/mcp.json",
        kind: "json",
        workspaceToken: CURSOR_WORKSPACE_FOLDER,
      },
    ],
  },
};
