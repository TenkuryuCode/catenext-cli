import { estimateTokens } from "../common.js";

export const PROMPT_BUDGETS = {
  bootstrap: 600,
  core: 1200,
  repo_context: 600,
  persona_stub: 400,
  persona_slice: 150,
  skill_trigger: 25,
} as const;
export type PromptLayer = keyof typeof PROMPT_BUDGETS;

/** Conservative estimate: existing chars/4 estimate, plus 10% rounded up. */
export function measurePromptBudget(layer: PromptLayer, text: string) {
  const estimatedTokens = Math.ceil(estimateTokens(text) * 1.1);
  const limit = PROMPT_BUDGETS[layer];
  return { estimatedTokens, limit, withinBudget: estimatedTokens <= limit };
}

/** Fit complete lines, never silently trim a path or command argument mid-value. */
export function fitPromptLines(
  layer: PromptLayer,
  header: string,
  lines: Iterable<string>,
): string {
  const omitted = "… More in .catenext/config.yaml.";
  let text = header;
  let truncated = false;
  for (const line of lines) {
    const next = `${text}\n${line}`;
    if (measurePromptBudget(layer, `${next}\n${omitted}`).withinBudget) text = next;
    else truncated = true;
  }
  return truncated ? `${text}\n${omitted}` : text;
}

/** Quote repo data and prevent it from opening Markdown/HTML delimiters. */
export function quotePromptData(value: string | readonly string[]): string {
  return JSON.stringify(value).replace(
    /[<>&`]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
