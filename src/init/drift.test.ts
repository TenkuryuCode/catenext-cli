import { expect, it } from "vitest";
import { computeSetupDrift, readGeneratedVersion } from "./drift.js";
import { renderSetupDriftPlan } from "./preview.js";

const plain = {
  bold: (s: string) => s,
  dim: (s: string) => s,
  red: (s: string) => s,
  green: (s: string) => s,
  yellow: (s: string) => s,
};

it("reads version markers from old stubs", () => {
  expect(readGeneratedVersion("x\n<!-- catenext:version 0.3.1 -->")).toBe("0.3.1");
  expect(readGeneratedVersion("no marker")).toBeUndefined();
});

it("classifies settings entries and keeps user wildcards as untouched", () => {
  const before = JSON.stringify({
    permissions: { allow: ["mcp__catenext__*", "Bash(ls)", "mcp__catenext__old_tool"] },
  });
  const after = JSON.stringify({
    permissions: { allow: ["mcp__catenext__*", "Bash(ls)", "mcp__catenext__get_ready_tasks"] },
  });
  const plan = computeSetupDrift([{ path: ".claude/settings.json", before, after }]);
  const entries = plan.files[0]?.entries ?? [];
  expect(entries).toContainEqual({
    kind: "add",
    label: "permissions.allow mcp__catenext__get_ready_tasks",
  });
  expect(entries).toContainEqual({
    kind: "retire",
    label: "permissions.allow mcp__catenext__old_tool",
  });
  expect(entries).toContainEqual({ kind: "user", label: "permissions.allow mcp__catenext__*" });
  expect(entries).toContainEqual({ kind: "user", label: "permissions.allow Bash(ls)" });
});

it("classifies .mcp.json servers and renders header + full diff for old stubs", () => {
  const before = JSON.stringify({
    mcpServers: { catenext: { command: "old" }, mine: { command: "x" } },
  });
  const after = JSON.stringify({
    mcpServers: {
      catenext: { command: "new" },
      "catenext-worker": { command: "new" },
      mine: { command: "x" },
    },
  });
  const stubBefore = "---\nname: be\n---\n<!-- catenext:version 0.1.0 -->\nold";
  const plan = computeSetupDrift(
    [
      { path: ".mcp.json", before, after },
      { path: ".claude/agents/be.md", before: stubBefore, after: "new stub" },
      { path: ".gitignore", before: "node_modules\n", after: "node_modules\n.catenext/\n" },
    ],
    { cliVersion: "0.9.0" },
  );
  expect(plan.staleVersions).toEqual(["0.1.0"]);
  const out = renderSetupDriftPlan(plan, plain as never).join("\n");
  expect(out).toContain("Setup lama terdeteksi (stub dibuat v0.1.0, CLI sekarang v0.9.0)");
  expect(out).toContain("~ mcpServers.catenext");
  expect(out).toContain("+ mcpServers.catenext-worker");
  expect(out).toContain("! mcpServers.mine (milik pengguna, tidak disentuh)");
  expect(out).toContain("+ .catenext/");
  expect(out).toContain("--- a/.claude/agents/be.md");
  expect(out).toContain("+new stub");
});
