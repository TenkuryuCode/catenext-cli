import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "../shared/serialize.js";
import type { PersonaItem } from "../types.js";
import type { AntigravityGlobalAgentFrontmatter } from "./global-discovery.js";

/** Disallowed write tools for read/verify-only Antigravity personas (architect, reviewer, scribe, docs). */
export const ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS = ["write_file", "edit_file"] as const;

export function buildAntigravityFrontmatter(
  name: string,
  description: string,
  persona?: PersonaItem,
  globalConfig?: AntigravityGlobalAgentFrontmatter,
): string[] {
  const readVerify = Boolean(persona && isReadVerifyPersona(persona));
  const localModel = persona?.platform_models?.antigravity?.trim();
  const { model } = resolveModel(localModel || globalConfig?.model);

  const disallowedTools = (() => {
    const base = readVerify ? [...ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS] : [];
    const extra = globalConfig?.disallowedTools ?? [];
    if (!base.length && !extra.length) return [];
    return [...new Set([...base, ...extra])];
  })();

  if (persona) {
    const subagent = globalConfig?.subagent ?? true;
    const mainAgent = globalConfig?.mainAgent ?? false;
    return markdownFrontmatterLines(name, description, [
      `model: ${yamlScalar(model)}`,
      `subagent: ${subagent}`,
      `mainAgent: ${mainAgent}`,
      ...(disallowedTools.length
        ? [`disallowedTools: [${disallowedTools.map((tool) => yamlScalar(tool)).join(", ")}]`]
        : []),
    ]);
  }

  return markdownFrontmatterLines(name, description, [
    `model: ${yamlScalar(model)}`,
    ...(globalConfig?.subagent !== undefined ? [`subagent: ${globalConfig.subagent}`] : []),
    ...(globalConfig?.mainAgent !== undefined ? [`mainAgent: ${globalConfig.mainAgent}`] : []),
    ...(disallowedTools.length
      ? [`disallowedTools: [${disallowedTools.map((tool) => yamlScalar(tool)).join(", ")}]`]
      : []),
  ]);
}
