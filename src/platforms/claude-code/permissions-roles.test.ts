import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_TOOLS, type McpToolName, type McpToolOutput } from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CLAUDE_ALLOW_RULES,
  CLAUDE_ASK_BASH_RULES,
  CLAUDE_ASK_RULES,
  CLAUDE_DENY_RULES,
  CLAUDE_DENY_RULES_RETIRED,
  CLAUDE_ENABLED_SERVERS,
  CLAUDE_SERVER_RULES,
  isManagedAskRule,
  isManagedPermissionRule,
  ORCHESTRATOR_DISALLOWED_TOOLS,
  parseMcpRule,
  personaDisallowedTools,
  roleOfServer,
  ruleMatchesRole,
} from "../../init/claude-rules.js";
import { type McpRole, toolsForRole } from "../../mcp/catalog.js";
import { getPath } from "../../test-helpers/env-path.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import { slow } from "../../test-helpers/slow.js";
import { getTestBundlePath } from "../../test-helpers/stdio-helpers.js";

let scratch: string;
let gitConfig: string;
let fixtureDir: string;
let root: string;
let entry: string;
let env: Record<string, string>;

beforeAll(async () => {
  entry = getTestBundlePath();
  scratch = await realpath(await mkdtemp(join(tmpdir(), "catenext-perm-roles-")));
  gitConfig = join(scratch, "gitconfig");
  await writeFile(gitConfig, "");
});

beforeEach(async () => {
  fixtureDir = await mkdtemp(join(scratch, "case-"));
  root = join(fixtureDir, "project");
  const home = join(fixtureDir, "home");
  await Promise.all([mkdir(root), mkdir(home)]);
  env = {
    PATH: getPath(),
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_offline: "true",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
});

afterEach(async () => {
  if (fixtureDir) await rmTemp(fixtureDir);
});

afterAll(async () => {
  if (scratch) await rmTemp(scratch);
});

/** Follow MCP `tools/list` cursors until absent so role catalogs are read in full. */
async function listAllTools(client: {
  listTools: (params?: { cursor?: string }) => Promise<{ tools: Tool[]; nextCursor?: string }>;
}): Promise<{ tools: Tool[] }> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...res.tools);
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return { tools };
}

function runCli(args: string[], extraEnv?: Record<string, string>) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    env: extraEnv ? { ...env, ...extraEnv } : env,
    encoding: "utf8",
    timeout: slow(15_000),
  });
  if (result.error) throw result.error;
  return result;
}

