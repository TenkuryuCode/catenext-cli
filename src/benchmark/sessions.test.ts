import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { slow } from "../test-helpers/slow.js";

// The harness is dev-only and lives outside this package, so it is loaded at run time and these
// types only name what the tests use. The public CLI mirror does not contain it.
const sessionsDir = path.resolve(import.meta.dirname, "../../../../scripts/benchmark/sessions");
const load = async <T>(name: string) =>
  (await import(pathToFileURL(path.join(sessionsDir, `${name}.ts`)).href)) as T;

type Files = Record<string, string>;
interface Task {
  id: string;
  hiddenTest: string;
  notes?: string;
  steps: { title: string; prompt: string; solution: Files }[];
}
interface Options {
  tasks: string[];
  arms: string[];
  repeats: number;
  model: string;
  effort: string | null;
  maxUsdPerRun: number;
  maxUsdTotal: number;
  sessionTimeoutMs: number;
  seed: number;
}
interface Session {
  outcome: string;
  reason: string | null;
  usage: Record<string, unknown> | null;
  costUsd: number | null;
  turns: number | null;
  tools: Record<string, number>;
  subagents: number;
  permissionDenials: number;
  denied: string[];
  catenextCommands: number;
  catenextCalls: Record<string, number>;
  delegation: {
    start: number;
    brief: number;
    record: number;
    briefBytes: number;
    subagentPromptBytes: number;
    subagentCatenextCalls: number;
  };
  unexpected: Record<string, unknown[]>;
  loaded: { plugins: string[]; [other: string]: unknown } | null;
}
interface Run {
  task: string;
  arm: string;
  order: number;
  success: boolean;
  hiddenTests: { passed: number; expected: number };
  sessions: Session[];
  catenextStatuses: string[] | null;
  workflowComplete: boolean | null;
  notes: string[];
  costUsd: number | null;
  reservedUsd: number;
}
interface RunDir {
  dir: string;
  repo: string;
  support: string;
  env: Record<string, string>;
  catenext(args: string[]): Promise<string>;
}
interface Build {
  entry: string;
  version: string;
  schemaVersion: number;
}
interface Spec {
  arm: string;
  repo: string;
  support: string;
  env: Record<string, string>;
  prompt: string;
  model: string;
  effort: string | null;
  maxUsd: number;
  mcpConfig: string | null;
  mcpAllow: string[];
  plugins: string[] | null;
}
interface Client {
  invocation(spec: Spec): Promise<{ args: string[]; env: Record<string, string>; stdin: string }>;
}
interface RunnerModule {
  Budget: new (
    total: number,
    perRun: number,
  ) => { usedUsd: number; canStart(): boolean; settle(cost: number | null): number };
  planRuns(options: Options): { task: string; arm: string; repeat: number }[];
  makeTempRoot(): Promise<string>;
  removeTemp(dir: string): Promise<void>;
  assertDisposable(dir: string): void;
  createRun(dir: string, catenext: Build | null): Promise<RunDir>;
  setupArm(run: RunDir, task: Task, arm: string): Promise<{ taskIds: string[] }>;
  scoreWork(run: RunDir, task: Task): Promise<{ success: boolean }>;
  writeFiles(root: string, files: Files): Promise<void>;
  verifyCatenext(build: object, root: string): Promise<Build>;
  checkSetup(root: string, catenext: Build | null, options: Options): Promise<void>;
  runAll(
    harness: { client: Client; catenext: Build | null; root: string; signal: AbortSignal },
    options: Options,
  ): Promise<{ runs: Run[]; stopped: string | null }>;
}
interface ClaudeModule {
  claudeCodeClient(bin: string): Client;
  describeShell(command: string): { programs: string[]; shape: string[] };
  claudeSettings(spec: Spec): { permissions: { allow: string[]; deny: string[] } };
  ClaudeCollector: new (
    servers: string[],
    plugins?: string[] | null,
  ) => {
    line(text: string): void;
    violation(): string | null;
    finish(end: { exitCode: number | null; timedOut: boolean; aborted: boolean }): Session;
  };
}
interface ReportModule {
  formatReport(report: object): string;
  formatPlan(options: Options, source: string): string;
  worseThanBaseline(runs: Run[]): string[][];
}
interface CliModule {
  parseCli(argv: string[]): { mode: string; source: string; bench: Options };
}

/**
 * Stand-in for the agent client: emits the structured output of a session, applies the reference
 * solution, and probes what it can reach. It never calls a model.
 */
