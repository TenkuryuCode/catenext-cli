import {
  estimateTokens,
  type IsolationMode,
  measurePromptBudget,
  type ProjectContext,
  ProjectContextSchema,
} from "@catenext/shared";
import { describe, expect, it } from "vitest";
import {
  ENTRY_MARKER,
  renderEntryPointer,
  renderMasterPrompt,
} from "../../agents/entry-pointers.js";
import {
  ORCHESTRATOR_MARKER,
  renderOrchestratorStub,
  renderSubagent,
  SUBAGENT_MARKER,
} from "../../agents/subagents.js";
import type { AgentRenderContext, PersonaItem } from "../types.js";
import {
  renderAntigravityEntryPointer,
  renderAntigravityOrchestratorBody,
  renderAntigravityOrchestratorStub,
  renderAntigravityPersonaBody,
  renderAntigravityPersonaStub,
  resolveAntigravityIsolationMode,
  resolveAntigravityPromptProfile,
} from "./prompts.js";

const bePersona: PersonaItem = {
  alias: "be",
  role: "backend",
  rules: ["Own API, services, and data layer."],
  repos: [],
  scope: "project",
};

const fePersona: PersonaItem = {
  alias: "fe",
  role: "frontend",
  rules: ["Own UI components and client state."],
  repos: [],
  scope: "project",
};

const reviewerPersona: PersonaItem = {
  alias: "reviewer",
  role: "reviewer",
  rules: ["Review handoffs for correctness and scope."],
  repos: [],
  scope: "project",
};

const archPersona: PersonaItem = {
  alias: "arch",
  role: "architect",
  rules: ["Design contracts and ADRs."],
  repos: [],
  scope: "project",
};

const scribePersona: PersonaItem = {
  alias: "scribe",
  role: "docs",
  rules: ["Keep docs tidy."],
  repos: [],
  scope: "project",
};

function makeProjectContext(
  overrides: {
    work_style?: "lean" | "balanced" | "thorough";
    isolation?: { mode: IsolationMode; max_worktrees: number };
    confirmed?: boolean;
  } = {},
): ProjectContext {
  return ProjectContextSchema.parse({
    schema_version: 1,
    platforms: ["antigravity"],
    work_style: overrides.work_style ?? "balanced",
    persona_seed: "matched",
    stack: ["node", "typescript"],
    ...(overrides.isolation ? { isolation: overrides.isolation } : {}),
    commands: { test_scoped: ["pnpm", "exec", "vitest", "run", "--changed"] },
    folder_map: [{ glob: "apps/cli/**", persona: "be" }],
    conventions: { commit: "conventional" },
    docs_index: [{ path: "README.md", title: "README" }],
    confirmed: overrides.confirmed ?? true,
    detected_at: "2026-12-09T00:00:00.000Z",
    fingerprint: "a".repeat(64),
  });
}

function makeCtx(
  overrides: {
    work_style?: "lean" | "balanced" | "thorough";
    isolation?: { mode: IsolationMode; max_worktrees: number };
    confirmed?: boolean;
  } = {},
): AgentRenderContext {
  return {
    stack: ["node", "typescript"],
    personas: [bePersona, fePersona, reviewerPersona, archPersona],
    projectContext: makeProjectContext(overrides),
  };
}

describe("antigravity prompt profile & isolation resolution", () => {
  it("auto-selects lean only when work_style is lean and allows explicit overrides", () => {
    expect(resolveAntigravityPromptProfile(undefined)).toBe("balanced");
    expect(resolveAntigravityPromptProfile(makeProjectContext({ work_style: "balanced" }))).toBe(
      "balanced",
    );
    expect(resolveAntigravityPromptProfile(makeProjectContext({ work_style: "thorough" }))).toBe(
      "balanced",
    );
    expect(resolveAntigravityPromptProfile(makeProjectContext({ work_style: "lean" }))).toBe(
      "lean",
    );

    // Explicit override takes precedence over projectContext.work_style.
    expect(
      resolveAntigravityPromptProfile(makeProjectContext({ work_style: "balanced" }), "lean"),
    ).toBe("lean");
    expect(
      resolveAntigravityPromptProfile(makeProjectContext({ work_style: "lean" }), "balanced"),
    ).toBe("balanced");
  });

  it("resolves active isolation mode from projectContext", () => {
    expect(resolveAntigravityIsolationMode(undefined)).toBeUndefined();
    expect(
      resolveAntigravityIsolationMode(
        makeProjectContext({ isolation: { mode: "inplace", max_worktrees: 2 } }),
      ),
    ).toBe("inplace");
    expect(
      resolveAntigravityIsolationMode(
        makeProjectContext({ isolation: { mode: "epic", max_worktrees: 2 } }),
      ),
    ).toBe("epic");
    expect(
      resolveAntigravityIsolationMode(
        makeProjectContext({ isolation: { mode: "task", max_worktrees: 4 } }),
      ),
    ).toBe("task");
  });
});