function cli(args: string[]): string {
  const result = runCli(args);
  if (result.status !== 0) {
    throw new Error(
      `catenext ${args.join(" ")} exited ${result.status}:\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

function cliJson<N extends McpToolName>(name: N, args: string[]): McpToolOutput<N> {
  return MCP_TOOLS[name].output.parse(JSON.parse(cli([...args, "--json"]))) as McpToolOutput<N>;
}

function initGitProject() {
  execFileSync("git", ["init", "-b", "main"], { cwd: root, env, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: root, env, stdio: "ignore" },
  );
  cli(["init", "--yes", "--platform", "claude-code"]);
}

async function withMcp(
  args: string[],
  run: (client: Client) => Promise<void>,
  command = process.execPath,
) {
  const client = new Client({ name: "catenext-perm-roles-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command,
    args,
    cwd: env.HOME,
    env,
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    await run(client);
  } finally {
    await client.close();
    await transport.close();
  }
}

async function mcp<N extends McpToolName>(
  client: Client,
  name: N,
  args: Record<string, unknown> = {},
): Promise<McpToolOutput<N>> {
  const result = await client.callTool({ name, arguments: args });
  const first = z
    .object({ type: z.literal("text"), text: z.string() })
    .safeParse(Array.isArray(result.content) ? result.content[0] : undefined);
  if (!first.success) throw new Error(`MCP ${name} did not return text`);
  if (result.isError) throw new Error(first.data.text);
  return MCP_TOOLS[name].output.parse(JSON.parse(first.data.text)) as McpToolOutput<N>;
}

function parseDisallowedTools(markdown: string): string[] {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/m.exec(markdown);
  if (!match?.[1]) throw new Error("Missing YAML frontmatter");
  const line = match[1]
    .split(/\r?\n/)
    .find((entryLine) => entryLine.startsWith("disallowedTools:"));
  if (!line) throw new Error("Missing disallowedTools in frontmatter");
  const raw = line.slice("disallowedTools:".length).trim();
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

describe("Claude Code permissions & MCP role stdio contracts (ADR v3)", () => {
  it(
    "exposes exact tools/list per MCP role over stdio (with and without --allow-crud)",
    async () => {
      initGitProject();
      const cases: Array<{ role: McpRole; allowCrud: boolean }> = [
        { role: "orchestrator", allowCrud: false },
        { role: "orchestrator", allowCrud: true },
        { role: "worker", allowCrud: false },
        { role: "worker", allowCrud: true },
        { role: "reviewer", allowCrud: false },
        { role: "reviewer", allowCrud: true },
      ];

      for (const { role, allowCrud } of cases) {
        const flags = [entry, "mcp", "--root", root, "--role", role];
        if (allowCrud) flags.push("--allow-crud");
        await withMcp(flags, async (client) => {
          const listed = (await listAllTools(client)).tools.map((tool) => tool.name).sort();
          const expected = [...toolsForRole(role, allowCrud)].sort();
          expect(listed, `role=${role} allowCrud=${allowCrud}`).toEqual(expected);
        });
      }
    },
    slow(30_000),
  );

  it("enforces the ADR v3 permission matrix invariant with exact counts and zero wildcards", () => {
    expect(CLAUDE_ENABLED_SERVERS).toEqual(["catenext", "catenext-worker"]);
    expect(CLAUDE_SERVER_RULES.catenext.allow).toHaveLength(19);
    expect(CLAUDE_SERVER_RULES.catenext.ask).toHaveLength(12);
    expect(CLAUDE_SERVER_RULES["catenext-worker"].allow).toHaveLength(18);
    expect(CLAUDE_SERVER_RULES["catenext-worker"].ask).toEqual([]);
    expect(CLAUDE_ALLOW_RULES).toHaveLength(19 + 18);
    expect(CLAUDE_ASK_BASH_RULES).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
    ]);
    expect(CLAUDE_ASK_RULES).toHaveLength(14);
    expect(CLAUDE_DENY_RULES).toHaveLength(8);
    expect(CLAUDE_DENY_RULES_RETIRED).toEqual([...CLAUDE_ASK_BASH_RULES]);

    const managedMcpRules = [
      ...CLAUDE_SERVER_RULES.catenext.allow,
      ...CLAUDE_SERVER_RULES.catenext.ask,
      ...CLAUDE_SERVER_RULES["catenext-worker"].allow,
    ];
    for (const rule of managedMcpRules) {
      expect(rule).not.toContain("*");
      expect(isManagedPermissionRule(rule), rule).toBe(true);
      expect(ruleMatchesRole(rule), rule).toBe(true);
      const parsed = parseMcpRule(rule);
      expect(parsed).not.toBeNull();
      const role = parsed ? roleOfServer(parsed.server) : null;
      expect(role).not.toBeNull();
      if (parsed && role) {
        expect(toolsForRole(role)).toContain(parsed.tool);
      }
    }
    for (const rule of CLAUDE_ASK_RULES) {
      expect(isManagedAskRule(rule), rule).toBe(true);
    }
  });

  it(
    "generates matching .mcp.json, settings files, .gitignore, and agent stubs on fresh init",
    async () => {
      initGitProject();

      const mcpJsonSchema = z.object({
        mcpServers: z.object({
          catenext: z.object({ command: z.string(), args: z.array(z.string()) }),
          "catenext-worker": z.object({ command: z.string(), args: z.array(z.string()) }),
        }),
      });
      const mcpJson = mcpJsonSchema.parse(
        JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")),
      );
      expect(mcpJson.mcpServers.catenext.args).toContain("--role");
      expect(mcpJson.mcpServers.catenext.args).toContain("orchestrator");
      expect(mcpJson.mcpServers["catenext-worker"].args).toContain("--role");
      expect(mcpJson.mcpServers["catenext-worker"].args).toContain("worker");

      await withMcp(
        mcpJson.mcpServers.catenext.args,
        async (client) => {
          const names = (await listAllTools(client)).tools.map((t) => t.name).sort();
          expect(names).toEqual([...toolsForRole("orchestrator")].sort());
        },
        mcpJson.mcpServers.catenext.command,
      );
      await withMcp(
        mcpJson.mcpServers["catenext-worker"].args,
        async (client) => {
          const names = (await listAllTools(client)).tools.map((t) => t.name).sort();
          expect(names).toEqual([...toolsForRole("worker")].sort());
        },
        mcpJson.mcpServers["catenext-worker"].command,
      );

      const localSettings = z
        .object({
          enabledMcpjsonServers: z.array(z.string()),
          permissions: z.object({
            allow: z.array(z.string()),
            ask: z.array(z.string()),
          }),
        })
        .parse(JSON.parse(await readFile(join(root, ".claude/settings.local.json"), "utf8")));
      expect(localSettings.enabledMcpjsonServers).toEqual([...CLAUDE_ENABLED_SERVERS]);
      expect(localSettings.permissions.allow).toEqual([...CLAUDE_ALLOW_RULES]);
      expect(localSettings.permissions.ask).toEqual([...CLAUDE_ASK_RULES]);

      const sharedSettings = z
        .object({
          permissions: z.object({
            deny: z.array(z.string()),
            ask: z.array(z.string()).optional(),
          }),
        })
        .parse(JSON.parse(await readFile(join(root, ".claude/settings.json"), "utf8")));
      expect(sharedSettings.permissions.deny).toEqual([...CLAUDE_DENY_RULES]);
      expect(sharedSettings.permissions.ask ?? []).toEqual([...CLAUDE_ASK_BASH_RULES]);
      for (const retired of CLAUDE_DENY_RULES_RETIRED) {
        expect(sharedSettings.permissions.deny).not.toContain(retired);
      }

      const gitignore = await readFile(join(root, ".gitignore"), "utf8");
      expect(gitignore).toContain(".claude/settings.local.json");

      const agentsDir = join(root, ".claude/agents");
      const agentFiles = (await readdir(agentsDir)).filter((f) => f.endsWith(".md")).sort();
      expect(agentFiles).toContain("orchestrator.md");

      const readOnlyPersonas = new Set(["architect.md", "reviewer.md", "scribe.md"]);
      const implementerPersonas = new Set(["be.md", "dx.md", "security.md", "tester.md"]);
      for (const file of agentFiles) {
        const content = await readFile(join(agentsDir, file), "utf8");
        const disallowed = parseDisallowedTools(content);
        if (file === "orchestrator.md") {
          expect(disallowed).toEqual([...ORCHESTRATOR_DISALLOWED_TOOLS]);
        } else if (readOnlyPersonas.has(file)) {
          expect(disallowed).toEqual(personaDisallowedTools(true));
        } else if (implementerPersonas.has(file)) {
          expect(disallowed).toEqual(personaDisallowedTools(false));
        }
      }
    },
    slow(30_000),
  );

  it(
    "blocks approval bypass attempts and prunes retired deny rules on sync --fix (ADR v3)",
    async () => {
      initGitProject();

      const { epic } = cliJson("create_epic", ["epic", "create", "Bypass test"]);
      const {
        created: [task],
      } = cliJson("create_tasks", [
        "task",
        "create",
        "--epic",
        epic.id,
        "--title",
        "Gate check",
        "--prompt",
        "Original plan",
      ]);
      if (!task) throw new Error("Missing created task");
      const taskId = task.task_id;

      const getSnapshot = () => {
        const brief = cliJson("session_brief", ["brief"]);
        const card = brief.pending_approvals.find((row) => row.task_id === taskId);
        if (!card?.approval_snapshot) throw new Error("Missing approval_snapshot");
        return card.approval_snapshot;
      };
      const getStatus = () =>
        cliJson("get_project_board", ["board", "--task", taskId]).tasks[0]?.status;

      const snap1 = getSnapshot();

      // 1. Missing --if-snapshot and unsupported bypass flags (--force / env overrides) must fail.
      expect(runCli(["task", "approve", taskId, "--json"]).status).toBe(1);
      expect(runCli(["review", "approve", taskId, "--json"]).status).toBe(1);
      expect(runCli(["task", "approve", taskId, "--if-snapshot", snap1, "--force"]).status).toBe(1);
      expect(
        runCli(["task", "approve", taskId, "--json"], { CATENEXT_APPROVE: "1", CI: "true" }).status,
      ).toBe(1);
      expect(getStatus()).toBe("DRAFT");

      // 2. Malformed --if-snapshot values must fail with [invalid_input].
      for (const bad of ["deadbeef", snap1.toUpperCase(), `${"a".repeat(63)}z`]) {
        const res = runCli(["task", "approve", taskId, "--if-snapshot", bad]);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("[invalid_input]");
      }
      expect(getStatus()).toBe("DRAFT");

      // 3. Modifying the task invalidates the prior snapshot in the SQLite tx check.
      await withMcp(
        [entry, "mcp", "--root", root, "--role", "orchestrator", "--allow-crud"],
        async (client) => {
          await mcp(client, "update_task", { task_id: taskId, prompt_instruction: "Updated plan" });
          await expect(
            mcp(client, "manage_task", {
              task_id: taskId,
              action: "approve_plan",
              caller: "human",
              confirmed: true,
              approval_snapshot: getSnapshot(),
            }),
          ).rejects.toThrow(/catenext task approve/);
        },
      );
      const staleRes = runCli(["task", "approve", taskId, "--if-snapshot", snap1]);
      expect(staleRes.status).toBe(1);
      expect(staleRes.stderr).toContain("[snapshot_changed]");
      expect(getStatus()).toBe("DRAFT");

      // 4. Cross-phase snapshot (plan snapshot passed to review approve) must fail.
      const snap2 = getSnapshot();
      const wrongPhase = runCli(["review", "approve", taskId, "--if-snapshot", snap2]);
      expect(wrongPhase.status).toBe(1);
      expect(wrongPhase.stderr).toContain("[snapshot_changed]");

      // 5. The removed `catenext approve` queue is an unknown command and never changes state.
      for (const env of [{}, { CLAUDECODE: "1" }] as Record<string, string>[]) {
        const queueRes = runCli(["approve"], env);
        expect(queueRes.status).not.toBe(0);
        expect(`${queueRes.stdout}${queueRes.stderr}`).toMatch(/unknown command/i);
      }
      expect(getStatus()).toBe("DRAFT");

      // 5b. With --if-snapshot, task approve runs directly in non-TTY / agent host without --yes or prompt.
      const approvedCli = runCli(["task", "approve", taskId, "--if-snapshot", snap2, "--json"], {
        CLAUDECODE: "1",
      });
      expect(approvedCli.status).toBe(0);
      expect(JSON.parse(approvedCli.stdout)).toMatchObject({ status: "TODO" });
      expect(getStatus()).toBe("TODO");

      // 5c. Replaying the same snapshot is refused even with --yes.
      const replayRes = runCli(
        ["task", "approve", taskId, "--if-snapshot", snap2, "--yes", "--json"],
        { CLAUDECODE: "1" },
      );
      expect(replayRes.status).toBe(1);
      expect(JSON.parse(replayRes.stdout)).toMatchObject({
        error: { code: "snapshot_changed" },
      });

      // 6. sync --fix prunes retired approve deny rules from .claude/settings.json.
      const settingsPath = join(root, ".claude/settings.json");
      const existing = JSON.parse(await readFile(settingsPath, "utf8")) as {
        permissions: { deny: string[] };
      };
      existing.permissions.deny.push(...CLAUDE_DENY_RULES_RETIRED);
      await writeFile(settingsPath, `${JSON.stringify(existing, null, 2)}\n`);

      cli(["sync", "--fix", "--yes"]);
      const cleaned = JSON.parse(await readFile(settingsPath, "utf8")) as {
        permissions: { deny: string[] };
      };
      expect(cleaned.permissions.deny).toEqual([...CLAUDE_DENY_RULES]);
    },
    slow(45_000),
  );
});
