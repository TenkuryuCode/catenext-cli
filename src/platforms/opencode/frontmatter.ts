import { isReadVerifyPersona } from "@catenext/shared";
import { markdownFrontmatterLines, resolveModel, yamlScalar } from "../shared/serialize.js";
import type { PersonaItem } from "../types.js";
import type { OpenCodeGlobalAgentFrontmatter } from "./global-discovery.js";

export function buildOpenCodeFrontmatter(
  name: string,
  description: string,
  persona?: PersonaItem,
  globalConfig?: OpenCodeGlobalAgentFrontmatter,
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
  return markdownFrontmatterLines(name, description, [
    ...(explicitModel ? [`model: ${yamlScalar(explicitModel)}`] : []),
    "mode: subagent",
    "permission:",
    `  edit: ${readVerify ? "deny" : "allow"}`,
    ...(readVerify ? ["  bash: deny"] : []),
  ]);
}
