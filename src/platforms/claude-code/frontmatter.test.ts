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
  IMPLEMENTER_TOOLS,
  READ_ONLY_TOOLS,
} from "../test-helpers.js";

describe("claude-code persona frontmatter (built-in tool allowlist, no MCP)", () => {
  const persona = (alias: string, role: string) => ({
    alias,
    role,
    rules: [],
    repos: [],
    scope: "project" as const,
  });
  const ctx = { stack: ["ts"], personas: [adel] };
  const desc = (alias: string, role: string) =>
    `description: "Catenext persona \\"${alias}\\" (role ${role}). Use when the orchestrator delegates a brief for ${alias}. Executes one brief, then reports."`;

  it("implementer personas get the implementer tool allowlist", () => {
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
          `tools: ${IMPLEMENTER_TOOLS}`,
          "---\n",
        ].join("\n"),
      );
    }
  });

  it("read-only personas get the read-only tool allowlist", () => {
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
          `tools: ${READ_ONLY_TOOLS}`,
          "---\n",
        ].join("\n"),
      );
    }
  });

  it("keeps model before tools when a claude-code model is set", () => {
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
        `tools: ${READ_ONLY_TOOLS}`,
        "---\n",
      ].join("\n"),
    );
  });

  it("orchestrator stub keeps every tool (no tools or disallowedTools line)", () => {
    const fm = frontmatterOf(renderOrchestratorStub(ctx, "claude-code"));
    expect(fm).toContain("name: orchestrator");
    expect(fm).toContain("model: inherit");
    expect(fm).not.toContain("tools:");
    expect(fm).not.toContain("disallowedTools:");
  });

  it("never emits MCP tools, wildcards, or legacy disallowedTools in generated stubs", async () => {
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
      expect(fm, edit.path).not.toContain("disallowedTools");
      expect(fm).not.toContain("mcp__");
      expect(fm).not.toContain("*");
      const line = fm.split("\n").find((l) => l.startsWith("tools: "));
      if (edit.path.endsWith("orchestrator.md")) {
        expect(line).toBeUndefined();
        continue;
      }
      const items = (line ?? "").slice("tools: ".length).split(", ");
      expect(new Set(items).size).toBe(items.length);
      for (const item of items) expect(item).toMatch(/^(?:Read|Edit|Write|Grep|Glob|Bash)$/);
    }
  });

  it("tells claude-code subagents to execute the brief without Catenext and report", () => {
    for (const p of [adel, persona("reviewer", "reviewer"), persona("scribe", "docs")]) {
      const body = bodyOf(renderSubagent(p, ctx, "claude-code"));
      expect(body).toContain("Do not run `catenext`, call Catenext MCP tools");
      expect(body).toContain("REPORT:");
      expect(body).toContain("ASK: <persona> · NEED: <one line> · BLOCKS: <task id>");
      expect(body).not.toContain("catenext-worker");
      expect(body).not.toContain("claim_task");
      expect(body).not.toContain("--lease");
    }
    const rev = bodyOf(renderSubagent(persona("reviewer", "reviewer"), ctx, "claude-code"));
    expect(rev).toContain("Do not edit files");
  });

  it("seeded scribe rules never grant save_document to the subagent", () => {
    const seeded = DEFAULT_PERSONAS.find((p) => p.alias === "scribe");
    if (!seeded) throw new Error("Expected scribe in DEFAULT_PERSONAS");
    const scribe = bodyOf(
      renderSubagent({ ...seeded, scope: "project" as const }, ctx, "claude-code"),
    );
    expect(scribe).not.toMatch(/save_document/i);
    expect(renderCodexSubagent(persona("scribe", "docs"), ctx)).not.toContain("save_document");
  });
});
