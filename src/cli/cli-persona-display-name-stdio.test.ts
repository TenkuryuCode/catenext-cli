import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { slow } from "../test-helpers/slow.js";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

const h = createStdioHarness("catenext-persona-name-stdio-");

beforeAll(() => h.setupAll({ withGitTemplate: true }));
beforeEach(() => h.setupEach({ cloneGitTemplate: true }));
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

const stub = (alias: string) => join(h.root, ".claude", "agents", `${alias}.md`);

describe("CLI persona --display-name", () => {
  it(
    "stores, renders (escaped), shows in list/matrix, and clears; --no-sync skips regen",
    async () => {
      await h.seedProject(["claude-code"]);
      h.cli(["persona", "set", "be", "--role", "backend", "--rule", "r1"]);

      // --no-sync must not (re)generate stubs.
      h.cli([
        "persona",
        "set",
        "be",
        "--platform",
        "claude-code",
        "--display-name",
        "O'Sairi",
        "--no-sync",
      ]);
      const before = await readFile(stub("be"), "utf8");
      expect(before).not.toContain("O'Sairi");

      // Without --no-sync the stub is regenerated with the nickname, safely quoted.
      h.cli(["persona", "set", "be", "--platform", "claude-code", "--display-name", "O'Sairi"]);
      const md = await readFile(stub("be"), "utf8");
      expect(md).toContain("name: be\n");
      expect(md).toContain(
        `description: ${JSON.stringify(
          `Catenext persona "be" (O'Sairi, role backend). Use when asked "O'Sairi" or when the orchestrator delegates a brief for be. Executes one brief, then reports.`,
        )}`,
      );
      expect(md).toContain("**be** (nickname: O'Sairi; role: backend)");

      expect(h.cli(["persona", "list"])).toContain("claude-code=O'Sairi");
      const matrix = h.cli(["persona", "matrix", "--platform", "claude-code"]);
      expect(matrix).toContain("DISPLAY NAME");
      expect(matrix).toContain("O'Sairi");

      // Invalid names are rejected.
      expect(
        h.runCli(["persona", "set", "be", "--platform", "claude-code", "--display-name", "a\nb"])
          .status,
      ).not.toBe(0);
      expect(h.runCli(["persona", "set", "be", "--display-name", "X"]).status).not.toBe(0);

      // "inherit" clears.
      h.cli(["persona", "set", "be", "--platform", "claude-code", "--display-name", "inherit"]);
      const cleared = await readFile(stub("be"), "utf8");
      expect(cleared).not.toContain("O'Sairi");
      expect(cleared).toContain('Catenext persona \\"be\\" (role backend)');
    },
    slow(40_000),
  );
});
