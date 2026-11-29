import { join } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import { McpConfigError } from "../init/mcp-entry.js";
import { inspectJson } from "../init/mcp-json.js";
import { readRepoFile } from "../init/repo-files.js";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "./shared/serialize.js";
import type { ClientAdapter, PlatformAdapter } from "./types.js";

const OPENCODE_CONFIG_PATHS = [
  ".opencode/opencode.jsonc",
  ".opencode/opencode.json",
  "opencode.jsonc",
  "opencode.json",
] as const;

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
          path: "opencode.jsonc",
          kind: "opencode",
        },
      ];
}

export const opencodeAdapter: PlatformAdapter = {
  id: "opencode",
  label: "OpenCode",
  entryFile: ".opencode/CATENEXT.md",
  entryMeta: (agentsHref) => ({
    title: "OpenCode · Catenext entry",
    agentsNote: agentsHref
      ? `Persona agents: [\`.opencode/agents/\`](${agentsHref}).`
      : "Persona agents: `.opencode/agents/`.",
    syncHint: "`catenext sync --platform opencode`",
  }),
  subagentDir: join(".opencode", "agents"),
  subagentExtension: "md",
  subagentFrontmatter: (name, description, persona) => {
    if (!persona) return markdownFrontmatterLines(name, description);
    const readVerify = isReadVerifyPersona(persona);
    const { explicitModel } = resolveModel(persona.platform_models?.opencode);
    return markdownFrontmatterLines(name, description, [
      ...(explicitModel ? [`model: ${yamlScalar(explicitModel)}`] : []),
      "mode: subagent",
      "permission:",
      `  edit: ${readVerify ? "deny" : "allow"}`,
    ]);
  },
  mcp: {
    resolveAdapters: resolveOpenCodeMcpAdapters,
  },
};