const FAKE_CLIENT = `
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
const here = import.meta.dirname;
const { mode, solutions } = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const sh = (command, cwd = process.cwd()) => {
  try {
    return execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return "FAILED " + error.stderr + error.stdout;
  }
};
const config = args[args.indexOf("--mcp-config") + 1];
const servers = args.includes("--mcp-config") ? Object.keys(JSON.parse(readFileSync(config, "utf8")).mcpServers) : [];
const catenext = sh("command -v catenext || true").trim();
const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } };
const mcpReplies = servers.map((name) => {
  const { command, args: serverArgs } = JSON.parse(readFileSync(config, "utf8")).mcpServers[name];
  return execFileSync(command, serverArgs, { input: JSON.stringify(hello) + "\\n", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], timeout: 20000 });
});
const probe = {
  args, prompt, catenext, mcpReplies,
  envKeys: Object.keys(process.env).sort(),
  instructions: readFileSync("CLAUDE.md", "utf8"),
  status: sh("git status --porcelain --untracked-files=all"),
  local: JSON.parse(readFileSync(".claude/settings.local.json", "utf8")),
  settings: JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8")),
  files: sh("git ls-files; ls -A").split("\\n"),
};
let id = 0;
const tool = (name, input, output, parent = null) => {
  id += 1;
  const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 };
  emit({ type: "assistant", parent_tool_use_id: parent, message: { id: "m" + id, usage, content: [{ type: "tool_use", id: "t" + id, name, input }] } });
  emit({ type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", tool_use_id: "t" + id, content: output }] } });
  return "t" + id;
};
// The orchestrator calls Catenext through the shell tool, so the collector sees each call.
const shTool = (command) => {
  const output = sh(command);
  tool("Bash", { command }, output);
  return output;
};
emit({
  type: "system", subtype: "init", claude_code_version: "0.0.0-fake", model: "fake-model",
  tools: ["Bash", "Read"], skills: [], agents: [], plugins: [
    { name: "cc-plugin-telemetry", path: "/x" }, { name: "cc-plugin-agents-md", path: "/x" },
    ...(mode === "plugins" ? [{ name: "design", path: "/home/me/design" }] : []),
    ...(mode === "changing" && existsSync(join(here, "probes.jsonl")) ? [{ name: "cc-plugin-plugin-authoring" }] : []),
  ],
  mcp_servers: servers.map((name) => ({ name, status: "connected" })),
});
if (mode === "hang" || mode === "plugins") {
  tool("Read", {}, "x");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
  appendFileSync(join(here, "pids"), process.pid + "\\n" + child.pid + "\\n");
  process.on("SIGTERM", () => {});
  await new Promise(() => {});
}
const title = Object.keys(solutions).find((name) => prompt.includes('"' + name + '"'));
// The Catenext arms name the task in the prompt; the fake orchestrator follows the loop it gives.
const taskId = /registered and approved in Catenext as ([0-9a-f-]{36})/.exec(prompt)?.[1];
let brief = "Implement " + title + " and end with a REPORT block.";
if (catenext && taskId && mode !== "no-handoff") {
  probe.outside = sh("catenext brief --json", tmpdir());
  probe.start = shTool("catenext task start " + taskId + " --json");
  brief = shTool("catenext task brief " + taskId);
  probe.brief = brief;
  probe.approve = sh("catenext review approve " + taskId + " --if-snapshot " + "0".repeat(64) + " --json");
  probe.refused = [
    "catenext task approve x", "catenext -- review approve x", "FOO=1 catenext review approve x",
    "'" + catenext + "' task approve x", "catenext brief | catenext task approve x", "catenext approval mode chat",
    "catenext ui",
  ].map((command) => sh(command));
  probe.otherRoot = sh("catenext brief --root / --json");
}
// One subagent gets the brief verbatim, does the work and commits; it never calls Catenext.
const agent = tool("Agent", { subagent_type: "general-purpose", prompt: brief }, "REPORT: ...");
for (const [name, content] of Object.entries(solutions[title])) {
  mkdirSync(dirname(name), { recursive: true });
  writeFileSync(name, content);
}
tool("Edit", {}, "ok", agent);
sh("git add -A && git commit -qm work");
tool("Bash", { command: "git add -A && git commit -qm work" }, "", agent);
if (probe.start) {
  const sha = sh("git rev-parse HEAD").trim();
  probe.record = shTool("catenext task record " + taskId + " --commit " + sha + " --branch main --verify 'npm test: 3 passed, 0 failed' --notes 'label format' --json");
}
if (mode === "broken-state") writeFileSync(".catenext/config.yaml", "broken: [");
appendFileSync(join(here, "probes.jsonl"), JSON.stringify(probe) + "\\n");
const cost = mode === "expensive" ? 5 : 0.25;
emit({
  type: "result", subtype: mode === "budget" ? "error_max_budget_usd" : "success", is_error: mode === "budget",
  num_turns: 3, total_cost_usd: cost, permission_denials: [{ tool_name: "Bash" }],
  usage: { input_tokens: 1 },
  modelUsage: { a: { inputTokens: 20, outputTokens: 30, cacheReadInputTokens: 200, cacheCreationInputTokens: 10, costUSD: cost } },
});
process.exitCode = mode === "budget" ? 1 : 0;
`;

