import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpToolOutput } from "@catenext/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { blockingChecks } from "../test-helpers/doctor-probe.js";
import { slow } from "../test-helpers/slow.js";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

const h = createStdioHarness("catenext-ui-stdio-");

/**
 * Exit codes a UI command may return. A real `doctor` on win32 exits 1 for host warnings
 * (longpaths, runner ACLs); the --json run asserts that nothing else is blocking.
 */
function acceptableStatuses(args: readonly string[]): number[] {
  return args[0] === "doctor" && process.platform === "win32" ? [0, 1] : [0];
}

beforeAll(() => h.setupAll({ withGitTemplate: true }));
beforeEach(() => h.setupEach());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

describe("CLI stdio — validation, dry-run, NO_COLOR, and JSON output", () => {
  it("rejects index --impact --depth 4 at CLI boundary", () => {
    const invalidDepth = h.runCli(["index", "--impact", "src/core.ts", "--depth", "4"]);
    expect(invalidDepth.status).toBe(1);
    expect(invalidDepth.stderr).toContain("--impact hanya mendukung --depth 1-3");
  });

  it(
    "memvalidasi platform dan membatasi penulisan serta penghapusan",
    async () => {
      for (const command of ["init", "sync", "verify", "remove"]) {
        const result = h.runCli([command, "--platform", "unknown-platform"]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Platform tidak didukung");
      }
      const dryOut = h.cli([
        "init",
        "--platform",
        "claude-code,codex",
        "--platform",
        "cursor",
        "--dry-run",
      ]);
      expect(dryOut).toContain("(dry-run) SQLite seed");
      expect(dryOut).toContain("personas:");
      expect(dryOut).toContain("(dry-run) Stub agen");
      expect(dryOut).toMatch(/orchestrator\.(md|toml)/);
      expect(await readdir(h.root)).toEqual([]);
      await expect(readFile(join(h.root, ".catenext/catenext.sqlite"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      h.cli(["init", "--yes", "--platform", "claude-code,codex", "--platform", "cursor"]);
      await expect(readFile(join(h.root, ".codex/config.toml"), "utf8")).resolves.toContain(
        "catenext",
      );
      const cursor = await readFile(join(h.root, ".cursor/mcp.json"), "utf8");
      const claude = await readFile(join(h.root, ".mcp.json"), "utf8");
      h.cli(["verify", "--platform", "claude-code,codex", "--platform", "cursor"]);
      expect(h.runCli(["verify", "--platform", "antigravity"]).status).toBe(1);
      h.cli(["sync", "--platform", "antigravity", "--fix", "--dry-run"]);
      await expect(readFile(join(h.root, ".agents/mcp_config.json"), "utf8")).rejects.toMatchObject(
        {
          code: "ENOENT",
        },
      );
      const state = await readFile(join(h.root, ".catenext/catenext.sqlite")).catch(
        () => undefined,
      );
      h.cli(["remove", "--platform", "cursor", "--dry-run"]);
      expect(await readFile(join(h.root, ".cursor/mcp.json"), "utf8")).toBe(cursor);
      h.cli(["remove", "--platform", "cursor", "--yes"]);
      const cursorAfter = await readFile(join(h.root, ".cursor/mcp.json"), "utf8").catch(() => "");
      expect(cursorAfter).not.toContain('"catenext"');
      expect(await readFile(join(h.root, ".mcp.json"), "utf8")).toBe(claude);
      expect(
        await readFile(join(h.root, ".catenext/catenext.sqlite")).catch(() => undefined),
      ).toEqual(state);
      h.cli(["verify", "--platform", "claude-code"]);
      const perms = JSON.parse(h.cli(["permission", "--json"])) as {
        permissions: Array<{ action: string; principal: string }>;
      };
      expect(perms.permissions).toContainEqual({
        action: "upsert_persona",
        principal: "orchestrator",
      });
      h.cli(["permission", "revoke", "upsert_persona", "orchestrator"]);
      const permsAfter = JSON.parse(h.cli(["permission", "list", "--json"])) as {
        permissions: Array<{ action: string; principal: string }>;
      };
      expect(permsAfter.permissions).not.toContainEqual({
        action: "upsert_persona",
        principal: "orchestrator",
      });
    },
    slow(20_000),
  );

  it(
    "sync without --yes on non-TTY writes nothing; --yes applies; --json is pure JSON",
    async () => {
      await h.seedProject(["claude-code"]);
      const orchPath = join(h.root, ".claude/agents/orchestrator.md");
      const stale =
        "---\nname: orchestrator\ndescription: x\ndisallowedTools: MultiEdit\n---\n<!-- catenext:orchestrator -->\n";
      await writeFile(orchPath, stale, "utf8");

      const blocked = h.runCli(["sync", "--platform", "claude-code"]);
      expect(blocked.status).not.toBe(0);
      expect(blocked.stdout).toContain("pakai --yes");
      // The warning comes first, before any plan line, not buried at the end.
      expect(blocked.stderr.trimStart()).toMatch(/^! Tidak ada yang ditulis: \d+ file/m);
      expect(blocked.stderr).toContain("--yes");
      expect(await readFile(orchPath, "utf8")).toBe(stale);

      expect(h.runCli(["sync", "--help"]).stdout).toContain("exit code bernilai 1");

      const dryRun = h.runCli(["sync", "--platform", "claude-code", "--dry-run"]);
      expect(dryRun.status).toBe(0);
      expect(dryRun.stderr).not.toContain("Tidak ada yang ditulis");

      const jsonBlocked = h.runCli(["sync", "--platform", "claude-code", "--json"]);
      expect(jsonBlocked.status).not.toBe(0);
      expect(jsonBlocked.stderr).toContain("Tidak ada yang ditulis");
      const planned = JSON.parse(jsonBlocked.stdout) as {
        applied: boolean;
        needs_yes?: boolean;
        files: Array<{ path: string; action: string }>;
      };
      expect(planned.applied).toBe(false);
      expect(planned.needs_yes).toBe(true);
      expect(planned.files.map((f) => f.path.replace(/\\/g, "/"))).toContain(
        ".claude/agents/orchestrator.md",
      );
      expect(await readFile(orchPath, "utf8")).toBe(stale);

      const applied = JSON.parse(
        h.runCli(["sync", "--platform", "claude-code", "--yes", "--json"]).stdout,
      ) as { applied: boolean; next_steps: string[] };
      expect(applied.applied).toBe(true);
      expect(applied.next_steps.join(" ")).toContain("mulai ulang sesi claude");
      expect(await readFile(orchPath, "utf8")).not.toBe(stale);
    },
    slow(30_000),
  );

  it(
    "previews Claude agent stub changes in sync --dry-run without writing",
    async () => {
      await h.seedProject(["claude-code"]);
      const orchPath = join(h.root, ".claude/agents/orchestrator.md");
      const stale =
        "---\nname: orchestrator\ndescription: x\ndisallowedTools: MultiEdit\n---\n<!-- catenext:orchestrator -->\n";
      await writeFile(orchPath, stale, "utf8");

      const dryOut = h.cli(["sync", "--platform", "claude-code", "--dry-run"]);
      expect(dryOut.replace(/\\/g, "/")).toContain(".claude/agents/orchestrator.md");
      expect(dryOut).toContain("(dry-run) 1 file akan berubah. Tidak ada yang ditulis.");
      expect(await readFile(orchPath, "utf8")).toBe(stale);
    },
    slow(20_000),
  );

  it(
    "emits zero ANSI escapes under NO_COLOR/non-TTY and pure JSON under --json across UI commands",
    async () => {
      await h.setupEach({ cloneGitTemplate: true });

      const ansiPrefix = "\u001b[";
      const noColorEnv = { NO_COLOR: "1", FORCE_COLOR: "1" };

      // 1) init under NO_COLOR=1 (even with FORCE_COLOR=1) and non-TTY
      const initNoColor = h.runCli(["init", "--yes", "--platform", "claude-code"], undefined, {
        env: noColorEnv,
      });
      expect(initNoColor.status).toBe(0);
      expect(initNoColor.stdout).toContain("Langkah Berikut");
      expect(initNoColor.stdout).not.toContain(ansiPrefix);
      expect(initNoColor.stderr).not.toContain(ansiPrefix);

      const service = await h.seedProject(["claude-code"]);
      const { epic } = (await service.callTool("create_epic", {
        title: "UI regression epic",
      })) as McpToolOutput<"create_epic">;
      const { created } = (await service.callTool("create_tasks", {
        epic_id: epic.id,
        tasks: [
          {
            ref: "t1",
            title: "Regression check task 1",
            prompt_instruction: "Verify UI output 1",
            persona: "be",
            scope_files: ["src/a.ts"],
            verify_command: "pnpm test",
          },
          {
            ref: "t2",
            title: "Regression check task 2",
            prompt_instruction: "Verify UI output 2",
            persona: "fe",
            scope_files: ["src/b.ts"],
            verify_command: "pnpm test",
          },
        ],
      })) as McpToolOutput<"create_tasks">;
      expect(created).toHaveLength(2);
      for (const task of created) {
        await h.approveInProcess("approve_plan", task.task_id);
      }

      const uiCommands: string[][] = [
        ["board"],
        ["worktree", "list"],
        ["doctor"],
        ["epic", "run", "preview", epic.id, "--base", "main", "--check", "pnpm test"],
      ];

      for (const args of uiCommands) {
        // Non-TTY default
        const nonTty = h.runCli(args);
        expect(nonTty.status, `${args.join(" ")} non-TTY: ${nonTty.stderr}`).toBeOneOf(
          acceptableStatuses(args),
        );
        expect(nonTty.stdout, `${args.join(" ")} non-TTY stdout`).not.toContain(ansiPrefix);
        expect(nonTty.stderr, `${args.join(" ")} non-TTY stderr`).not.toContain(ansiPrefix);

        // NO_COLOR=1 with FORCE_COLOR=1
        const noColor = h.runCli(args, undefined, { env: noColorEnv });
        expect(noColor.status, `${args.join(" ")} NO_COLOR`).toBeOneOf(acceptableStatuses(args));
        expect(noColor.stdout, `${args.join(" ")} NO_COLOR stdout`).not.toContain(ansiPrefix);
        expect(noColor.stderr, `${args.join(" ")} NO_COLOR stderr`).not.toContain(ansiPrefix);

        // --json with FORCE_COLOR=1 must still emit pure valid JSON without banner or ANSI
        const jsonOut = h.runCli([...args, "--json"], undefined, { env: { FORCE_COLOR: "1" } });
        expect(jsonOut.status, `${args.join(" ")} --json`).toBeOneOf(acceptableStatuses(args));
        expect(jsonOut.stdout, `${args.join(" ")} --json stdout`).not.toContain(ansiPrefix);
        expect(jsonOut.stderr, `${args.join(" ")} --json stderr`).not.toContain(ansiPrefix);
        expect(() => JSON.parse(jsonOut.stdout)).not.toThrow();
        if (args[0] === "doctor") {
          const report = JSON.parse(jsonOut.stdout) as {
            checks: Array<{ id: string; status: string }>;
          };
          expect(blockingChecks(report.checks)).toEqual([]);
        }
      }
    },
    slow(45_000),
  );
});
