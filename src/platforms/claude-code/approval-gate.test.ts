import { describe, expect, it } from "vitest";
import { CLAUDE_ASK_BASH_RULES, CLAUDE_SHARED_ASK_RULES } from "./rules.js";
import { editClaudeSettings } from "./settings-plan.js";

describe("shared settings generator (permissions.ask)", () => {
  it("generates no approve ask rules and prunes the retired ones, keeping user rules", () => {
    expect(CLAUDE_SHARED_ASK_RULES).toEqual([]);
    const fresh = JSON.parse(editClaudeSettings(null, "shared", { prune: false }).after ?? "{}");
    expect(fresh.permissions.ask ?? []).toEqual([]);
    const source = JSON.stringify({
      permissions: { ask: ["Bash(git push *)", ...CLAUDE_ASK_BASH_RULES], deny: ["Read(x)"] },
    });
    const edited = JSON.parse(editClaudeSettings(source, "shared", { prune: true }).after ?? "{}");
    expect(edited.permissions.ask).toEqual(["Bash(git push *)"]);
    expect(edited.permissions.deny).toContain("Read(x)");
  });
});
