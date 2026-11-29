import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  planSubagents,
  renderCodexSubagent,
  renderOrchestratorStub,
  renderSubagent,
} from "../../agents/subagents.js";
import { DEFAULT_PERSONAS } from "../../init/seed.js";
import {
  adel,
  bodyOf,
  frontmatterOf,
  IMPLEMENTER_DENY,
  MCP_DENY_EXACT,
  ORCHESTRATOR_DENY,
  READ_ONLY_DENY,
} from "../test-helpers.js";

describe("claude-code permissions frontmatter (claude-permissions-adr v2 §3)", () => {
  const persona = (alias: string, role: string) => ({
    alias,
    role,
    rules: [],
    repos: [],
    scope: "project" as const,
  });
  const ctx = { stack: ["ts"], personas: [adel] };
  const desc = (alias: string, role: string) =>
    `description: "Catenext persona \\"${alias}\\" (role ${role}). Use when asked \\"${alias}, work on\\" or for tasks owned by ${alias}. One task, then report."`;

  it("implementer personas disallow exactly the 20 non-readOnly catenext tools", () => {
    expect(MCP_DENY_EXACT).toHaveLength(20);
    for (const [alias, role] of [
      ["adel", "backend"],
      ["fe", "ui"],
      ["tester", "tester"],
      ["security", "security"],
    ] as const) {
      expect(frontmatterOf(renderSubagent(persona(alias, role), ctx, "claude-code"))).toBe(
        [
          "---",
          `name: ${alias}`,
          desc(alias, role),
          "model: inherit",
          `disallowedTools: ${IMPLEMENTER_DENY}`,
          "---\n",
        ].join("\n"),
      );
    }
  });

  it("read-only personas add Edit, Write, NotebookEdit (no MultiEdit)", () => {
    for (const [alias, role] of [
      ["arch", "architect"],
      ["architect", "custom"],
      ["reviewer", "reviewer"],
      ["qa-rev", "reviewer"],
      ["scribe", "docs"],
      ["docs", "writer"],
    ] as const) {
      expect(frontmatterOf(renderSubagent(persona(alias, role), ctx, "claude-code"))).toBe(
        [
          "---",
          `name: ${alias}`,
          desc(alias, role),
          "model: inherit",
          `disallowedTools: ${READ_ONLY_DENY}`,
          "---\n",
        ].join("\n"),
      );
    }
  });

  it("keeps model before disallowedTools when a claude-code model is set", () => {
    const md = renderSubagent(
      { ...persona("reviewer", "reviewer"), platform_models: { "claude-code": "sonnet" } },
      ctx,
      "claude-code",
    );
    expect(frontmatterOf(md)).toBe(
      [
        "---",
        "name: reviewer",
        desc("reviewer", "reviewer"),
        "model: sonnet",
        `disallowedTools: ${READ_ONLY_DENY}`,
        "---\n",
      ].join("\n"),
    );
  });

  it("orchestrator stub disallows only the catenext-worker lease tools", () => {
    expect(frontmatterOf(renderOrchestratorStub(ctx, "claude-code"))).toBe(
      [
        "---",
        "name: orchestrator",
        'description: "Catenext orchestrator — plan, delegate, present human approvals. Read AGENTS.md first."',
        "model: inherit",
        `disallowedTools: ${ORCHESTRATOR_DENY}`,
        "---\n",
      ].join("\n"),
    );
  });

  it("never emits Bash(...), MultiEdit, wildcards, or server-wide catenext forms", async () => {
    const root = await mkdtemp(join(tmpdir(), "catenext-sub-perms-"));
    const all = [
      adel,
      persona("arch", "architect"),
      persona("reviewer", "reviewer"),
      persona("scribe", "docs"),
    ];
    const { edits } = await planSubagents(root, all, ["claude-code"]);
    expect(edits).toHaveLength(all.length + 1);
    for (const edit of edits) {
      const fm = frontmatterOf(edit.after ?? "");
      const line = fm.split("\n").find((l) => l.startsWith("disallowedTools: "));
      expect(line, edit.path).toBeDefined();
      const items = (line ?? "").slice("disallowedTools: ".length).split(", ");
      expect(new Set(items).size).toBe(items.length);
      for (const item of items) {
        expect(item).toMatch(/^(?:Edit|Write|NotebookEdit|mcp__catenext(?:-worker)?__[a-z_]+)$/);
      }
      expect(fm).not.toContain("Bash");
      expect(fm).not.toContain("MultiEdit");
      expect(fm).not.toContain("*");
      expect(fm).not.toMatch(/mcp__catenext(?:-worker)?(?:,|\n|__\*)/);
    }
  });

  it("routes lease/review tools via catenext-worker with CLI fallback in claude-code bodies", () => {
    const impl = bodyOf(renderSubagent(adel, ctx, "claude-code"));
    expect(impl).toContain(
      "MCP: call `get_ready_tasks`, `claim_task`, `complete_handoff`, `report_blocker`, and `release_task` on the `catenext-worker` server (e.g. `mcp__catenext-worker__claim_task`).",
    );
    expect(impl).toContain(
      "CLI fallback (when `catenext-worker` is unavailable): `catenext next --as adel`",
    );
    expect(impl).toContain("--create-worktree");

    const rev = bodyOf(renderSubagent(persona("reviewer", "reviewer"), ctx, "claude-code"));
    expect(rev).toContain(
      "MCP: call `review_pull_request` and `report_blocker` on the `catenext-worker` server (e.g. `mcp__catenext-worker__review_pull_request`).",
    );
    expect(rev).toContain(
      "CLI fallback (when `catenext-worker` is unavailable): `catenext review list`",
    );
    expect(rev).not.toContain("claim_task");

    const scribe = bodyOf(renderSubagent(persona("scribe", "docs"), ctx, "claude-code"));
    expect(scribe).toContain(
      "CLI fallback (when `catenext-worker` is unavailable): `catenext next --as scribe`",
    );
    expect(scribe).not.toContain("you may `save_document`");
    expect(scribe).not.toContain("(or `save_document`");
    expect(scribe).toContain(
      "- Do not call `save_document` (disallowed for subagents); hand doc text to the orchestrator, who saves it.",
    );
    expect(scribe).toContain("put the proposed doc text in your report; the orchestrator saves it");
    expect(scribe).toContain("`Edit`, `Write`, and `NotebookEdit` are disallowed");

    for (const body of [impl, rev, scribe]) {
      expect(body).not.toContain("\nCLI: ");
      expect(body).not.toMatch(/mcp__catenext(?:-worker)?__\*/);
    }
    // Implementers keep write tools; only read-only personas get the Edit/Write note.
    expect(impl).not.toContain("`NotebookEdit` are disallowed");
  });

  it("seeded scribe rules do not grant save_document where Boundaries deny it", () => {
    const seeded = DEFAULT_PERSONAS.find((p) => p.alias === "scribe");
    if (!seeded) throw new Error("Expected scribe in DEFAULT_PERSONAS");
    const scribe = bodyOf(
      renderSubagent({ ...seeded, scope: "project" as const }, ctx, "claude-code"),
    );
    expect(scribe).not.toMatch(/may `save_document`/i);
    expect(scribe).toContain(
      "- Do not call `save_document` (disallowed for subagents); hand doc text to the orchestrator, who saves it.",
    );
  });

  it("codex body (shared renderer) keeps the cross-platform scribe save_document text", () => {
    const codex = renderCodexSubagent(persona("scribe", "docs"), ctx);
    expect(codex).toContain("you may `save_document`");
    expect(codex).not.toContain("catenext-worker");
  });
});
