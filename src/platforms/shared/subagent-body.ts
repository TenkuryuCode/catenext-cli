import type { PlatformId } from "@catenext/shared";
import { renderAntigravityPersonaBody } from "../antigravity/prompts.js";
import type { AgentRenderContext, PersonaItem } from "../types.js";
import { renderExecutionBody } from "./execution-body.js";

export { renderExecutionBody, SUBAGENT_REPORT_LINES } from "./execution-body.js";
export {
  isReviewerPersona,
  personaDescription,
  personaDisplayName,
  stackLine,
} from "./persona-meta.js";

/**
 * Shared English body for persona stubs (frontmatter / TOML wrap separately). Antigravity wraps
 * the same execution-only body in its own renderer.
 */
export function renderSubagentBody(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
  platform?: PlatformId,
): string {
  if (platform === "antigravity") return renderAntigravityPersonaBody(p, ctx);
  return renderExecutionBody(p, ctx, platform);
}
