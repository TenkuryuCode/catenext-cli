import type { ProjectLayout } from "@catenext/shared";
import type { LocalProject } from "../core/state.js";
import type { ProjectTarget } from "./answers.js";

export type PersonaSeedMode = "matched" | "all" | "minimal" | "none";

export type StackPersonaOptions = {
  stack?: readonly string[];
  targets?: readonly ProjectTarget[];
  layout?: ProjectLayout;
  includeQa?: boolean;
};

/** Catalog of personas available to seed (English rules for agents). */
export const DEFAULT_PERSONAS: LocalProject["personas"] = [
  {
    alias: "be",
    role: "backend",
    repos: [],
    rules: [
      "Own API, services, data layer, and migrations.",
      "Write tests for behavior you change.",
      "Do not edit frontend UI or mobile app code unless the task explicitly requires a shared contract.",
    ],
  },
  {
    alias: "fe",
    role: "frontend",
    repos: [],
    rules: [
      "Own web UI, client state, and accessibility of interactive surfaces.",
      "Prefer existing design tokens and components.",
      "Do not change backend schemas without a BE task dependency.",
    ],
  },
  {
    alias: "tester",
    role: "testing",
    repos: [],
    rules: [
      "Own automated tests, fixtures, and regression coverage.",
      "Prefer failing tests that reproduce the bug before fixes.",
      "Do not ship product features; file blockers when requirements are ambiguous.",
    ],
  },
  {
    alias: "android",
    role: "android",
    repos: [],
    rules: [
      "Own Android app code, Gradle modules, and device-specific behavior.",
      "Keep shared contracts in sync with BE/FE tasks.",
    ],
  },
  {
    alias: "security",
    role: "security",
    repos: [],
    rules: [
      "Review auth, secrets handling, input validation, and dependency risk.",
      "Never print secrets into handoffs or documents.",
      "Request revision when security requirements are unmet.",
    ],
  },
  {
    alias: "reviewer",
    role: "reviewer",
    repos: [],
    rules: [
      "Review handoffs and PRs for correctness, scope, and test evidence.",
      "Use request_revision with specific feedback; do not rewrite the task as a new item.",
    ],
  },
  {
    alias: "scribe",
    role: "docs",
    repos: [],
    rules: [
      "Audit project docs (`sync-board`, `blueprint`, `docs_index`, decisions) for accuracy and brevity.",
      "Draft `CHANGELOG.md` `## [Unreleased]` bullets in `REPORT` for finished work.",
      "No `catenext`/MCP calls; put proposed doc edits in `REPORT` so the orchestrator applies them.",
      "Load `docs-hygiene` for big passes; docs only — no code edits, secrets, or dumps.",
    ],
  },
];

/** Return a fresh copy of the built-in `scribe` docs-steward persona. */
export function scribePersona(): LocalProject["personas"][number] {
  const found = DEFAULT_PERSONAS.find((persona) => persona.alias === "scribe");
  if (!found) throw new Error("Missing built-in scribe persona in DEFAULT_PERSONAS");
  return { ...found, rules: [...found.rules], repos: [...found.repos] };
}

/** Ensure the mandatory `scribe` docs-steward persona exists (returns true when added). */
export function ensureScribePersona(personas: LocalProject["personas"]): boolean {
  if (personas.some((persona) => persona.alias === "scribe")) return false;
  personas.push(scribePersona());
  return true;
}

const FRONTEND_STACK = new Set(["react", "vue", "svelte", "nextjs"]);
const BACKEND_STACK = new Set([
  "hono",
  "express",
  "nestjs",
  "go",
  "php",
  "laravel",
  "python",
  "rust",
  "drizzle",
  "prisma",
]);

const STACK_FRONTEND_TAGS = new Set([
  ...FRONTEND_STACK,
  "next.js",
  "astro",
  "solid",
  "angular",
  "vite",
  "tailwind",
  "tailwindcss",
  "chrome-extension",
  "web-extension",
  "wxt",
  "plasmo",
]);

