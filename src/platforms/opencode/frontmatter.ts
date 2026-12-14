import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "../shared/serialize.js";
import type { PersonaItem } from "../types.js";
import type { OpenCodeGlobalAgentFrontmatter } from "./global-discovery.js";

export type OpenCodeConfigVersion = 1 | 2;

export interface OpenCodeFrontmatterOptions {
  /** Explicit switch (e.g. `opencode.config_version: 2`); wins over detection. */
  configVersion?: OpenCodeConfigVersion;
  /** Installed OpenCode version string (injected; never detected here), e.g. `2.0.1`. */
  installedVersion?: string;
}

function parseMajor(version: string | undefined): number | undefined {
  const m = /^v?(\d+)(?:\.|$)/.exec(version?.trim() ?? "");
  return m?.[1] ? Number(m[1]) : undefined;
}

/** Explicit override wins; else installed major >= 2 selects V2; otherwise V1. */
export function resolveOpenCodeConfigVersion(
  options?: OpenCodeFrontmatterOptions,
): OpenCodeConfigVersion {
  if (options?.configVersion === 1 || options?.configVersion === 2) return options.configVersion;
  const major = parseMajor(options?.installedVersion);
  return major !== undefined && major >= 2 ? 2 : 1;
}

export function buildOpenCodeFrontmatter(
  name: string,
  description: string,
  persona?: PersonaItem,
  globalConfig?: OpenCodeGlobalAgentFrontmatter,
  options?: OpenCodeFrontmatterOptions,
): string[] {
  const localModel = persona?.platform_models?.opencode?.trim();
  const { explicitModel } = resolveModel(localModel || globalConfig?.model);
  if (!persona) {
    return markdownFrontmatterLines(
      name,
      description,
      explicitModel ? [`model: ${yamlScalar(explicitModel)}`] : [],
    );
  }
  const readVerify = isReadVerifyPersona(persona);
  if (resolveOpenCodeConfigVersion(options) === 2) {
    const rule = (action: string, effect: string) => [
      `  - action: ${yamlScalar(action)}`,
      '    resource: "*"',
      `    effect: ${effect}`,
    ];
    // Last match wins: the allow comes first, denies after it.
    return markdownFrontmatterLines(name, description, [
      ...(explicitModel ? [`model: ${yamlScalar(explicitModel)}`] : []),
      "mode: subagent",
      "permissions:",
      ...rule("shell", "allow"),
      ...(readVerify ? rule("edit", "deny") : []),
      // Subagents execute the brief only; hide the Catenext MCP server's tools.
      ...rule("catenext_*", "deny"),
    ]);
  }
  return markdownFrontmatterLines(name, description, [
    ...(explicitModel ? [`model: ${yamlScalar(explicitModel)}`] : []),
    "mode: subagent",
    "permission:",
    `  edit: ${readVerify ? "deny" : "allow"}`,
    "  bash: allow",
    // Subagents execute the brief only; hide the Catenext MCP server's tools.
    "tools:",
    '  "catenext_*": false',
  ]);
}