describe("antigravity entry pointer (.agents/CATENEXT.md)", () => {
  it("renders a slim pointer that does not duplicate AGENTS.md or force redundant re-reads", () => {
    const balanced = renderEntryPointer("antigravity", ".agents/CATENEXT.md");
    const lean = renderAntigravityEntryPointer(".agents/CATENEXT.md", { profile: "lean" });

    for (const md of [balanced, lean]) {
      expect(md.startsWith(ENTRY_MARKER)).toBe(true);
      expect(md).toContain("auto-loaded");
      expect(md).not.toMatch(/MANDATORY order/i);
      expect(md).not.toContain("read **[AGENTS.md]");
      expect(md).not.toContain("--if-snapshot");
      expect(md).toMatch(/\]\(\.\.\/CATENEXT\.md\)/);
      expect(md).toMatch(/\]\(\.\.\/AGENTS\.md\)/);
      expect(md).toContain(".agents/agents/");
      expect(md).toContain("catenext sync --platform antigravity");
      expect(md).toContain("load_skill");
    }

    expect(estimateTokens(lean)).toBeLessThan(estimateTokens(balanced));
    expect(estimateTokens(balanced)).toBeLessThan(
      estimateTokens(renderEntryPointer("cursor", ".cursor/CATENEXT.md")),
    );
  });

  it("auto-selects lean entry pointer when projectContext.work_style is lean", () => {
    const viaCtx = renderEntryPointer(
      "antigravity",
      ".agents/CATENEXT.md",
      makeProjectContext({ work_style: "lean" }),
    );
    const explicit = renderAntigravityEntryPointer(".agents/CATENEXT.md", { profile: "lean" });
    expect(viaCtx).toBe(explicit);
  });
});

describe("antigravity orchestrator stub (balanced & lean profiles)", () => {
  it("preserves all core safety guardrails in both balanced and lean profiles", () => {
    const balanced = renderOrchestratorStub(makeCtx({ work_style: "balanced" }), "antigravity");
    const lean = renderOrchestratorStub(makeCtx({ work_style: "lean" }), "antigravity");

    for (const stub of [balanced, lean]) {
      expect(stub).toContain(ORCHESTRATOR_MARKER);
      expect(stub).toContain("name: orchestrator");
      expect(stub).not.toContain("subagent: true");
      expect(stub).not.toContain("mainAgent: false");
      expect(stub).not.toContain("disallowedTools:");
      expect(stub).toContain("auto-loaded");
      expect(stub).not.toContain("Read **CATENEXT.md** then **AGENTS.md**");
      expect(stub).toContain("1) approve / 2) revise / 3) next");
      expect(stub).toContain("catenext task|review approve <uuid> --if-snapshot <hex> --json");
      expect(stub).toContain("Only `1`/approve runs approve (`2` revise and `3` next never do)");
      expect(stub).toContain("git stash");
      expect(stub).toContain("secrets");
      expect(stub).toContain("load_skill");
    }
  });

  it("prints only the active isolation mode (inplace, epic, or task)", () => {
    for (const profile of ["balanced", "lean"] as const) {
      const inplace = renderAntigravityOrchestratorBody(
        makeCtx({ isolation: { mode: "inplace", max_worktrees: 2 } }),
        { profile },
      );
      expect(inplace).toContain("`inplace`");
      expect(inplace).not.toContain("`epic`");
      expect(inplace).not.toContain("`task`");

      const epic = renderAntigravityOrchestratorBody(
        makeCtx({ isolation: { mode: "epic", max_worktrees: 2 } }),
        { profile },
      );
      expect(epic).toContain("`epic`");
      expect(epic).not.toContain("`inplace`");
      expect(epic).not.toContain("`task`");

      const task = renderAntigravityOrchestratorBody(
        makeCtx({ isolation: { mode: "task", max_worktrees: 4 } }),
        { profile },
      );
      expect(task).toContain("`task`");
      expect(task).not.toContain("`inplace`");
      expect(task).not.toContain("`epic`");
    }
  });

  it("meets token budgets: balanced saves >=35% vs generic 3-layer cold-start and lean fits <=400 tokens", () => {
    const ctxBalanced = makeCtx({
      work_style: "balanced",
      isolation: { mode: "inplace", max_worktrees: 2 },
    });
    const ctxLean = makeCtx({
      work_style: "lean",
      isolation: { mode: "inplace", max_worktrees: 2 },
    });

    // Baseline: generic 3-layer cold-start (CATENEXT.md + generic entry pointer + generic orchestrator stub).
    const genericColdStartTokens =
      estimateTokens(renderMasterPrompt()) +
      estimateTokens(renderEntryPointer("cursor", ".cursor/CATENEXT.md")) +
      estimateTokens(renderOrchestratorStub(ctxBalanced, "cursor"));

    const balancedEntry = renderAntigravityEntryPointer(".agents/CATENEXT.md", {
      profile: "balanced",
    });
    const balancedOrch = renderAntigravityOrchestratorStub(ctxBalanced, { profile: "balanced" });
    const balancedTotal = estimateTokens(balancedEntry) + estimateTokens(balancedOrch);

    const leanEntry = renderAntigravityEntryPointer(".agents/CATENEXT.md", { profile: "lean" });
    const leanOrch = renderAntigravityOrchestratorStub(ctxLean, { profile: "lean" });
    const leanTotal = estimateTokens(leanEntry) + estimateTokens(leanOrch);

    // Balanced achieves >= 35% reduction vs generic 3-layer cold-start (including explicit orchestrator tools frontmatter).
    expect(balancedTotal).toBeLessThanOrEqual(Math.floor(genericColdStartTokens * 0.65));
    // Lean total (entry + orchestrator, including explicit orchestrator tools frontmatter) stays within <=400 tokens.
    expect(leanTotal).toBeLessThanOrEqual(400);
    expect(leanTotal).toBeLessThan(balancedTotal);
    expect(estimateTokens(leanOrch)).toBeLessThan(estimateTokens(balancedOrch));
  });
});