const STACK_BACKEND_TAGS = new Set([
  ...BACKEND_STACK,
  "fastify",
  "koa",
  "elysia",
  "gin",
  "fiber",
  "fastapi",
  "django",
  "flask",
  "axum",
  "actix",
  "typeorm",
  "postgres",
  "postgresql",
  "mysql",
  "sqlite",
  "sql",
]);

const STACK_MOBILE_TAGS = new Set([
  "android",
  "kotlin",
  "jetpack-compose",
  "compose",
  "react-native",
  "expo",
  "flutter",
  "dart",
  "ios",
  "swift",
  "capacitor",
  "ionic",
]);

function matchedStackTags(tags: ReadonlySet<string>, catalog: ReadonlySet<string>): string[] {
  return [...catalog].filter((tag) => tags.has(tag));
}

function layoutBoundaryRule(
  alias: "backend-dev" | "frontend-dev" | "mobile-dev" | "qa",
  layout?: ProjectLayout,
): string {
  if (layout === "monorepo") {
    switch (alias) {
      case "backend-dev":
        return "Keep shared API contracts and validation schemas in packages/shared; never import frontend or mobile UI packages.";
      case "frontend-dev":
        return "Consume shared types and contracts from packages/shared; never change backend schemas without a backend-dev task dependency.";
      case "mobile-dev":
        return "Reuse shared contracts from packages/shared and keep mobile-only dependencies isolated in apps/mobile.";
      case "qa":
        return "Verify cross-package contracts in packages/shared and run path-scoped test suites across affected workspace apps.";
    }
  }
  if (layout === "polyrepo") {
    switch (alias) {
      case "backend-dev":
        return "Publish versioned API contracts (OpenAPI/resource schemas) for consumer repos and coordinate breaking changes on sync-board.";
      case "frontend-dev":
        return "Consume versioned API contracts from the backend repo and report contract mismatches via sync-board.";
      case "mobile-dev":
        return "Sync against versioned API contracts from the backend repo and log contract gaps on sync-board.";
      case "qa":
        return "Verify API contract compatibility across separate repositories and record regressions on sync-board.";
    }
  }
  switch (alias) {
    case "backend-dev":
      return "Do not edit frontend UI or mobile app code unless a shared contract task explicitly requires it.";
    case "frontend-dev":
      return "Do not change backend schemas or API contracts without a backend-dev task dependency.";
    case "mobile-dev":
      return "Keep shared API contracts in sync with backend-dev tasks and avoid touching web-only UI code.";
    case "qa":
      return "Verify edge cases, error paths, and contract boundaries across changed modules.";
  }
}

/**
 * Generate stack- and layout-aware personas (`backend-dev`, `frontend-dev`, `mobile-dev`, `qa`)
 * with clean-code rules, omitting any unused default catalog personas.
 */
