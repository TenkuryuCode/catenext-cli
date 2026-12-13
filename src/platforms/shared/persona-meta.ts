import type { PlatformId } from "@catenext/shared";
import type { PersonaItem } from "../types.js";

export function stackLine(stack: string[]): string {
  return stack.length ? stack.join(", ") : "(stack not set — update .catenext/config.yaml)";
}

export function isReviewerPersona(p: PersonaItem): boolean {
  const role = p.role.toLowerCase();
  const alias = p.alias.toLowerCase();
  return role === "reviewer" || alias === "reviewer";
}

/** Per-platform nickname (only rendered for platforms that pass their id). */
export function personaDisplayName(p: PersonaItem, platform?: PlatformId): string | undefined {
  if (!platform) return undefined;
  const name = p.platform_display_names?.[platform]?.trim();
  return name ? name : undefined;
}

/**
 * Stub description. With a nickname (Claude Code): `Catenext persona "be" (Sairi, role backend).
 * Use when asked "Sairi" or when the orchestrator delegates ...`.
 * Callers pass the result through `yamlScalar`/JSON quoting, so quotes/apostrophes are safe.
 */
export function personaDescription(p: PersonaItem, platform?: PlatformId): string {
  const nick = personaDisplayName(p, platform);
  if (!nick) {
    return `Catenext persona "${p.alias}" (role ${p.role}). Use when the orchestrator delegates a brief for ${p.alias}. Executes one brief, then reports.`;
  }
  return `Catenext persona "${p.alias}" (${nick}, role ${p.role}). Use when asked "${nick}" or when the orchestrator delegates a brief for ${p.alias}. Executes one brief, then reports.`;
}
