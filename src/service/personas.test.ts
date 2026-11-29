import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServiceContext } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService persona platform display names", () => {
  it("persists, merges, and clears per-platform persona display names", async () => {
    const first = await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      rules: ["Write tests"],
      platform_display_names: { "claude-code": "Backend Ace", cursor: "Ace" },
    });
    expect(first.persona.platform_display_names).toEqual({
      "claude-code": "Backend Ace",
      cursor: "Ace",
    });

    // Omitting platform_display_names preserves existing names
    const preserved = await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
    });
    expect(preserved.persona.platform_display_names).toEqual({
      "claude-code": "Backend Ace",
      cursor: "Ace",
    });

    // Partial update merges; "" clears one platform
    const merged = await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      platform_display_names: { cursor: "", codex: "Codey" },
    });
    expect(merged.persona.platform_display_names).toEqual({
      "claude-code": "Backend Ace",
      codex: "Codey",
    });

    const listed = await ctx.service.callTool("list_personas", {});
    expect(listed.personas.find((p) => p.alias === "be")?.platform_display_names).toEqual({
      "claude-code": "Backend Ace",
      codex: "Codey",
    });
    const board = await ctx.service.callTool("get_project_board", { compact: false });
    expect(board.personas.find((p) => p.alias === "be")?.platform_display_names).toEqual({
      "claude-code": "Backend Ace",
      codex: "Codey",
    });

    // Clearing everything removes the field
    const cleared = await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      platform_display_names: { "claude-code": "", codex: "" },
    });
    expect(cleared.persona.platform_display_names).toBeUndefined();
    const afterClear = await ctx.service.callTool("list_personas", {});
    expect(
      afterClear.personas.find((p) => p.alias === "be")?.platform_display_names,
    ).toBeUndefined();

    // Invalid names are rejected
    await expect(
      ctx.service.callTool("upsert_persona", {
        alias: "be",
        role: "backend",
        platform_display_names: { cursor: "bad\nname" },
      }),
    ).rejects.toThrow();
  });
});