export function generateStackPersonas(options: StackPersonaOptions = {}): LocalProject["personas"] {
  const tags = new Set(
    (options.stack ?? []).map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0),
  );
  const targets = new Set(options.targets ?? []);
  const frontendTags = matchedStackTags(tags, STACK_FRONTEND_TAGS);
  const backendTags = matchedStackTags(tags, STACK_BACKEND_TAGS);
  const mobileTags = matchedStackTags(tags, STACK_MOBILE_TAGS);

  const needsFrontend = targets.has("web") || targets.has("extension") || frontendTags.length > 0;
  let needsBackend = targets.has("api") || backendTags.length > 0;
  const needsMobile = targets.has("apk") || mobileTags.length > 0;

  if (!needsFrontend && !needsBackend && !needsMobile && targets.size === 0) {
    if (tags.has("node") || tags.has("typescript")) {
      needsBackend = true;
    }
  }

  const fallbackBoth = !needsFrontend && !needsBackend && !needsMobile;
  const includeBackend = needsBackend || fallbackBoth;
  const includeFrontend = needsFrontend || fallbackBoth;
  const includeMobile = needsMobile;
  const includeQa = options.includeQa !== false;

  const personas: LocalProject["personas"] = [];

  if (includeBackend) {
    personas.push({
      alias: "backend-dev",
      role: "backend",
      repos: [],
      rules: [
        "Own API endpoints, domain services, data layer, and database migrations.",
        "Keep handlers thin: validate inputs at the boundary and isolate business logic in small, single-purpose services.",
        "Avoid duplicated queries or domain rules; extract shared helpers and return explicit typed errors.",
        "Write automated unit and integration tests for every behavior or contract change.",
        ...(backendTags.length > 0
          ? [
              `Follow ${backendTags.join(", ")} idioms, strict schema validation, and parameterized queries.`,
            ]
          : []),
        layoutBoundaryRule("backend-dev", options.layout),
      ],
    });
  }

  if (includeFrontend) {
    personas.push({
      alias: "frontend-dev",
      role: "frontend",
      repos: [],
      rules: [
        "Own web/extension UI components, client state, routing, and accessibility.",
        "Keep components small and composable; separate presentation from data-fetching and state logic.",
        "Reuse existing design tokens and shared UI primitives instead of duplicating styles or utilities.",
        "Handle loading, empty, and error states explicitly and verify interactive accessibility.",
        ...(frontendTags.length > 0
          ? [
              `Follow ${frontendTags.join(", ")} conventions and strict TypeScript/component boundaries.`,
            ]
          : []),
        layoutBoundaryRule("frontend-dev", options.layout),
      ],
    });
  }

  if (includeMobile) {
    personas.push({
      alias: "mobile-dev",
      role: "android",
      repos: [],
      rules: [
        "Own mobile app screens, navigation, native/device integrations, and offline/lifecycle handling.",
        "Separate UI screens from state management, platform bridges, and API client logic.",
        "Keep modules focused and avoid duplicating platform helpers or navigation boilerplate.",
        "Test critical user flows, offline/error states, and device lifecycle transitions.",
        ...(mobileTags.length > 0
          ? [`Follow ${mobileTags.join(", ")} architecture patterns and permission hygiene.`]
          : []),
        layoutBoundaryRule("mobile-dev", options.layout),
      ],
    });
  }

  if (includeQa) {
    personas.push({
      alias: "qa",
      role: "qa",
      repos: [],
      rules: [
        "Own automated test suites, fixtures, contract verification, and regression coverage.",
        "Write deterministic, isolated tests with clear arrange-act-assert structure and no shared mutable state.",
        "Reproduce bugs with a failing test before verifying fixes; avoid flaky sleeps or brittle selectors.",
        "Keep test helpers local and minimal while covering edge cases and error paths.",
        layoutBoundaryRule("qa", options.layout),
      ],
    });
  }

  return personas;
}

/** Pick persona aliases that fit this checkout's stack (always includes reviewer and scribe). */
export function recommendPersonaAliases(stack: string[]): string[] {
  const tags = new Set(stack.map((s) => s.toLowerCase()));
  const aliases = new Set<string>(["reviewer", "scribe"]);

  const wantsFe = [...FRONTEND_STACK].some((t) => tags.has(t));
  const wantsBe = [...BACKEND_STACK].some((t) => tags.has(t));
  const wantsAndroid = tags.has("android") || tags.has("kotlin");

  if (wantsFe) aliases.add("fe");
  if (wantsBe) aliases.add("be");
  if (wantsAndroid) aliases.add("android");

  // Node/TS without clear FE/BE markers → assume API-capable backend.
  if (!wantsFe && !wantsBe && !wantsAndroid && (tags.has("node") || tags.has("typescript"))) {
    aliases.add("be");
  }

  // Empty / unknown repo → small delivery pair + reviewer + scribe; user can add more later.
  if (!aliases.has("be") && !aliases.has("fe") && !aliases.has("android")) {
    aliases.add("be");
    aliases.add("fe");
  }

  const order = DEFAULT_PERSONAS.map((p) => p.alias);
  return order.filter((alias) => aliases.has(alias));
}

export function personasForSeed(
  mode: PersonaSeedMode,
  stack: string[] = [],
): LocalProject["personas"] {
  if (mode === "none") return [];
  const aliases =
    mode === "all"
      ? DEFAULT_PERSONAS.map((p) => p.alias)
      : mode === "minimal"
        ? ["be", "fe", "reviewer", "scribe"]
        : recommendPersonaAliases(stack);
  return DEFAULT_PERSONAS.filter((persona) => aliases.includes(persona.alias)).map((persona) => ({
    ...persona,
    rules: [...persona.rules],
    repos: [...persona.repos],
  }));
}

