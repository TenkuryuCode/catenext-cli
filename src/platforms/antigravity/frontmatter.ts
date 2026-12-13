import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "../shared/serialize.js";
import type { PersonaItem } from "../types.js";
import type { AntigravityGlobalAgentFrontmatter } from "./global-discovery.js";

/** Default tools granted to Antigravity orchestrator so it can inspect files, run commands, and delegate to subagents natively. */
export const ANTIGRAVITY_ORCHESTRATOR_TOOLS = [
  "read_file",
  "run_command",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "manage_task",
  "ask_question",
  "search_web",
] as const;

/** Minimum delegation & inspection tools required on Antigravity orchestrator stubs. */
export const ANTIGRAVITY_ORCHESTRATOR_REQUIRED_TOOLS = [
  "read_file",
  "run_command",
  "invoke_subagent",
  "send_message",
] as const;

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
export const ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS = ["write_file", "edit_file"] as const;

/** Default tools for read/verify Antigravity personas: inspect files and run VERIFY, no edits. */
export const ANTIGRAVITY_READ_VERIFY_TOOLS = ["read_file", "run_command", "send_message"] as const;

/** Command policy for read/verify personas (documented default, sandboxed). */
export const ANTIGRAVITY_READ_VERIFY_COMMAND_EXECUTION_POLICY = "sandbox" as const;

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
    // Subagents never call Catenext: no inherited MCP servers unless the global agent opts in.
    const inheritMcp = globalConfig?.inheritMcp ?? false;

    const tools = (() => {
      if (readVerify) {
        const base = globalConfig?.tools?.length
          ? globalConfig.tools
          : ANTIGRAVITY_READ_VERIFY_TOOLS;
        return base.filter((tool) => !disallowedSet.has(tool));
      }
      if (globalConfig?.tools?.length) {
        return [...new Set([...globalConfig.tools, ...ANTIGRAVITY_CODING_REQUIRED_TOOLS])].filter(
          (tool) => !disallowedSet.has(tool),
        );
      }
      return ANTIGRAVITY_CODING_TOOLS.filter((tool) => !disallowedSet.has(tool));
    })();

    const commandExecutionPolicy =
      globalConfig?.commandExecutionPolicy ??
      (readVerify
        ? ANTIGRAVITY_READ_VERIFY_COMMAND_EXECUTION_POLICY
        : ANTIGRAVITY_CODING_COMMAND_EXECUTION_POLICY);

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

  const subagent = globalConfig?.subagent ?? false;
  const mainAgent = globalConfig?.mainAgent ?? true;
  const inheritMcp = globalConfig?.inheritMcp ?? true;

  const tools = (() => {
    if (globalConfig?.tools?.length) {
      return [
        ...new Set([...globalConfig.tools, ...ANTIGRAVITY_ORCHESTRATOR_REQUIRED_TOOLS]),
      ].filter((tool) => !disallowedSet.has(tool));
    }
    return ANTIGRAVITY_ORCHESTRATOR_TOOLS.filter((tool) => !disallowedSet.has(tool));
  })();

  return markdownFrontmatterLines(name, description, [
    `model: ${yamlScalar(model)}`,
    `subagent: ${subagent}`,
    `mainAgent: ${mainAgent}`,
    ...(tools.length ? [formatYamlList("tools", tools)] : []),
    `inheritMcp: ${inheritMcp}`,
    ...(globalConfig?.commandExecutionPolicy
      ? [`commandExecutionPolicy: ${yamlScalar(globalConfig.commandExecutionPolicy)}`]
      : []),
    ...(disallowedTools.length ? [formatYamlList("disallowedTools", disallowedTools)] : []),
  ]);
}