describe("antigravity persona stubs (deduplication, active isolation, token budgets)", () => {
  it("eliminates repeated 'not approval' / 'never approval' sentences across all persona modes", () => {
    const personas = [bePersona, reviewerPersona, archPersona, scribePersona];
    for (const profile of ["balanced", "lean"] as const) {
      const ctx = makeCtx({
        work_style: profile,
        isolation: { mode: "inplace", max_worktrees: 2 },
      });
      for (const persona of personas) {
        const body = renderAntigravityPersonaBody(persona, ctx, { profile });
        const approvalMentions = body.match(/(?:not|never)[^.\n]*approval/gi) ?? [];
        expect(approvalMentions.length, `${profile}/${persona.alias}`).toBeLessThanOrEqual(1);
        expect(measurePromptBudget("persona_stub", body).withinBudget).toBe(true);
      }
    }
  });

  it("renders only the active isolation mode for implementer personas", () => {
    for (const profile of ["balanced", "lean"] as const) {
      const inplace = renderAntigravityPersonaBody(
        bePersona,
        makeCtx({ work_style: profile, isolation: { mode: "inplace", max_worktrees: 2 } }),
        { profile },
      );
      expect(inplace).toContain("`inplace`");
      expect(inplace).not.toContain("--create-worktree");
      expect(inplace).not.toContain("`epic`");
      expect(inplace).not.toContain("`task`");

      const epic = renderAntigravityPersonaBody(
        bePersona,
        makeCtx({ work_style: profile, isolation: { mode: "epic", max_worktrees: 2 } }),
        { profile },
      );
      expect(epic).toContain("`epic`");
      expect(epic).not.toContain("--create-worktree");
      expect(epic).not.toContain("`inplace`");
      expect(epic).not.toContain("`task`");

      const task = renderAntigravityPersonaBody(
        bePersona,
        makeCtx({ work_style: profile, isolation: { mode: "task", max_worktrees: 4 } }),
        { profile },
      );
      expect(task).toContain("`task`");
      expect(task).toContain("--create-worktree");
      expect(task).not.toContain("`inplace`");
      expect(task).not.toContain("`epic`");
    }
  });

  it("keeps lean persona stubs strictly smaller than balanced and includes antigravity frontmatter", () => {
    for (const persona of [bePersona, reviewerPersona, archPersona]) {
      const balancedCtx = makeCtx({
        work_style: "balanced",
        isolation: { mode: "inplace", max_worktrees: 2 },
      });
      const leanCtx = makeCtx({
        work_style: "lean",
        isolation: { mode: "inplace", max_worktrees: 2 },
      });
      const balanced = renderAntigravityPersonaStub(persona, balancedCtx);
      const lean = renderAntigravityPersonaStub(persona, leanCtx);
      expect(balanced).toContain(SUBAGENT_MARKER);
      expect(lean).toContain(SUBAGENT_MARKER);
      expect(lean).toContain("subagent: true");
      expect(lean).toContain("inheritMcp: true");
      if (persona.alias === "be") {
        expect(lean).toContain(
          "tools: [read_file, write_file, edit_file, run_command, send_message]",
        );
        expect(lean).toContain("commandExecutionPolicy: auto");
        expect(lean).not.toContain("disallowedTools:");
      } else {
        expect(lean).toContain("disallowedTools: [write_file, edit_file, run_command]");
        expect(lean).not.toContain("commandExecutionPolicy:");
      }
      expect(estimateTokens(lean)).toBeLessThan(estimateTokens(balanced));
      expect(renderSubagent(persona, leanCtx, "antigravity")).toBe(lean);
    }
  });
});