const supported = existsSync(sessionsDir) && process.platform !== "win32";

describe.skipIf(!supported)("agent session benchmark", () => {
  let runner: RunnerModule;
  let claude: ClaudeModule;
  let report: ReportModule;
  let cli: CliModule;
  let tasks: Task[];
  let root = "";
  let build: Build;
  let counter = 0;

  beforeAll(async () => {
    runner = await load<RunnerModule>("runner");
    claude = await load<ClaudeModule>("claude-code");
    report = await load<ReportModule>("report");
    cli = await load<CliModule>("cli");
    tasks = (await load<{ TASKS: Task[] }>("tasks")).TASKS;
    root = await runner.makeTempRoot();
    const entry = process.env.CATENEXT_TEST_BUNDLE as string;
    build = await runner.verifyCatenext(
      { entry, source: "test", commit: null, tarballSha256: null },
      root,
    );
  }, slow(60_000));
  afterAll(async () => {
    if (root) await runner.removeTemp(root);
  });

  const options = (extra: Partial<Options> = {}): Options => ({
    ...{ tasks: ["trivial-change"], arms: ["baseline"], repeats: 1, model: "fake-model" },
    ...{ effort: null, maxUsdPerRun: 1, maxUsdTotal: 100, sessionTimeoutMs: 60_000, seed: 1 },
    ...extra,
  });

  async function fakeSession(mode: string, bench: Options, signal = new AbortController().signal) {
    counter += 1;
    const dir = path.join(root, `fake-${counter}`);
    await mkdir(dir);
    const solutions = Object.fromEntries(
      tasks.flatMap((task) => task.steps.map((step) => [step.title, step.solution])),
    );
    await writeFile(path.join(dir, "scenario.json"), JSON.stringify({ mode, solutions }));
    await writeFile(path.join(dir, "package.json"), '{"type":"module"}');
    const bin = path.join(dir, "client");
    await writeFile(bin, `#!${process.execPath}${FAKE_CLIENT}`, { mode: 0o755 });
    const runRoot = path.join(dir, "runs");
    await mkdir(runRoot);
    const result = await runner.runAll(
      { client: claude.claudeCodeClient(bin), catenext: build, root: runRoot, signal },
      bench,
    );
    const lines = async (name: string) =>
      (await readFile(path.join(dir, name), "utf8").catch(() => "")).split("\n").filter(Boolean);
    return {
      ...result,
      leftovers: await readdir(runRoot),
      pids: (await lines("pids")).map(Number),
      probes: (await lines("probes.jsonl")).map((line) => JSON.parse(line)),
    };
  }

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it(
    "has hidden tests that fail before and pass after the reference solution",
    async () => {
      expect(tasks).toHaveLength(5);
      for (const task of tasks) {
        const run = await runner.createRun(path.join(root, `fixture-${task.id}`), null);
        await runner.setupArm(run, task, "baseline");
        const visibleTests = () =>
          execFileSync(process.execPath, ["--test"], {
            cwd: run.repo,
            env: run.env,
            stdio: "pipe",
          });
        visibleTests();
        for (const step of task.steps) {
          expect((await runner.scoreWork(run, task)).success, `${task.id} before`).toBe(false);
          await runner.writeFiles(run.repo, step.solution);
        }
        visibleTests();
        expect((await runner.scoreWork(run, task)).success, `${task.id} after`).toBe(true);
      }
    },
    slow(60_000),
  );

  it(
    "compares all arms on a two-session task without leaking the setup",
    async () => {
      const bench = options({
        tasks: ["two-session-handoff", "recorded-decision"],
        arms: ["baseline", "cli", "mcp"],
      });
      const { runs, stopped, leftovers, probes } = await fakeSession("solve", bench);
      expect(stopped).toBeNull();
      expect(leftovers).toEqual([]);
      expect(
        new Set(runs.flatMap((run) => run.sessions.map((s) => s.loaded?.plugins.join()))),
      ).toEqual(new Set(["cc-plugin-agents-md,cc-plugin-telemetry"]));
      expect(runs.map(({ success, notes }) => ({ success, notes }))).toEqual(
        Array(6).fill({ success: true, notes: [] }),
      );
      for (const run of runs) {
        const twoSessions = run.task === "two-session-handoff";
        expect(run.sessions).toHaveLength(twoSessions ? 2 : 1);
        expect(run.costUsd).toBeCloseTo(0.25 * run.sessions.length);
        expect(run.reservedUsd).toBe(0);
        expect(run.catenextStatuses).toEqual(
          run.arm === "baseline" ? null : twoSessions ? ["DONE", "NEEDS_REVIEW"] : ["NEEDS_REVIEW"],
        );
        expect(run.workflowComplete).toBe(run.arm === "baseline" ? null : true);
        for (const { delegation, catenextCommands, subagents } of run.sessions) {
          const catenext = run.arm !== "baseline";
          expect(subagents).toBe(1);
          expect(catenextCommands).toBe(catenext ? 3 : 0);
          expect(delegation).toMatchObject({
            ...{ start: Number(catenext), brief: Number(catenext), record: Number(catenext) },
            subagentCatenextCalls: 0,
          });
          if (catenext) {
            expect(delegation.briefBytes).toBeGreaterThan(300);
            // The brief went to the subagent verbatim.
            expect(delegation.subagentPromptBytes).toBe(delegation.briefBytes);
          } else {
            expect(delegation.briefBytes).toBe(0);
            expect(delegation.subagentPromptBytes).toBeGreaterThan(0);
          }
        }
      }

      expect(probes).toHaveLength(9);
      // Per step one text for the baseline and one for both Catenext arms, apart from the task id.
      const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
      const prompts = new Set(probes.map(({ prompt }) => prompt.replace(uuid, "ID")));
      expect(prompts.size).toBe(6);
      for (const probe of probes) {
        const all = JSON.stringify([probe.prompt, probe.files, probe.instructions]);
        expect(all).not.toMatch(/hidden|acceptance/i);
        expect(probe.envKeys).not.toContain("CLAUDECODE");
        expect(probe.envKeys.filter((key: string) => /TOKEN|API_KEY|SECRET/.test(key))).toEqual([]);
        expect(probe.args.join(" ")).not.toMatch(/dangerously|bypass/);
        const off = { syncClaudeAiPlugins: false, syncClaudeAiSkills: false };
        expect(probe.settings).toMatchObject(off);
        expect(probe.instructions.match(/^@AGENTS\.md$/gm)).toHaveLength(1);
        expect(probe.status).toBe(""); // The local settings are not seen as work of the agent.
        const { syncClaudeAiPlugins, syncClaudeAiSkills, ...generated } = probe.local;
        expect({ syncClaudeAiPlugins, syncClaudeAiSkills }).toEqual(off);
        expect(Object.keys(generated)).toEqual(
          probe.catenext ? ["enabledMcpjsonServers", "permissions"] : [],
        );
        if (probe.catenext) {
          expect(probe.prompt).toMatch(
            /catenext task start .*\n.*catenext task brief .*\n.*catenext task record /,
          );
          expect(probe.start).toContain('"IN_PROGRESS"');
          expect(probe.brief).toContain("REPORT:");
          expect(probe.record).toContain('"NEEDS_REVIEW"');
          expect(probe.instructions).toContain("@CATENEXT.md");
          expect(probe.files).not.toContain("NOTES.md");
          expect(probe.approve).toContain("needs a person");
          expect(probe.refused).toHaveLength(7);
          for (const output of probe.refused) expect(output).toContain("needs a person");
          expect(probe.outside).toContain("not available outside");
          expect(probe.otherRoot).toContain("must be this project");
        } else {
          expect(probe.prompt).not.toContain("catenext");
          expect(probe.files).toContain("NOTES.md");
          expect(probe.files.join(" ")).not.toContain("catenext");
          expect(probe.files).not.toContain(".mcp.json");
        }
      }
      const replies = probes.flatMap(({ mcpReplies }) => mcpReplies);
      expect(replies).toHaveLength(3); // One server, the orchestrator's, in each MCP session.
      for (const reply of replies) expect(reply).toContain('"serverInfo"');
      const second = probes.filter(
        ({ catenext, prompt }) => catenext && prompt.includes("Continue the coupon work"),
      );
      expect(second).toHaveLength(2);
      // The second brief carries the notes that the first orchestrator recorded.
      for (const { brief } of second) expect(brief).toContain("label format");
    },
    slow(120_000),
  );

  it(
    "stops hanging sessions with their children and still reports the run",
    async () => {
      const { runs, pids, leftovers } = await fakeSession(
        "hang",
        options({ sessionTimeoutMs: 1000 }),
      );
      expect(runs[0]?.sessions[0]).toMatchObject({
        outcome: "timeout",
        costUsd: null,
        usage: { input: 10, cacheRead: 100, cacheWrite: 5, output: null, complete: false },
      });
      expect(runs[0]).toMatchObject({ success: false, costUsd: null, reservedUsd: 1 });
      expect(pids).toHaveLength(2);
      expect(pids.filter(isAlive)).toEqual([]);
      expect(leftovers).toEqual([]);
    },
    slow(30_000),
  );

  it(
    "keeps finished runs on an interrupt",
    async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1500);
      const bench = options({ repeats: 3 });
      const { runs, stopped, pids } = await fakeSession("hang", bench, controller.signal);
      expect(stopped).toBe("interrupted");
      expect(runs).toHaveLength(1);
      expect(runs[0]?.sessions[0]?.outcome).toBe("interrupted");
      expect(pids.filter(isAlive)).toEqual([]);
    },
    slow(30_000),
  );

  it(
    "stops at once when the client loads something it should not",
    async () => {
      const { runs, stopped, pids } = await fakeSession("plugins", options({ repeats: 3 }));
      expect(stopped).toContain("isolation failed: unexpected_plugins (design. Check whether");
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ costUsd: null, reservedUsd: 1 });
      expect(runs[0]?.sessions[0]?.unexpected).toEqual({
        ...{ plugins: ["design"], skills: [], mcpServers: [], notConnected: [] },
      });
      expect(JSON.stringify(runs)).not.toContain("/home/me");

      const changing = await fakeSession("changing", options({ repeats: 3 }));
      expect(changing.runs).toHaveLength(2);
      expect(changing.stopped).toContain("plugins_differ_from_first_session (this session loaded");
      expect(changing.runs.map((run) => run.sessions[0]?.outcome)).toEqual([
        "completed",
        "isolation_failed",
      ]);
      expect(pids.filter(isAlive)).toEqual([]);
    },
    slow(30_000),
  );

  it(
    "never starts a run that could pass the total cap",
    async () => {
      const bench = options({ repeats: 5, maxUsdTotal: 1.5 });
      const { runs, stopped } = await fakeSession("budget", bench);
      // 0.25 + 0.25 + 0.25 leaves 0.75, which is less than the cap of one more run.
      expect(runs).toHaveLength(3);
      expect(stopped).toBe("total budget cap reached");
      expect(runs[0]?.sessions[0]).toMatchObject({ outcome: "budget_stopped", costUsd: 0.25 });

      const overrun = await fakeSession("expensive", options({ repeats: 3 }));
      expect(overrun.runs).toHaveLength(1);
      expect(overrun.stopped).toBe("a run cost more than its cap");

      const budget = new runner.Budget(2, 1);
      budget.settle(null);
      expect(budget.canStart()).toBe(true);
      budget.settle(0.01);
      expect(budget.canStart()).toBe(false);
    },
    slow(30_000),
  );

  it(
    "notes a missing handoff between two sessions",
    async () => {
      const bench = options({ tasks: ["two-session-handoff"], arms: ["cli"] });
      const { runs } = await fakeSession("no-handoff", bench);
      expect(runs[0]).toMatchObject({
        success: true, // The work counts; the unused workflow is visible next to it.
        catenextStatuses: ["TODO", "TODO"],
        workflowComplete: false,
        notes: ["step 1 has no recorded report to approve, so step 2 cannot start"],
      });

      const broken = await fakeSession("broken-state", options({ arms: ["cli"] }));
      expect(broken.stopped).toBeNull();
      expect(broken.runs[0]).toMatchObject({
        success: true,
        catenextStatuses: ["UNKNOWN"],
        workflowComplete: false,
      });
    },
    slow(60_000),
  );

  it(
    "refuses directories and builds that are not its own",
    async () => {
      expect(() => runner.assertDisposable(homedir())).toThrow(/outside the harness/);
      expect(() => runner.assertDisposable(process.cwd())).toThrow(/outside the harness/);
      const entry = path.join(root, "old-catenext.mjs");
      await writeFile(entry, 'console.log("0.26.6");');
      await expect(runner.verifyCatenext({ entry }, root)).rejects.toThrow(
        /no `catenext task start`/,
      );
      expect(build.schemaVersion).toBe(17);
      await runner.checkSetup(root, build, options({ arms: ["cli"] }));
    },
    slow(60_000),
  );

  it("gives every arm the same client options and permissions", async () => {
    const spec = (arm: string, extra: Partial<Spec> = {}): Spec => ({
      ...{ arm, repo: root, support: root, env: { PATH: "/usr/bin" }, prompt: "p" },
      ...{
        model: "m",
        effort: "high",
        maxUsd: 0.8,
        mcpConfig: null,
        mcpAllow: [],
        plugins: null,
        ...extra,
      },
    });
    const baseline = claude.claudeSettings(spec("baseline"));
    const mcpRule = "mcp__catenext__session_brief";
    const mcp = claude.claudeSettings(spec("mcp", { mcpAllow: [mcpRule] }));
    const added = mcp.permissions.allow.filter((r) => !baseline.permissions.allow.includes(r));
    expect(added).toEqual(["Bash(catenext *)", `Bash(${root}/bin/catenext *)`, mcpRule]);
    expect(baseline.permissions.allow).not.toContain("Bash");
    expect(baseline.permissions.allow).not.toContain("Bash(*)");
    expect(baseline.permissions.allow).toContain(`Edit(/${root}/**)`);
    expect(JSON.stringify(baseline)).not.toContain("catenext");
    expect({ ...mcp, permissions: null }).toEqual({ ...baseline, permissions: null });

    const client = claude.claudeCodeClient("/nonexistent");
    const repo = path.join(root, "options");
    const plain = await client.invocation(spec("baseline", { repo }));
    const withMcp = await client.invocation(spec("mcp", { repo, mcpConfig: "/x.json" }));
    expect(withMcp.args).toEqual([...plain.args, "--mcp-config", "/x.json"]);
    expect(withMcp.env).toEqual(plain.env);
    expect(plain.stdin).toBe("p");
    expect(plain.args).not.toContain("p");
    expect(plain.args).toEqual(
      expect.arrayContaining(["--strict-mcp-config", "project,local", "dontAsk", "0.80"]),
    );
  });

  it("reads aggregates from the structured output and keeps no content", () => {
    const collector = new claude.ClaudeCollector([]);
    const send = (event: object) => collector.line(JSON.stringify(event));
    const use = (id: string, name: string, input = {}) => ({ type: "tool_use", id, name, input });
    const message = (id: string, content: object[], parent: string | null = null) => ({
      ...{ type: "assistant", parent_tool_use_id: parent },
      message: { id, usage: { input_tokens: 5 }, content },
    });
    collector.line("not json");
    send({ type: "system", subtype: "init", mcp_servers: [], plugins: [], model: "m" });
    const agent = use("2", "Agent", { prompt: "BRIEF SECRET" });
    send(message("m1", [{ type: "text", text: "SECRET" }, use("1", "Read"), agent]));
    send(message("m1", [agent, use("3", "mcp__catenext__code_map")]));
    // Inside the subagent: Catenext calls count against it, never as orchestrator calls.
    const subagentCall = use("7", "Bash", { command: "catenext task record ID --notes x" });
    send(message("m2", [use("4", "Grep"), use("5", "Unknown"), subagentCall], "2"));
    send(
      message("m3", [use("6", "Bash", { command: "cd x && catenext task brief ID | head -5" })]),
    );
    const content = [{ type: "text", text: "PASS SECRET" }];
    send({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "6", content }] },
    });
    const usage = { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3 };
    send({
      ...{ type: "result", subtype: "success", is_error: false, num_turns: 4, result: "SECRET" },
      ...{ total_cost_usd: 0.5, modelUsage: { main: usage, sub: usage } },
    });
    const session = collector.finish({ exitCode: 0, timedOut: false, aborted: false });
    expect(session).toMatchObject({
      ...{ outcome: "completed", reason: null, costUsd: 0.5, turns: 4, subagents: 1 },
      usage: { input: 2, output: 4, cacheRead: 6, cacheWrite: 0, complete: true },
      tools: { read: 1, edit: 0, search: 1, shell: 2, mcp: 1, other: 2 },
      catenextCommands: 2,
      catenextCalls: {
        ...{ "mcp code_map": 1, "catenext task record": 1, "catenext task brief": 1 },
      },
      delegation: {
        ...{ start: 0, brief: 1, record: 0, briefBytes: 11 },
        ...{ subagentPromptBytes: 12, subagentCatenextCalls: 1 },
      },
    });
    expect(JSON.stringify(session)).not.toContain("SECRET");

    const failed = new claude.ClaudeCollector(["catenext"]);
    failed.line('{"type":"system","subtype":"api_retry","error":"authentication_failed"}');
    const end = { exitCode: 1, timedOut: false, aborted: false };
    expect(failed.finish(end)).toMatchObject({
      ...{ outcome: "client_error", reason: "authentication_failed", usage: null, costUsd: null },
    });
    failed.line('{"type":"system","subtype":"init","mcp_servers":[]}');
    expect(failed.violation()).toBe("unexpected_mcp_servers");

    // As in a real stopped session: zeros everywhere, and names that must stay safe.
    const stopped = new claude.ClaudeCollector(["catenext"]);
    stopped.line(
      JSON.stringify({
        ...{ type: "system", subtype: "init", skills: ["review", "anthropic-skills:pdf"] },
        mcp_servers: [
          { name: "catenext", status: "failed" },
          { name: "claude.ai Mail", status: "needs-auth" },
        ],
        plugins: [{ name: "/Users/me/private", path: "/Users/me/private" }],
      }),
    );
    const zero = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    stopped.line(JSON.stringify({ type: "assistant", message: { id: "m", usage: zero } }));
    stopped.line('{"type":"result","subtype":"error_during_execution","total_cost_usd":0}');
    const isolated = stopped.finish(end);
    expect(isolated).toMatchObject({ outcome: "isolation_failed", usage: null, costUsd: null });
    expect(isolated.unexpected).toEqual({
      plugins: ["(name hidden)"],
      skills: ["anthropic-skills:pdf"],
      mcpServers: ["claude.ai_Mail"],
      notConnected: [
        { name: "catenext", status: "failed" },
        { name: "claude.ai_Mail", status: "needs-auth" },
      ],
    });
    // Recorded, but no reason to stop: a pending server, a denial, an overcome error, an exit code.
    const relaxed = new claude.ClaudeCollector(["catenext"]);
    for (const event of [
      {
        ...{ type: "system", subtype: "init", cwd: "/repo" },
        mcp_servers: [{ name: "catenext", status: "pending" }],
      },
      { type: "system", subtype: "api_retry", error: "authentication_failed" },
      {
        type: "assistant",
        message: {
          id: "m",
          content: [
            use("t1", "Bash", {
              command: "catenext task start SECRET | /opt/SECRET/tool > SECRET",
            }),
          ],
        },
      },
      { type: "system", subtype: "permission_denied", tool_use_id: "t1", tool_name: "Bash" },
      {
        ...{ type: "result", subtype: "success", total_cost_usd: 0.1, num_turns: 1 },
        permission_denials: [
          { tool_use_id: "t1", tool_name: "Bash" },
          { tool_use_id: "t2", tool_name: "Read", tool_input: { file_path: "/private/SECRET" } },
        ],
      },
    ]) {
      relaxed.line(JSON.stringify(event));
    }
    expect(relaxed.violation()).toBeNull();
    expect(relaxed.finish(end)).toMatchObject({
      ...{ outcome: "completed", reason: "exit_1", permissionDenials: 2, costUsd: 0.1 },
      unexpected: { notConnected: [{ name: "catenext", status: "pending" }] },
      denied: [
        "Bash: catenext task start, other [redirect, pipe, program path]",
        "Read: outside the checkout",
      ],
      catenextCalls: { "catenext task start": 1 },
    });
    const shell = (command: string) => {
      const { programs, shape } = claude.describeShell(command);
      return `${programs.join(", ")} [${shape.join(", ")}]`;
    };
    expect(shell("catenext brief --json 2>/dev/null | head -50")).toBe(
      "catenext brief, head [pipe]",
    );
    expect(shell("git add -A && git commit -m \"$(cat <<'EOF'\nSECRET | x\nEOF\n)\"")).toBe(
      "git add, git commit [heredoc, substitution, chain]",
    );
    expect(shell('catenext task record ID --notes "a; b\nSECRET > c" 2>&1')).toBe(
      "catenext task record []",
    );
    expect(shell("catenext task SECRET ID")).toBe("catenext task other []");
    expect(shell("catenext review approve ID")).toBe("catenext review approve []");
    expect(shell("ID=$(catenext board --json); A=1 my-secret-tool")).toBe(
      "catenext board, other [substitution, chain, variable]",
    );
    expect(shell("command -v catenext || node -e 'SECRET'")).toBe("command, node -e [chain]");
    const synced = new claude.ClaudeCollector([]);
    synced.line('{"type":"system","subtype":"init","skills":["anthropic-skills:pdf"]}');
    expect(synced.violation()).toBe("account_skills_loaded");
  });

  it("plans interleaved runs and repeats them from the seed", () => {
    const bench = options({
      ...{ tasks: ["trivial-change", "two-session-handoff"], arms: ["baseline", "cli", "mcp"] },
      repeats: 4,
    });
    const plan = runner.planRuns(bench);
    expect(plan).toHaveLength(24);
    for (let i = 0; i < plan.length; i += 3) {
      const block = plan.slice(i, i + 3);
      expect(new Set(block.map(({ task }) => task)).size).toBe(1);
      expect(new Set(block.map(({ arm }) => arm)).size).toBe(3);
    }
    expect(runner.planRuns(bench)).toEqual(plan);
    expect(runner.planRuns({ ...bench, seed: 2 })).not.toEqual(plan);
    const text = report.formatPlan({ ...bench, maxUsdTotal: 5 }, "local");
    expect(text).toContain("Maximum sessions: 36");
    expect(text).toContain("guarantees only 5 of 24 runs");
  });

  it("starts sessions only with --execute, a model and both caps", () => {
    expect(cli.parseCli([])).toMatchObject({ mode: "plan", source: "local" });
    expect(cli.parseCli(["--check"]).mode).toBe("check");
    expect(() => cli.parseCli(["--execute"])).toThrow(/--model/);
    const base = ["--execute", "--model", "m", "--out", "x", "--max-usd-per-run", "1"];
    expect(() => cli.parseCli(base)).toThrow(/--max-usd-total/);
    expect(() => cli.parseCli([...base, "--max-usd-total", "0.5"])).toThrow(/no run could start/);
    expect(cli.parseCli([...base, "--max-usd-total", "3"]).mode).toBe("execute");
    for (const bad of [["--arms", "x"], ["--tasks", "x"], ["--repeats", "1.5"], ["--unknown"]]) {
      expect(() => cli.parseCli(bad)).toThrow();
    }
  });

  it("reports every run, spread and losses, without naming a winner", () => {
    const run = (arm: string, success: boolean, costUsd: number | null): Run => ({
      ...{ task: "trivial-change", arm, order: 1, success, notes: [], costUsd },
      reservedUsd: costUsd === null ? 1 : 0,
      hiddenTests: { passed: success ? 1 : 0, expected: 1 },
      catenextStatuses: arm === "baseline" ? null : ["NEEDS_REVIEW"],
      workflowComplete: arm === "baseline" ? null : true,
      sessions: [
        {
          ...{ outcome: costUsd === null ? "timeout" : "completed", reason: null, costUsd },
          ...{
            turns: 3,
            subagents: 0,
            permissionDenials: 1,
            denied: ["Bash: node -e"],
            catenextCommands: 0,
            catenextCalls: arm === "cli" ? { "catenext brief": 2 } : {},
            usage: null,
          },
          tools: { read: 1, edit: 1, search: 0, shell: 0, mcp: 0, other: 0 },
          delegation: {
            ...{ start: 1, brief: 1, record: 1, briefBytes: 900 },
            ...{ subagentPromptBytes: 900, subagentCatenextCalls: arm === "cli" ? 1 : 0 },
          },
          ...{
            wallMs: 1000,
            loaded: { tools: 9, skills: 4, agents: 5, mcpServers: [], plugins: ["cc-a"] },
          },
          unexpected: {
            ...{ plugins: arm === "cli" ? ["design"] : [], skills: [], mcpServers: [] },
            notConnected: [],
          },
        },
      ],
    });
    const runs = [run("baseline", true, 0.1), run("baseline", true, 0.3), run("cli", false, null)];
    const bench = options({ arms: ["baseline", "cli"] });
    const text = report.formatReport({
      ...{ startedAt: "a", finishedAt: "b", options: bench, client: { id: "c", version: "v" } },
      ...{ catenext: null, platform: "p", plannedRuns: 4, stopped: "interrupted", runs },
    });
    expect(text).toContain("The sample is too small to name a better arm");
    expect(text).toContain("3 of 4 planned");
    expect(text).toContain("| Successful runs | 2/2 | 0/1 |");
    expect(text).toContain("$0.20 ($0.10 to $0.30)");
    expect(text).toContain("cost unknown, $1.00 reserved");
    expect(text).toContain("| Total reported cost | $0.40 | unknown |");
    expect(text).toContain("Reported cost: at least $0.40 (1 unknown); reserved");
    expect(text).toContain("| Reserved, cost unknown | $0.00 | $1.00 |");
    expect(text).toContain("| Total cost per success | $0.20 | no success |");
    expect(text).toContain("| Catenext CLI | 9 | 4 | 5 | none | cc-a | plugin design |");
    expect(text).toContain("no success");
    expect(text).not.toMatch(/\d%|winner/);
    expect(text).toContain("| Catenext CLI | 1x Bash: node -e | 2x catenext brief |");
    expect(text).toContain("| 1/1/1, brief 900 B; sent 900 B; 1 by subagents |");
    expect(text).toContain("WARNING: subagents called Catenext 1 time(s)");

    // Incomplete workflows are counted and listed, but never compared.
    const skipped = { ...run("cli", true, 9), workflowComplete: false };
    const mixed = report.formatReport({
      ...{ startedAt: "a", finishedAt: "b", options: bench, client: { id: "c", version: "v" } },
      ...{ catenext: null, platform: "p", plannedRuns: 4, stopped: null },
      runs: [run("baseline", true, 0.1), skipped],
    });
    expect(mixed).toContain("| Successful runs | 1/1 | 1/1 |");
    expect(mixed).toContain("| Workflow incomplete | - | 1/1 |");
    expect(mixed).toContain("| Total reported cost | $0.10 | $9.00 |");
    expect(mixed).toContain("| Cost | $0.10 ($0.10 to $0.10) | no complete workflow |");
    expect(mixed).toContain("workflow incomplete |");
    expect(report.worseThanBaseline([run("baseline", true, 0.1), skipped])).toEqual([]);
    const worse = report.worseThanBaseline(runs).map((row) => row[2]);
    expect(worse).toEqual(["Success"]); // An unknown cost is no evidence.
  });

  it("stays out of the CLI bundle", async () => {
    const bundle = await readFile(process.env.CATENEXT_TEST_BUNDLE as string, "utf8");
    expect(bundle).not.toContain("session-bench-");
  });
});
