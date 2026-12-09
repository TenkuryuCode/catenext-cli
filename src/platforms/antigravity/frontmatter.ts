import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "../shared/serialize.js";
import type { PersonaItem } from "../types.js";
import type { AntigravityGlobalAgentFrontmatter } from "./global-discovery.js";

/** Default tools granted to Antigravity coding personas so they can read, edit, run shell commands, and message parent. */
export const ANTIGRAVITY_CODING_TOOLS = [
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
  "send_message",
] as const;

/** Minimum write & shell tools required on Antigravity coding persona stubs. */
export const ANTIGRAVITY_CODING_REQUIRED_TOOLS = [
  "write_file",
  "edit_file",
  "run_command",
] as const;

/** Default command execution policy for Antigravity coding personas. */
export const ANTIGRAVITY_CODING_COMMAND_EXECUTION_POLICY = "auto" as const;

/** Disallowed write/shell tools for read/verify-only Antigravity personas (architect, reviewer, scribe, docs). */
export const ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS = [
  "write_file",
  "edit_file",
  "run_command",
] as const;

function formatYamlList(key: string, items: readonly string[]): string {
  return `${key}: [${items.map((item) => yamlScalar(item)).join(", ")}]`;
}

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
  const disallowedSet = new Set(disallowedTools);

  if (persona) {
    const subagent = globalConfig?.subagent ?? true;
    const mainAgent = globalConfig?.mainAgent ?? false;
    const inheritMcp = globalConfig?.inheritMcp ?? true;

    const tools = (() => {
      if (readVerify) {
        if (!globalConfig?.tools?.length) return [];
        return globalConfig.tools.filter((tool) => !disallowedSet.has(tool));
      }
      if (globalConfig?.tools?.length) {
        return [...new Set(globalConfig.tools)];
      }
      return ANTIGRAVITY_CODING_TOOLS.filter((tool) => !disallowedSet.has(tool));
    })();

    const commandExecutionPolicy = readVerify
      ? globalConfig?.commandExecutionPolicy
      : (globalConfig?.commandExecutionPolicy ?? ANTIGRAVITY_CODING_COMMAND_EXECUTION_POLICY);

    return markdownFrontmatterLines(name, description, [
      `model: ${yamlScalar(model)}`,
      `subagent: ${subagent}`,
      `mainAgent: ${mainAgent}`,
      ...(tools.length ? [formatYamlList("tools", tools)] : []),
      `inheritMcp: ${inheritMcp}`,
      ...(commandExecutionPolicy
        ? [`commandExecutionPolicy: ${yamlScalar(commandExecutionPolicy)}`]
        : []),
      ...(disallowedTools.length ? [formatYamlList("disallowedTools", disallowedTools)] : []),
    ]);
  }

  return markdownFrontmatterLines(name, description, [
    `model: ${yamlScalar(model)}`,
    ...(globalConfig?.subagent !== undefined ? [`subagent: ${globalConfig.subagent}`] : []),
    ...(globalConfig?.mainAgent !== undefined ? [`mainAgent: ${globalConfig.mainAgent}`] : []),
    ...(globalConfig?.tools?.length ? [formatYamlList("tools", globalConfig.tools)] : []),
    ...(globalConfig?.inheritMcp !== undefined ? [`inheritMcp: ${globalConfig.inheritMcp}`] : []),
    ...(globalConfig?.commandExecutionPolicy
      ? [`commandExecutionPolicy: ${yamlScalar(globalConfig.commandExecutionPolicy)}`]
      : []),
    ...(disallowedTools.length ? [formatYamlList("disallowedTools", disallowedTools)] : []),
  ]);
}
