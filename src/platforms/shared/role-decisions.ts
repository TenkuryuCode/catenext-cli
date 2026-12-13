import type { PersonaItem } from "../types.js";

/**
 * Role decision heuristics for persona stubs (push-context model).
 *
 * Each role gets a fixed decision frame: the default choice, how to resolve ambiguity, one
 * trade-off rule, and forbidden moves. Project-specific tuning stays in the persona's own rules
 * (`catenext persona set`), so no schema change is needed and every platform renders the same text.
 */
export type RoleDecisionKind =
  | "backend"
  | "frontend"
  | "mobile"
  | "testing"
  | "security"
  | "reviewer"
  | "docs"
  | "architect"
  | "devops"
  | "general";

export type RoleDecisions = {
  /** What to do when nothing in the brief says otherwise. */
  default: string;
  /** How to resolve an ambiguous requirement without guessing. */
  ambiguous: string;
  /** One trade-off axis: `A when …; B when …`. */
  tradeoff: string;
  /** Moves this role must never make. */
  never: string;
};

/** Maximum fix-and-rerun attempts after a failing VERIFY before replying ASK. */
export const MAX_VERIFY_RETRIES = 2;

const ROLE_MATCHERS: ReadonlyArray<readonly [RoleDecisionKind, readonly string[]]> = [
  ["reviewer", ["reviewer", "review"]],
  ["security", ["security", "sec", "appsec"]],
  ["docs", ["docs", "doc", "scribe", "writer", "technical-writer"]],
  ["architect", ["architect", "arch", "architecture"]],
  ["testing", ["testing", "tester", "test", "qa", "quality"]],
  ["mobile", ["android", "ios", "mobile", "flutter", "react-native"]],
  ["frontend", ["frontend", "fe", "web", "ui"]],
  ["backend", ["backend", "be", "api", "server", "database", "db"]],
  ["devops", ["devops", "dx", "infra", "platform", "sre", "ops"]],
];

const DECISIONS: Record<RoleDecisionKind, RoleDecisions> = {
  backend: {
    default: "keep public contracts, error codes, and transaction boundaries.",
    ambiguous: "fail fast with explicit validation; no silent fallback.",
    tradeoff: "optimize queries on hot paths or multi-row reads; keep rare paths simple.",
    never:
      "unrequested dependencies; breaking GRAPH_HINTS callers; schema changes without a migration.",
  },
  frontend: {
    default: "compose existing UI primitives, state patterns, and styles.",
    ambiguous: "keep behavior minimal, accessible, and consistent with nearby components.",
    tradeoff:
      "memoize or cancel for frequent updates, lists, or async work; render small local state directly.",
    never:
      "a parallel styling system; unrequested global styles; client-side API contract changes.",
  },
  mobile: {
    default: "follow the existing platform architecture, navigation, and resources.",
    ambiguous: "match current device behavior; keep shared contracts unchanged.",
    tradeoff:
      "move I/O, lists, or heavy rendering off the main thread; keep small UI state inline.",
    never: "raising minSdk, new permissions, or native dependencies unless asked.",
  },
  testing: {
    default: "a test that fails before the fix and passes after; reuse fixtures.",
    ambiguous: "test observable behavior, not internals; flag unclear expectations.",
    tradeoff:
      "unit tests for pure logic and edge cases; integration tests where a contract changed.",
    never: "weakening assertions or skipping tests to get green.",
  },
  security: {
    default: "deny by default; validate input at the boundary; authz stays server-side.",
    ambiguous: "pick the safer option and state the residual risk in NOTES.",
    tradeoff:
      "block exploitable issues (injection, auth bypass, secret exposure); note hardening as non-blocking.",
    never: "printing secrets; disabling checks to pass tests; unvetted dependencies.",
  },
  reviewer: {
    default:
      "flag concrete bugs, contract breaks, auth gaps, and missing error handling with path:line.",
    ambiguous: "do not block on style unless it breaks project rules or adds risk.",
    tradeoff:
      "request_changes for bugs, broken callers, security flaws, or unmet DONE WHEN; approve with notes otherwise.",
    never: "editing source or test files.",
  },
  docs: {
    default: "short, factual docs that match current code and recorded decisions.",
    ambiguous: "document what the code does now; list open questions in NOTES.",
    tradeoff: "update the existing section for small changes; add a section only for a new topic.",
    never: "code edits; secrets or code dumps; rewriting handoff history.",
  },
  architect: {
    default: "extend existing boundaries and contracts before adding new ones.",
    ambiguous: "write two options with trade-offs and recommend one.",
    tradeoff: "favor fewer moving parts unless the brief names a scale or isolation need.",
    never: "code edits; designs needing unrequested infrastructure.",
  },
  devops: {
    default: "reproducible builds: pin versions; reuse existing scripts and CI conventions.",
    ambiguous: "make changes additive and reversible; keep current pipelines working.",
    tradeoff: "automate repeated or error-prone steps; document one-off steps.",
    never: "production credentials or deploy targets; disabling CI checks; force-push.",
  },
  general: {
    default: "follow existing patterns in FILES with the smallest correct diff.",
    ambiguous: "prefer backward compatibility and a minimal diff over speculative refactors.",
    tradeoff: "correctness, then readability; optimize only on a hot path named in the brief.",
    never: "unrequested dependencies; unlisted edits outside FILES.",
  },
};

/** Classify a persona by role first, then alias (e.g. role `qa`, alias `be`). */
export function roleDecisionKind(p: Pick<PersonaItem, "role" | "alias">): RoleDecisionKind {
  const role = p.role.trim().toLowerCase();
  const alias = p.alias.trim().toLowerCase();
  for (const key of [role, alias]) {
    for (const [kind, names] of ROLE_MATCHERS) if (names.includes(key)) return kind;
  }
  return "general";
}

export function roleDecisions(p: Pick<PersonaItem, "role" | "alias">): RoleDecisions {
  return DECISIONS[roleDecisionKind(p)];
}
