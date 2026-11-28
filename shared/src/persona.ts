import type { Persona } from "./mcp-tools.js";

export type PersonaIdentity = Pick<Persona, "alias" | "role">;
export type PersonaPermission = "read/verify" | "write";

const READ_VERIFY_IDENTIFIERS = new Set(["reviewer", "scribe", "docs", "architect"]);

/**
 * Returns true when a persona is restricted to read/verify (read-only) capabilities.
 * Covers reviewer, scribe, docs, and architect by either role or alias.
 */
export function isReadVerifyPersona(persona: PersonaIdentity): boolean {
  const role = persona.role.trim().toLowerCase();
  const alias = persona.alias.trim().toLowerCase();
  return READ_VERIFY_IDENTIFIERS.has(role) || READ_VERIFY_IDENTIFIERS.has(alias);
}

/**
 * Returns the capability classification ("read/verify" or "write") for a persona.
 */
export function getPersonaPermission(persona: PersonaIdentity): PersonaPermission {
  return isReadVerifyPersona(persona) ? "read/verify" : "write";
}
