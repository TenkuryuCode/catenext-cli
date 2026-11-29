import { expect, it } from "vitest";
import { sessionBriefHints } from "./brief-hints.js";
import type { ServiceContext } from "./types.js";

const ctx = {
  repoRoot: "/nonexistent-catenext-repo",
  config: { project_id: "p" },
  caller: "human",
  store: {
    inspect: async () => {
      throw new Error("no db");
    },
  },
} as unknown as ServiceContext;

it("C6 emits one planned-overlap hint when only plannedScopeOverlaps is present", async () => {
  const hints = await sessionBriefHints(ctx, {
    graphRoots: [],
    plannedScopeOverlaps: [
      { path: "src/a.ts", task_ids: ["a", "b"], match: "exact" },
      { path: "src/b.ts", task_ids: ["a", "b"], match: "exact" },
    ],
  });
  const planned = hints.filter((h) => h.startsWith("Planned scope_files overlap"));
  expect(planned).toHaveLength(1);
  expect(planned[0]).toContain("catenext worktree status --planned");
  expect(hints.some((h) => h.startsWith("Parallel scope_files overlap"))).toBe(false);
});

it("emits no planned hint when absent", async () => {
  const hints = await sessionBriefHints(ctx, { graphRoots: [] });
  expect(hints.some((h) => h.includes("Planned scope_files"))).toBe(false);
});
