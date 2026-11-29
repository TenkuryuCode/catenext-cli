import { execFileSync, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaimTaskInput,
  MCP_TOOLS,
  type McpToolName,
  type McpToolOutput,
  type PlatformId,
} from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, vi } from "vitest";
import { z } from "zod";
import { planSubagents } from "../agents/subagents.js";
import { approveWithHumanGate, injectApprovalTty } from "../commands/shared.js";
import type { ApprovalAction } from "../core/approval-policy.js";
import { readConfig } from "../core/config.js";
import { applyInit, planInit } from "../init/index.js";
import { applyFileEdits } from "../init/maintenance.js";
import { LocalService } from "../service/index.js";
import { getPath } from "./env-path.js";
import { createGitTemplate, type GitTemplate } from "./git-template.js";
import { rmTemp } from "./rm-temp.js";
import { slow } from "./slow.js";

export function getTestBundlePath(): string {
  const entry = process.env.CATENEXT_TEST_BUNDLE;
  if (!entry) {
    throw new Error("CATENEXT_TEST_BUNDLE is not set; ensure vitest globalSetup is configured.");
  }
  return entry;
}

export const worktreeListSchema = z.object({
  worktrees: z.array(
    z.object({
      path: z.string(),
      branch: z.string().nullable(),
      status: z.string(),
      eligible: z.boolean(),
      managed: z.boolean(),
      current: z.boolean(),
      prunable: z.boolean(),
    }),
  ),
});

export const pruneReportSchema = worktreeListSchema.extend({
  apply: z.boolean(),
  removed: z.array(z.string()),
  skipped: z.array(z.string()),
});

export const doctorReportSchema = z.object({
  ok: z.boolean(),
  checks: z.array(z.object({ id: z.string(), status: z.string(), message: z.string() })),
});

export interface StdioHarness {
  readonly scratch: string;
  readonly gitConfig: string;
  readonly fixtureDir: string;
  readonly root: string;
  readonly entry: string;
  readonly env: Record<string, string>;
  setupAll: (options?: { withGitTemplate?: boolean }) => Promise<void>;
  setupEach: (options?: { cloneGitTemplate?: boolean }) => Promise<void>;
  teardownEach: () => Promise<void>;
  teardownAll: () => Promise<void>;
  runCli: (
    args: string[],
    input?: string,
    options?: { cwd?: string; command?: string; timeout?: number; env?: Record<string, string> },
  ) => SpawnSyncReturns<string>;
  cli: (
    args: string[],
    input?: string,
    options?: { cwd?: string; command?: string; timeout?: number; env?: Record<string, string> },
  ) => string;
  cliJson: <N extends McpToolName>(
    name: N,
    args: string[],
    input?: string,
    options?: { cwd?: string; command?: string; timeout?: number; env?: Record<string, string> },
  ) => McpToolOutput<N>;
  git: (...args: string[]) => string;
  readClaudeLaunch: () => Promise<{ command: string; args: string[] }>;
  mcp: <N extends McpToolName>(
    client: Client,
    name: N,
    args?: Record<string, unknown>,
  ) => Promise<McpToolOutput<N>>;
  withMcp: (
    flags: string[],
    run: (client: Client) => Promise<void>,
    launch?: { command: string; args: string[] },
  ) => Promise<void>;
  approveInProcess: (
    action: ApprovalAction,
    taskId: string,
  ) => Promise<McpToolOutput<"manage_task">>;
  approveWithTty: (
    action: ApprovalAction,
    taskId: string,
    ifSnapshot: string,
    answer?: string,
  ) => Promise<{ prompts: string[]; result: McpToolOutput<"manage_task"> }>;
  initWorktreeProject: (
    platforms?: readonly PlatformId[],
  ) => Promise<(title: string) => Promise<string>>;
  seedProject: (platforms?: readonly PlatformId[]) => Promise<LocalService>;
  claimNew: (id: string, name: string) => z.infer<ReturnType<typeof claimNewSchema>>;
  doctor: (...flags: string[]) => { report: z.infer<typeof doctorReportSchema>; stdout: string };
}

