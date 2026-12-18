import { measurePromptBudget, type PlatformId } from "@catenext/shared";
import { describe, expect, it } from "vitest";
import { renderPersonaStubBody } from "../../agents/subagents.js";
import { DEFAULT_PERSONAS } from "../../init/seed.js";
import { renderExecutionBody } from "./execution-body.js";
import { MAX_VERIFY_RETRIES, roleDecisionKind, roleDecisions } from "./role-decisions.js";

const PLATFORMS: PlatformId[] = [
  "claude-code",
  "cursor",
  "codex",
  "opencode",
  "antigravity",
  "vscode",
];

describe("role decision template", () => {
  it.each([
    [{ alias: "be", role: "backend" }, "backend"],
    [{ alias: "fe", role: "frontend" }, "frontend"],
    [{ alias: "tester", role: "testing" }, "testing"],
    [{ alias: "qa1", role: "qa" }, "testing"],
    [{ alias: "android", role: "android" }, "mobile"],
    [{ alias: "security", role: "security" }, "security"],
    [{ alias: "reviewer", role: "reviewer" }, "reviewer"],
    [{ alias: "scribe", role: "docs" }, "docs"],
    [{ alias: "arch", role: "architect" }, "architect"],
    [{ alias: "be", role: "custom" }, "backend"],
    [{ alias: "x", role: "data-science" }, "general"],
  ] as const)("classifies %o as %s", (persona, kind) => {
    expect(roleDecisionKind(persona)).toBe(kind);
  });

  it("renders the same decision body on every platform and work style", () => {
    for (const work_style of ["balanced", "lean"] as const) {
      for (const confirmed of [true, false]) {
        for (const persona of DEFAULT_PERSONAS) {
          const ctx = {
            stack: ["node"],
            personas: [],
            projectContext: { confirmed, work_style } as never,
          };
          const bodies = PLATFORMS.map((platform) =>
            renderPersonaStubBody({ ...persona, scope: "project" } as never, ctx, platform),
          );
          expect(new Set(bodies).size, `${persona.alias}/${work_style}/${confirmed}`).toBe(1);
          const d = roleDecisions(persona);
          expect(bodies[0]).toContain(d.default);
          expect(bodies[0]).toContain(d.never);
          expect(bodies[0]).toContain(`max ${MAX_VERIFY_RETRIES} retries`);
          if (work_style === "balanced") {
            expect(bodies[0]).toContain("## 1. Context & scan");
            expect(bodies[0]).toContain(`## 2. Decisions (${persona.role})`);
            expect(bodies[0]).toContain(d.tradeoff);
            expect(bodies[0]).toContain(d.ambiguous);
          }
        }
      }
    }
  });

  it("keeps every seeded persona within the persona_stub budget when confirmed", () => {
    for (const work_style of ["balanced", "lean"] as const) {
      for (const persona of DEFAULT_PERSONAS) {
        const body = renderPersonaStubBody(
          { ...persona, scope: "project" } as never,
          {
            stack: ["node"],
            personas: [],
            projectContext: { confirmed: true, work_style } as never,
          },
          "claude-code",
        );
        const budget = measurePromptBudget("persona_stub", body);
        expect(
          budget.withinBudget,
          `${persona.alias}/${work_style}=${budget.estimatedTokens}`,
        ).toBe(true);
        if (work_style === "lean") expect(budget.estimatedTokens).toBeLessThanOrEqual(350);
        expect(body).not.toContain("save_document");
      }
    }
  });

  it("keeps project stubs repo-aware and global stubs strictly repo-agnostic", () => {
    const base = DEFAULT_PERSONAS[0];
    if (!base) throw new Error("Missing default persona");
    const persona = { ...base, repos: ["api"], scope: "project" as const };
    const ctx = {
      stack: ["node"],
      personas: [],
      projectContext: { confirmed: false, work_style: "balanced" } as never,
    };
    const projectBody = renderExecutionBody(persona, ctx, "antigravity", { project: true });
    const globalBody = renderExecutionBody(persona, ctx, "antigravity", { project: false });
    expect(projectBody).toContain("sync-board");
    expect(projectBody).toContain("Stack: node");
    expect(projectBody).toContain("Owned repos: `api`");
    expect(globalBody).not.toContain("sync-board");
    expect(globalBody).not.toContain("Stack:");
    expect(globalBody).not.toContain("Owned repos:");
    expect(globalBody).toContain("Project facts arrive in the delegated brief.");
  });
});
