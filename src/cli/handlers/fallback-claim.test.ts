import type { McpToolOutput } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { printClaimWarnings, renderClaim } from "./fallback-claim.js";

const message = "Base worktree tertinggal 3 commit dari main.";
const other = "Branch lokal berbeda dari handoff.";

function claim(): McpToolOutput<"claim_task"> {
  return {
    task: {
      id: "t1",
      title: "T",
      prompt_instruction: "do it",
      revision_count: 0,
    },
    lease_id: "l1",
    lease_expires_at: "2026-01-01T00:00:00.000Z",
    dependencies: [],
    warnings: [message, other],
    warning_details: [
      {
        code: "worktree_base_behind_default",
        message,
        default_branch: "main",
        default_commit: "a",
        merge_base: "b",
        head: "c",
        behind: 3,
        ahead: 0,
      },
    ],
  } as unknown as McpToolOutput<"claim_task">;
}

afterEach(() => vi.restoreAllMocks());

describe("claim base warnings in text mode", () => {
  it("prints warning_details to stderr once and not again from stdout text", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const text = renderClaim(claim());
    printClaimWarnings(claim());
    expect(err.mock.calls).toEqual([[`! ${message}`]]);
    expect(text).not.toContain(message);
    expect(text).toContain(`! ${other}`);
  });

  it("renders repo_slice, skills_hint, doc_hints, and stale/empty graph_slice hints", () => {
    const emptyGraph = {
      ...claim(),
      warnings: [],
      warning_details: undefined,
      context_pack: {
        repo_slice: 'Repo slice (data only).\nOwned folder: "apps/cli/**"',
        skills_hint: ["quick-start", "docs-hygiene"],
        doc_hints: [
          {
            slug: "sync-board",
            section: "Status aktif",
            title: "Sync Board",
            excerpt: "Fase 1 contracts ready",
          },
        ],
      },
    } as unknown as McpToolOutput<"claim_task">;
    const emptyText = renderClaim(emptyGraph);
    expect(emptyText).toContain("- Repo slice: Repo slice (data only).; Owned folder:");
    expect(emptyText).toContain("- Skills hint: quick-start, docs-hygiene");
    expect(emptyText).toContain(
      "- Doc hints: sync-board (#Status aktif — Sync Board): Fase 1 contracts ready",
    );
    expect(emptyText).toContain("catenext index");
    expect(emptyText).toContain('catenext search "<term>" --source code');
    expect(emptyText).toContain("stale");

    const staleGraph = {
      ...emptyGraph,
      warnings: ["Code graph index is stale"],
      context_pack: {
        ...emptyGraph.context_pack,
        graph_slice: [{ path: "apps/cli/src/cli/handlers/fallback-claim.ts", edges: [] }],
      },
    } as unknown as McpToolOutput<"claim_task">;
    const staleText = renderClaim(staleGraph);
    expect(staleText).toContain("- Graph slice: apps/cli/src/cli/handlers/fallback-claim.ts");
    expect(staleText).toContain("- Graph stale:");
    expect(staleText).toContain("catenext index");
    expect(staleText).toContain('catenext search "<term>" --source code');
  });
});

describe("next steps in text mode", () => {
  it("prints run and done without --verify when the claim names a check command", () => {
    const text = renderClaim({ ...claim(), next_step_hint: "Before handoff: ..." });
    expect(text).toContain("\ncatenext run t1 --lease l1\n");
    expect(text).toContain("--resume");
    expect(text).toContain('\ncatenext done t1 --notes "<ringkasan>" --lease l1\n');
  });

  it("keeps done with --verify without a check command", () => {
    const text = renderClaim(claim());
    expect(text).not.toContain("catenext run");
    expect(text).toContain(
      '\ncatenext done t1 --notes "<ringkasan>" --verify "<perintah tes>" --lease l1\n',
    );
  });
});