/** Aliases already in the project that are not part of the built-in catalog. */
export function customPersonaAliases(existing: readonly { alias: string }[]): string[] {
  const catalog = new Set(DEFAULT_PERSONAS.map((p) => p.alias));
  return existing.map((p) => p.alias).filter((alias) => !catalog.has(alias));
}

/**
 * Personas `init --reconfigure personas` may add: merge, never overwrite.
 * A project with its own (non-catalog) personas gets no catalog defaults unless the
 * answers explicitly ask for the full catalog (`persona_seed: all`).
 */
export function reconfigurePersonaAdditions(
  mode: PersonaSeedMode,
  stack: string[],
  existing: readonly { alias: string }[],
): LocalProject["personas"] {
  if (mode !== "all" && customPersonaAliases(existing).length > 0) return [];
  const have = new Set(existing.map((p) => p.alias));
  return personasForSeed(mode, stack).filter((p) => !have.has(p.alias));
}

export const DEFAULT_PERMISSIONS: LocalProject["permissions"] = [
  { action: "approve_plan", principal: "human" },
  { action: "edit_setup", principal: "human" },
  { action: "edit_setup", principal: "orchestrator" },
  { action: "manage_roots", principal: "human" },
  { action: "manage_roots", principal: "orchestrator" },
  { action: "upsert_persona", principal: "human" },
  { action: "upsert_persona", principal: "orchestrator" },
];

const iso = () => new Date().toISOString();