function claimNewSchema() {
  const worktree = ClaimTaskInput.shape.worktree.unwrap().required();
  return MCP_TOOLS.claim_task.output.extend({ worktree });
}

export function createStdioHarness(prefix = "catenext-stdio-"): StdioHarness {
  let scratch = "";
  let gitConfig = "";
  let fixtureDir = "";
  let root = "";
  let env: Record<string, string> = {};
  let gitTemplate: GitTemplate | null = null;
  const entry = getTestBundlePath();

  const harness: StdioHarness = {
    get scratch() {
      return scratch;
    },
    get gitConfig() {
      return gitConfig;
    },
    get fixtureDir() {
      return fixtureDir;
    },
    get root() {
      return root;
    },
    get entry() {
      return entry;
    },
    get env() {
      return env;
    },

    async setupAll({ withGitTemplate = true } = {}) {
      scratch = await realpath(await mkdtemp(join(tmpdir(), prefix)));
      gitConfig = join(scratch, "gitconfig");
      await writeFile(gitConfig, "");
      if (withGitTemplate) {
        gitTemplate = await createGitTemplate({
          files: {},
          commitMessage: "Worktree fixture",
          env: {
            PATH: getPath(),
            GIT_CONFIG_GLOBAL: gitConfig,
            GIT_CONFIG_NOSYSTEM: "1",
          },
        });
      }
    },

    async setupEach({ cloneGitTemplate = false } = {}) {
      fixtureDir = await mkdtemp(join(scratch, "test-"));
      root = join(fixtureDir, "project");
      const home = join(fixtureDir, "home");
      await Promise.all([
        cloneGitTemplate && gitTemplate ? gitTemplate.cloneTo(root) : mkdir(root),
        mkdir(home),
      ]);
      env = {
        PATH: getPath(),
        HOME: home,
        USERPROFILE: home,
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        npm_config_offline: "true",
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      };
    },

    async teardownEach() {
      await rmTemp(fixtureDir);
    },

    async teardownAll() {
      if (gitTemplate) {
        await gitTemplate.cleanup();
        gitTemplate = null;
      }
      await rmTemp(scratch);
    },

    runCli(
      args,
      input,
      { cwd = root, command = process.execPath, timeout = slow(15_000), env: extraEnv } = {},
    ) {
      const result = spawnSync(command, [entry, ...args], {
        cwd,
        env: extraEnv ? { ...env, ...extraEnv } : env,
        encoding: "utf8",
        input,
        timeout,
      });
      if (result.error) throw result.error;
      return result;
    },

    cli(args, input, options) {
      const result = harness.runCli(args, input, options);
      if (result.status !== 0) {
        throw new Error(
          `catenext ${args.join(" ")} exited ${result.status}:\n${result.stdout}\n${result.stderr}`,
        );
      }
      return result.stdout;
    },

    cliJson(name, args, input, options) {
      return MCP_TOOLS[name].output.parse(
        JSON.parse(harness.cli([...args, "--json"], input, options)),
      ) as McpToolOutput<typeof name>;
    },

    git(...args) {
      return execFileSync("git", args, {
        cwd: root,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    },

    async readClaudeLaunch() {
      const schema = z.object({
        mcpServers: z.object({
          catenext: z.object({ command: z.string(), args: z.array(z.string()) }),
        }),
      });
      return schema.parse(JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"))).mcpServers
        .catenext;
    },

    async mcp(client, name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const first = z
        .object({ type: z.literal("text"), text: z.string() })
        .safeParse(Array.isArray(result.content) ? result.content[0] : undefined);
      if (result.isError) throw new Error(first.success ? first.data.text : "MCP tool error");
      const payload =
        result.structuredContent ?? (first.success ? JSON.parse(first.data.text) : undefined);
      if (payload === undefined) throw new Error(`MCP ${name} did not return payload`);
      return MCP_TOOLS[name].output.parse(payload) as McpToolOutput<typeof name>;
    },

    async withMcp(flags, run, launch) {
      const client = new Client({ name: "catenext-integration-fixture", version: "1.0.0" });
      const transport = new StdioClientTransport({
        command: launch?.command ?? process.execPath,
        args: launch ? launch.args : [entry, "mcp", "--root", root, ...flags],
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
    },

    async approveInProcess(action, taskId) {
      const service = new LocalService(root, await readConfig(root));
      return await service.callTool("manage_task", { action, task_id: taskId });
    },

    async approveWithTty(action, taskId, ifSnapshot, answer = "y") {
      const prompts: string[] = [];
      const lines: string[] = [];
      injectApprovalTty({
        isTTY: true,
        ask: async (question) => {
          prompts.push(question);
          return answer;
        },
      });
      const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
      try {
        const service = new LocalService(root, await readConfig(root));
        await approveWithHumanGate(service, action, taskId, { ifSnapshot, json: true });
      } finally {
        log.mockRestore();
        injectApprovalTty(undefined);
      }
      const out: unknown = JSON.parse(lines.at(-1) ?? "null");
      const failed = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
      const error = failed.safeParse(out);
      if (error.success) {
        process.exitCode = undefined;
        throw Object.assign(new Error(error.data.error.message), { code: error.data.error.code });
      }
      return { prompts, result: MCP_TOOLS.manage_task.output.parse(out) };
    },

    async seedProject(platforms = ["claude-code"]) {
      const changes = await planInit({
        root,
        platforms,
        mcpCommand: { command: process.execPath, args: [entry, "mcp"] },
      });
      await applyInit(root, changes);
      const config = await readConfig(root);
      const service = new LocalService(root, config);
      await service.ensureSeed({
        platforms: [...platforms],
        locale: "en",
        personaSeed: "default",
        stack: config.stack ?? [],
      });
      const personas = (await service.callTool("list_personas", {})).personas;
      const sub = await planSubagents(root, personas, [...platforms], {
        stack: config.stack ?? [],
        repoName: config.repo_name,
        layout: config.layout,
      });
      if (sub.edits.length) {
        await applyFileEdits(root, sub.edits);
      }
      return service;
    },

    async initWorktreeProject(platforms = ["claude-code"]) {
      if (gitTemplate) {
        await gitTemplate.cloneTo(root);
      } else {
        harness.git("init", "-b", "main");
        harness.git(
          "-c",
          "user.name=Catenext Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "Worktree fixture",
        );
      }
      const service = await harness.seedProject(platforms);
      const { epic } = (await service.callTool("create_epic", {
        title: "Worktree fixture",
      })) as McpToolOutput<"create_epic">;
      let seq = 0;
      return async (title: string) => {
        seq += 1;
        const { created } = (await service.callTool("create_tasks", {
          epic_id: epic.id,
          tasks: [{ ref: `t-${seq}`, title, prompt_instruction: "Synthetic task" }],
        })) as McpToolOutput<"create_tasks">;
        const task = created[0];
        if (!task) throw new Error("Missing worktree fixture task");
        await service.callTool("manage_task", { action: "approve_plan", task_id: task.task_id });
        return task.task_id;
      };
    },

    claimNew(id, name) {
      return claimNewSchema().parse(
        JSON.parse(
          harness.cli([
            "claim",
            id,
            "--create-worktree",
            "--branch",
            `feat/${name}`,
            "--path",
            `../${name}`,
            "--json",
          ]),
        ),
      );
    },

    doctor(...flags) {
      const result = harness.runCli(["doctor", "--json", ...flags]);
      const report = doctorReportSchema.parse(JSON.parse(result.stdout));
      expect(result.status).toBe(report.ok ? 0 : 1);
      return { report, stdout: result.stdout };
    },
  };

  return harness;
}
