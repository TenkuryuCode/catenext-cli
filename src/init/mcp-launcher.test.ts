import { describe, expect, it } from "vitest";
import type { ClientAdapter } from "../platforms/types.js";
import { McpConfigError, parseMcpLauncher, scopedEntry } from "./mcp-config.js";
import { editJson, inspectJson } from "./mcp-json.js";
import { editToml, inspectToml } from "./mcp-toml.js";

const json: ClientAdapter = {
  ids: ["cursor"],
  label: "Cursor",
  path: ".cursor/mcp.json",
  kind: "json",
};
const SPACED_NODE = "C:\\Users\\Jo Doe\\AppData\\Local\\nvm\\v22.16.0\\node.exe";
const SPACED_SCRIPT =
  "C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\node_modules\\catenext\\dist\\index.js";
const ROOT = "/repo";

function entryFor(command: string, args: string[], host: NodeJS.Platform) {
  return scopedEntry(ROOT, json, { command, args }, "orchestrator", "cursor", host);
}

describe("scopedEntry launcher safety", () => {
  it.each(["catenext.cmd", "C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\npx.cmd", "run.bat"])(
    "rejects shim %s on win32 and elsewhere",
    (command) => {
      for (const host of ["win32", "darwin"] as const) {
        expect(() => entryFor(command, [], host)).toThrow(McpConfigError);
      }
    },
  );

  it.each(["npx", "pnpm", "catenext"])("rejects bare %s on win32 only", (command) => {
    expect(() => entryFor(command, [], "win32")).toThrow(/shim/);
    expect(entryFor(command, [], "linux").command).toBe(command);
  });

  it("keeps an existing bare shim entry untouched instead of throwing (win32)", () => {
    for (const command of ["catenext", "npx", "catenext.cmd"]) {
      const entry = scopedEntry(
        ROOT,
        json,
        { command, args: [] },
        "orchestrator",
        "cursor",
        "win32",
        true,
      );
      expect(entry.command).toBe(command);
      expect(entry.args.slice(0, 1)).toEqual(["mcp"]);
      expect(() => entryFor(command, [], "win32")).toThrow(/shim/);
    }
  });

  it("keeps absolute node.exe with a spaced profile path and script args", () => {
    const entry = entryFor(SPACED_NODE, [SPACED_SCRIPT], "win32");
    expect(entry.command).toBe(SPACED_NODE);
    expect(entry.args[0]).toBe(SPACED_SCRIPT);
  });

  it("round-trips backslash and space paths through JSON and TOML", () => {
    const entry = entryFor(SPACED_NODE, [SPACED_SCRIPT], "win32");
    const jsonText = editJson(null, json, entry);
    expect(jsonText).not.toBeNull();
    expect(inspectJson(jsonText, json)).toMatchObject({ entry: { command: SPACED_NODE } });
    const tomlText = editToml(null, ".codex/config.toml", entry);
    expect(tomlText).not.toBeNull();
    expect(inspectToml(tomlText, ".codex/config.toml")).toMatchObject({
      entry: { command: SPACED_NODE, args: entry.args },
    });
  });
});

describe("parseMcpLauncher", () => {
  const never = () => false;

  it("keeps single-token usage", () => {
    expect(parseMcpLauncher("catenext", [], never)).toEqual({ command: "catenext", args: [] });
    expect(parseMcpLauncher(undefined, [], never)).toBeUndefined();
  });

  it.each([
    ["win32", SPACED_NODE, SPACED_SCRIPT],
    ["posix", "/Users/Jo Doe/.nvm/bin/node", "/Users/Jo Doe/catenext/dist/index.js"],
  ])("keeps spaced %s paths intact via --mcp-arg", (_name, node, script) => {
    expect(parseMcpLauncher(node, [script, "--flag"], never)).toEqual({
      command: node,
      args: [script, "--flag"],
    });
  });

  it("accepts a spaced program path that exists on disk without args", () => {
    expect(parseMcpLauncher(SPACED_NODE, [], () => true)).toEqual({
      command: SPACED_NODE,
      args: [],
    });
  });

  it("rejects legacy 'prog arg' strings with a correct example", () => {
    expect(() => parseMcpLauncher("node dist/index.js", [], never)).toThrow(/--mcp-arg/);
  });

  it("rejects --mcp-arg without --mcp-command", () => {
    expect(() => parseMcpLauncher(undefined, ["x"], never)).toThrow(McpConfigError);
  });

  it("shim error shows the --mcp-command/--mcp-arg example", () => {
    expect(() => entryFor("catenext.cmd", [], "win32")).toThrow(/--mcp-arg/);
  });
});
