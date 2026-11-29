import { describe, expect, it } from "vitest";
import { CLAUDE_SHARED_ASK_RULES } from "./rules.js";
import { editClaudeSettings } from "./settings-plan.js";

describe("shared settings generator (permissions.ask)", () => {
  it("adds the Bash approve ask rules to .claude/settings.json without touching user rules", () => {
    expect(CLAUDE_SHARED_ASK_RULES).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
    ]);
    const fresh = editClaudeSettings(null, "shared", { prune: false });
    const freshValue = JSON.parse(fresh.after ?? "{}");
    expect(freshValue.permissions.ask).toEqual([...CLAUDE_SHARED_ASK_RULES]);
    const source = JSON.stringify({
      permissions: { ask: ["Bash(git push *)"], deny: ["Read(x)"] },
    });
    const edited = JSON.parse(editClaudeSettings(source, "shared", { prune: true }).after ?? "{}");
    expect(edited.permissions.ask).toEqual(["Bash(git push *)", ...CLAUDE_SHARED_ASK_RULES]);
    expect(edited.permissions.deny).toContain("Read(x)");
  });
});