export function starterDocuments(
  updatedBy = "catenext-init",
  seededAliases: string[] = [],
): LocalProject["documents"] {
  const at = iso();
  const seeded =
    seededAliases.length > 0
      ? seededAliases.join(", ")
      : "matched to this repo (add more with `catenext persona set`)";
  const docs: Array<{
    slug: string;
    title: string;
    kind: "blueprint" | "other" | "decision";
    body: string;
  }> = [
    {
      slug: "blueprint",
      title: "Project blueprint",
      kind: "blueprint",
      body: [
        "# Blueprint",
        "",
        "Local Catenext project. Orchestrator asks the user first (user language), then delegates to English-persona subagents.",
        "",
        "- Storage: `.catenext/catenext.sqlite`",
        `- Seeded personas: ${seeded}`,
        "- Add roles later: `catenext persona set <alias> --role <role>` then `catenext sync`",
        "- Kickoff: cross-agent brainstorm → document `sync-board`",
        "- External folders: register with `catenext root add` and assign an owning persona",
      ].join("\n"),
    },
    {
      slug: "orchestrator",
      title: "Orchestrator guide",
      kind: "other",
      body: [
        "# Orchestrator",
        "",
        "1. Ask the user first; mirror their language for Q&A.",
        "2. Call `interview_setup` / `session_brief` for compact options and next steps.",
        "3. Before parallel work: record shared decisions and contracts in `sync-board`; `catenext task brief` copies the relevant lines into each brief.",
        "4. Delegate only: `catenext task start <id>`, send `catenext task brief <id>` verbatim; parallel coding uses the host's worktree isolation, one owner per file.",
        "5. On each REPORT: check SHA and verify, `catenext task record <id> ...`, then ask: PR | merge | revise | next.",
        "6. Docs tidy: skill `docs-hygiene` (you save documents; subagents only propose text).",
        "7. Missing research/fetch/browser (or other access): ask the human with ACCESS NEEDED — never invent results.",
        "8. Never publish credentials or critical secrets (handoffs/docs/git/PR) — cite paths only.",
        "9. Keep tool outputs brief; no code dumps.",
        "10. Present one task UUID and transition at a time. After an explicit human `1`/approve reply for that card (`2` means revise and `3` means next; neither runs approve), build `catenext task|review approve <uuid> --if-snapshot <approval_snapshot>` from fixed names, validated UUID, and the original card's hex snapshot, run it from the project root (subagents and MCP never approve; one reply covers only that card; on snapshot_changed re-read the card and tell the human); then verify the exact task on the board. Follow AGENTS.md. Ask separately before merging, tagging, or publishing.",
      ].join("\n"),
    },
    {
      slug: "permissions",
      title: "Permission matrix",
      kind: "decision",
      body: [
        "# Permissions",
        "",
        "| Action | Who |",
        "| --- | --- |",
        "| approve_plan / approve | human `1`/approve reply only (`2`/`3` never), then orchestrator CLI `approve --if-snapshot` (no prompt, no `--yes`); subagents and MCP never |",
        "| edit_setup | human, orchestrator |",
        "| manage_roots | human, orchestrator |",
        "| upsert_persona | human, orchestrator |",
        "| remove_persona (MCP) | same gate as upsert_persona |",
        "",
        "MCP rejects both approvals for all roles. `catenext task approve` / `catenext review approve` require `--if-snapshot` (checked inside the SQLite write transaction) and run directly with no prompt, `--yes` or env override; the gate is the human's explicit `1`/approve reply for the card shown (`2` and `3` never approve), and a stale snapshot returns `snapshot_changed` (re-read the card and tell the human). `catenext approval mode` and `catenext unlock` still need a human terminal (`unlock` keeps its own `[y/N]`). Host `permissions.ask` prompts are not trusted as the gate. The host still limits subagent shell and SQLite access. A snapshot checks freshness, not authority.",
      ].join("\n"),
    },
    {
      slug: "sync-board",
      title: "Cross-agent sync board",
      kind: "decision",
      body: [
        "# Sync board",
        "",
        "UPDATED: (set on each write)",
        "",
        "## DECISIONS",
        "",
        "- (kickoff brainstorm outcomes)",
        "",
        "## CONTRACTS",
        "",
        "- (be ↔ fe, api shapes, events — one line each)",
        "",
        "## OPEN ASKS",
        "",
        "- (from <persona> to <persona>: …)",
        "",
        "Protocol: orchestrator owns updates; `catenext task brief` copies the lines for each task into CONTRACTS. Subagents raise needs as `ASK: <persona> · NEED: <line> · BLOCKS: <task id>`.",
      ].join("\n"),
    },
  ];
  return docs.map((doc) => ({
    slug: doc.slug,
    title: doc.title,
    kind: doc.kind,
    version: 1,
    updated_by: updatedBy,
    updated_at: at,
    size: doc.body.length,
    content: doc.body,
  }));
}

/** Seed empty project fields used after first init transaction. */
export function applyProjectSeed(
  project: LocalProject,
  options: {
    platforms?: string[];
    locale?: string;
    personaSeed?: PersonaSeedMode | "default";
    stack?: string[];
    targets?: readonly ProjectTarget[];
    layout?: ProjectLayout;
    includeQa?: boolean;
  } = {},
): void {
  const mode: PersonaSeedMode =
    options.personaSeed === "default" || options.personaSeed === undefined
      ? "matched"
      : options.personaSeed;

  if (project.personas.length === 0 && mode !== "none") {
    const useStackAware =
      (options.targets !== undefined && options.targets.length > 0) || options.layout !== undefined;
    project.personas = useStackAware
      ? generateStackPersonas({
          stack: options.stack ?? [],
          targets: options.targets,
          layout: options.layout,
          includeQa: options.includeQa,
        })
      : personasForSeed(mode, options.stack ?? []);
  } else if (project.personas.length > 0 && mode !== "none") {
    ensureScribePersona(project.personas);
  }
  if (project.permissions.length === 0) {
    project.permissions = DEFAULT_PERMISSIONS.map((row) => ({ ...row }));
  }
  if (project.documents.length === 0) {
    project.documents = starterDocuments(
      "catenext-init",
      project.personas.map((p) => p.alias),
    );
  }
  if (options.platforms?.length) {
    project.platform_setup = [
      ...new Set([...(project.platform_setup ?? []), ...options.platforms]),
    ];
  }
  if (options.locale) {
    project.session_prefs = { ...project.session_prefs, locale: options.locale };
  }
}
