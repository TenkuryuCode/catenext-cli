import { describe, expect, it } from "vitest";
import { agentAncestor, agentEnvMarker, detectAgentHost, parsePsTable } from "./approval-host.js";

const none = () => undefined;

describe("agent-host detection (approval_requires_human)", () => {
  it("flags any non-empty agent env marker, whatever its value", () => {
    expect(agentEnvMarker({})).toBeUndefined();
    expect(agentEnvMarker({ CLAUDECODE: "" })).toBeUndefined();
    expect(agentEnvMarker({ CLAUDECODE: "1" })).toBe("CLAUDECODE");
    expect(agentEnvMarker({ CLAUDECODE: "true" })).toBe("CLAUDECODE");
    expect(agentEnvMarker({ CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe("CLAUDE_CODE_ENTRYPOINT");
    expect(agentEnvMarker({ AI_AGENT: "x" })).toBe("AI_AGENT");
    expect(detectAgentHost({ CLAUDECODE: "1" }, none)).toBe("env:CLAUDECODE");
  });

  it("ignores npm/npx/pnpm launcher env on its own (invocation spelling is irrelevant)", () => {
    const launcher = { npm_command: "exec", npm_execpath: "/x/npx-cli.js", PNPM_HOME: "/p" };
    expect(detectAgentHost(launcher, none)).toBeUndefined();
    expect(detectAgentHost({ ...launcher, CLAUDECODE: "1" }, none)).toBe("env:CLAUDECODE");
  });

  it("finds a Claude ancestor even when env markers were stripped (env -u / env -i)", () => {
    const table = parsePsTable(
      [
        "    1     0 /sbin/launchd",
        "  500     1 /Applications/Claude.app/Contents/MacOS/Claude",
        "  600   500 /Users/u/Library/Application Support/Claude/claude-code/claude.app/Contents/MacOS/claude",
        "  700   600 /bin/zsh",
        "  800   700 node",
        "  900   800 /usr/local/bin/node",
      ].join("\n"),
    );
    expect(table).toHaveLength(6);
    expect(agentAncestor(table, 900)).toBe("claude");
    expect(detectAgentHost({}, () => table, 900)).toBe("process:claude");
  });

  it("does not flag a human terminal tree, and survives cycles or a missing ps", () => {
    const human = parsePsTable(
      [
        "  1   0 /sbin/launchd",
        "  2   1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
        "  3   2 login",
        "  4   3 -zsh",
        "  5   4 node",
      ].join("\n"),
    );
    expect(detectAgentHost({}, () => human, 5)).toBeUndefined();
    const cycle = [
      { pid: 10, ppid: 11, comm: "node" },
      { pid: 11, ppid: 10, comm: "sh" },
    ];
    expect(agentAncestor(cycle, 10)).toBeUndefined();
    expect(detectAgentHost({}, none)).toBeUndefined();
  });
});
