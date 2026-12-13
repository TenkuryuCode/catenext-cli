import { renderLayerRulesMarkdown, type StackLayerSpec } from "./clean-code-baseline.js";
import { removeMarkedSection, upsertMarkedSection } from "./marked-section.js";

export * from "../platforms/claude-code/rules.js";

export const CLAUDE_MD = "CLAUDE.md";
export const CLAUDE_LAYER_RULES_START = "<!-- catenext:layer-rules:start -->";
export const CLAUDE_LAYER_RULES_END = "<!-- catenext:layer-rules:end -->";

/** Render stack-specific clean-code layering rules block for `CLAUDE.md`. */
export function renderClaudeLayerRulesBlock(specs: readonly StackLayerSpec[]): string {
  return [CLAUDE_LAYER_RULES_START, renderLayerRulesMarkdown(specs), CLAUDE_LAYER_RULES_END].join(
    "\n",
  );
}

/** Upsert stack-specific clean-code layering rules into `CLAUDE.md` idempotently. */
export function upsertClaudeLayerRules(
  source: string | null,
  specs: readonly StackLayerSpec[],
): string {
  return upsertMarkedSection(
    source,
    CLAUDE_LAYER_RULES_START,
    CLAUDE_LAYER_RULES_END,
    renderClaudeLayerRulesBlock(specs),
    "# CLAUDE.md",
  );
}

/** Remove the managed layering-rules block from `CLAUDE.md`. */
export function removeClaudeLayerRules(source: string): string | null {
  return removeMarkedSection(
    source,
    CLAUDE_LAYER_RULES_START,
    CLAUDE_LAYER_RULES_END,
    "# CLAUDE.md",
  );
}
