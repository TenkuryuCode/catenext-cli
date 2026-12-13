import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatenextConfig, CatenextConfigSchema, HANDOFF_LIMITS } from "@catenext/shared";
import { Command } from "commander";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { attachRunEvidence, describeRunEvidence, taskDone } from "../cli/handlers/fallback-done.js";
import { openDatabaseAt } from "../db/open.js";
import { listTaskRuns, type TaskRun } from "../db/task-run-store.js";
import { LocalService } from "../service/index.js";
import { removedStepsWarning } from "../task-run/agent-steps.js";
import type { TaskRunReport } from "../task-run/index.js";
import { earlierFailuresWarning } from "../task-run/runner.js";
import { createGitTemplate, type GitTemplate } from "../test-helpers/git-template.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { getTestBundlePath } from "../test-helpers/stdio-helpers.js";
import {
  FAIL_JSON_MAX_BYTES,
  PASS_JSON_MAX_BYTES,
  registerRunCommand,
  runReportJson,
  runTaskChecks,
  taskRun,
} from "./run.js";

const PROJECT = "11111111-2222-4333-8444-555555555555";

/** Fails while `<name>.fail` exists and waits while `<name>.wait` exists. Both are ignored. */
const STEP_SCRIPT = `
import { existsSync, writeFileSync } from "node:fs";
const name = process.argv[2];
if (existsSync(name + ".fail")) { console.error("Error: " + name + " broke"); process.exit(3); }
if (existsSync(name + ".wait")) {
  writeFileSync("pid.wait", String(process.pid));
  setInterval(() => {}, 1000);
}
`;

describe("catenext run", () => {
  let template: GitTemplate;
  let base: string;
  let root: string;
  let service: LocalService;
  let config: CatenextConfig;
  let log: MockInstance;
  let err: MockInstance;

  beforeAll(async () => {
    template = await createGitTemplate({
      files: {
        "step.mjs": STEP_SCRIPT,
        "tools/vitest": "console.log(process.argv.slice(2).join()); process.exitCode = 4;\n",
        "src/a.txt": "a\n",
        "src/a.test.ts": 'it("one", () => {});\nit("two", () => {});\n',
        ".gitignore": ".catenext/\n*.fail\n*.wait\n",
      },
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
      },
    });
  });
  afterAll(() => template.cleanup());

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "catenext-run-cli-")));
    root = join(base, "repo");
    await template.cloneTo(root);
    config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: PROJECT,
      repo_name: "be",
      project_context: {
        schema_version: 1,
        work_style: "balanced",
        platforms: ["claude-code"],
        persona_seed: "minimal",
        stack: ["node"],
        folder_map: [],
        conventions: { commit: "conventional" },
        docs_index: [],
        confirmed: true,
        detected_at: "2026-01-01T00:00:00.000Z",
        fingerprint: "a".repeat(64),
        commands: { lint: ["node", "step.mjs", "lint"], test: ["node", "step.mjs", "test"] },
      },
    });
    service = new LocalService(root, config);
    log = vi.spyOn(console, "log").mockImplementation(() => {});
    err = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    await rmTemp(base);
  });

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  const stderr = () => err.mock.calls.map(([text]) => String(text)).join("\n");

  async function newTask(verify_command: string | undefined = "node step.mjs verify") {
    const { epic } = await service.callTool("create_epic", { title: "Epic" });
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        {
          ref: "t1",
          title: "Task",
          prompt_instruction: "Do it",
          scope_files: ["src"],
          ...(verify_command ? { verify_command } : {}),
        },
      ],
    });
    return created[0]?.task_id as string;
  }
  async function claimed(verify?: string) {
    const id = await newTask(verify);
    await service.callTool("manage_task", { action: "approve_plan", task_id: id });
    const { lease_id } = await service.callTool("claim_task", { task_id: id });
    return { id, lease: lease_id };
  }
  /** Run in process and return the single JSON line on stdout. */
  async function run(id: string, opts: Parameters<typeof taskRun>[2] = {}) {
    log.mockClear();
    process.exitCode = undefined;
    await taskRun(service, id, { json: true, cwd: root, ...opts });
    expect(log).toHaveBeenCalledTimes(1);
    return JSON.parse(String(log.mock.calls[0]?.[0]));
  }
  /** Hand off without --verify and return the stored handoff. */
  async function done(
    id: string,
    lease: string,
    opts: Partial<Parameters<typeof taskDone>[2]> = {},
  ) {
    err.mockClear();
    const call = vi.spyOn(service, "callTool");
    await taskDone(service, id, {
      notes: "Ready",
      decision: [],
      file: [],
      lease,
      json: true,
      cwd: root,
      ...opts,
    });
    const body = call.mock.calls.findLast(([name]) => name === "complete_handoff")?.[1];
    return (body as { handoff_summary: Record<string, string | null> }).handoff_summary;
  }
  const withDb = <R>(fn: (db: ReturnType<typeof openDatabaseAt>) => R): R => {
    const db = openDatabaseAt(service.stateFile);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  describe("command", () => {
    it("prints compact PASS JSON, reuses steps with --resume and adds test with --full", async () => {
      const { id, lease } = await claimed();
      const pass = await run(id, { lease });
      expect(pass).toEqual({
        status: "PASS",
        run_id: expect.any(String),
        task_id: id,
        passed_steps: ["git_scope", "lint", "verify"],
        skipped_steps: [],
        rerun_steps: [],
        warnings: [],
        metrics: {
          steps_executed: 3,
          steps_skipped: 0,
          duration_ms: expect.any(Number),
          raw_output_bytes: expect.any(Number),
          returned_bytes: 0,
        },
        code_fingerprint: expect.stringMatching(/^[0-9a-f]{40,64}$/),
        reusable_as_evidence: true,
      });
      expect(process.exitCode).toBeUndefined();

      expect(await run(id, { lease, resume: true, full: true })).toMatchObject({
        run_id: pass.run_id,
        passed_steps: ["test"],
        skipped_steps: ["git_scope", "lint", "verify"],
        metrics: { steps_executed: 1, steps_skipped: 3 },
      });

      write("src/a.txt", "changed\n");
      expect((await run(id, { lease, resume: true })).rerun_steps).toContainEqual({
        step_id: "lint",
        reason: "code_changed",
      });
    });

    it("prints FAIL JSON with a usable resume command and exits with 1", async () => {
      const { id, lease } = await claimed();
      write("lint.fail", "");
      const fail = await run(id, { lease, full: true });
      expect(fail).toMatchObject({
        status: "FAIL",
        passed_steps: ["git_scope"],
        failed_step: "lint",
        pending_steps: ["verify", "test"],
        exit_code: 3,
        timed_out: false,
        error_excerpt: expect.stringContaining("lint broke"),
        resume_cmd: `catenext run ${id} --resume --full --lease <lease_id>`,
        reusable_as_evidence: false,
      });
      expect(fail.metrics.returned_bytes).toBe(Buffer.byteLength(fail.error_excerpt));
      expect(readFileSync(fail.log_path, "utf8")).toContain("lint broke");
      expect(JSON.stringify(fail)).not.toContain(lease);
      expect(process.exitCode).toBe(1);
    });

    it("prints readable text without --json", async () => {
      const { id, lease } = await claimed();
      write("lint.fail", "");
      await taskRun(service, id, { lease, cwd: root });
      const text = log.mock.calls.map(([line]) => String(line)).join("\n");
      expect(text).toMatch(/FAIL {2}run .*Failed: lint \(exit code 3\).*lint broke.*--resume/s);
    });

    it("surfaces an unapproved verify_command with the next action", async () => {
      const id = await newTask();
      await expect(taskRun(service, id, { cwd: root })).rejects.toMatchObject({
        code: "verify_command_unapproved",
        message: expect.stringContaining("Orchestrator:"),
      });
      const program = new Command().exitOverride();
      registerRunCommand(program);
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      mkdirSync(join(root, ".catenext"), { recursive: true });
      write(".catenext/config.yaml", JSON.stringify(config));
      await program.parseAsync(["node", "catenext", "run", id, "--json"]);
      cwd.mockRestore();
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        error: {
          code: "verify_command_unapproved",
          next_action: expect.stringContaining("ask a human"),
        },
      });
      expect(process.exitCode).toBe(1);
    });

    it("removes its signal handlers", async () => {
      const signals = ["SIGINT", "SIGTERM", "SIGBREAK"] as const;
      const count = () => signals.reduce((sum, name) => sum + process.listenerCount(name), 0);
      const before = count();
      const { id, lease } = await claimed();
      await run(id, { lease });
      expect(count()).toBe(before);
    });

    // Portable: calls the handler that Ctrl-C (and Ctrl-Break on Windows) reaches, with no real
    // signal sent. On Windows this also covers killing the step tree with taskkill.
    it.each([
      ["SIGINT", 130],
      ...(process.platform === "win32" ? [["SIGBREAK", 149] as const] : []),
    ] as const)(
      "stops the step through its %s handler with exit code %i and can resume",
      async (signal, code) => {
        const { id, lease } = await claimed();
        write("verify.wait", "");
        const before = new Set(process.listeners(signal));
        const running = run(id, { lease });
        const pidFile = join(root, "pid.wait");
        await vi.waitFor(
          () => expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+$/),
          slow(10_000),
        );
        const handler = process.listeners(signal).find((listener) => !before.has(listener));
        expect(handler).toBeDefined();
        handler?.(signal);
        expect((await running).error).toMatchObject({
          code: "aborted",
          resume_cmd: expect.stringContaining("--resume"),
        });
        expect(process.exitCode).toBe(code);
        const pid = Number(readFileSync(pidFile, "utf8"));
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), slow(5000));

        rmSync(join(root, "verify.wait"));
        expect(await run(id, { lease, resume: true })).toMatchObject({
          status: "PASS",
          passed_steps: ["verify"],
          skipped_steps: ["git_scope", "lint"],
        });
      },
      slow(30_000),
    );

    // POSIX only: on Windows a signal sent by another process terminates Node without running
    // handlers (TerminateProcess), so neither code can be observed; the test above covers Ctrl-C.
    it.skipIf(process.platform === "win32").each([
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const)(
      "stops the step on %s with exit code %i and can resume",
      async (signal, code) => {
        const { id, lease } = await claimed();
        write(".catenext/config.yaml", JSON.stringify(config));
        write("verify.wait", "");
        const child = spawn(
          process.execPath,
          [getTestBundlePath(), "run", id, "--lease", lease, "--json"],
          { cwd: root, stdio: ["ignore", "pipe", "ignore"] },
        );
        let out = "";
        child.stdout.on("data", (chunk) => {
          out += chunk;
        });
        const closed = new Promise((resolve) => child.on("close", resolve));
        const pidFile = join(root, "pid.wait");
        await vi.waitFor(
          () => expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+$/),
          slow(10_000),
        );
        child.kill(signal);
        expect(await closed).toBe(code);
        expect(JSON.parse(out).error).toMatchObject({
          code: "aborted",
          resume_cmd: expect.stringContaining("--resume"),
        });
        const pid = Number(readFileSync(pidFile, "utf8"));
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());

        rmSync(join(root, "verify.wait"));
        expect(await run(id, { lease, resume: true })).toMatchObject({
          status: "PASS",
          passed_steps: ["verify"],
          skipped_steps: ["git_scope", "lint"],
        });
      },
      slow(30_000),
    );
  });

  describe("lease", () => {
    it("needs the matching lease while the task is claimed", async () => {
      const { id, lease } = await claimed();
      for (const wrong of [undefined, PROJECT]) {
        await expect(taskRun(service, id, { lease: wrong, cwd: root })).rejects.toMatchObject({
          code: "not_lock_holder",
        });
      }
      expect(withDb((db) => listTaskRuns(db, PROJECT, id))).toEqual([]);
      await service.callTool("release_task", { task_id: id, lease_id: lease });
      await expect(taskRun(service, id, { lease, cwd: root })).rejects.toMatchObject({
        code: "not_lock_holder",
      });
    });

    it("runs without a lease on a task in review and says so", async () => {
      const { id, lease } = await claimed();
      await done(id, lease, { verify: "manual: 1 passed" });
      const report = await run(id);
      expect(report.status).toBe("PASS");
      expect(report.warnings).toEqual([
        { kind: "task_not_claimed", message: expect.stringContaining("NEEDS_REVIEW") },
      ]);
    });

    const lease_json = (id: string) =>
      withDb((db) =>
        String(db.prepare("SELECT lease_json FROM tasks WHERE id = ?").get(id)?.lease_json),
      );
    const setExpiry = (id: string, minutes: number) => {
      const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
      const json = JSON.stringify({ ...JSON.parse(lease_json(id)), expiresAt });
      withDb((db) => db.prepare("UPDATE tasks SET lease_json = ? WHERE id = ?").run(json, id));
    };

    it("renews an active lease but only warns about an expired one", async () => {
      const { id, lease } = await claimed();
      setExpiry(id, 1);
      expect((await run(id, { lease })).warnings).toEqual([]);
      expect(Date.parse(JSON.parse(lease_json(id)).expiresAt)).toBeGreaterThan(
        Date.now() + 5 * 60_000,
      );

      setExpiry(id, -1);
      expect((await run(id, { lease })).warnings).toEqual([
        expect.objectContaining({ kind: "lease_expired" }),
      ]);
    });
  });

  describe("JSON size", () => {
    const long = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${prefix}-${i}-`.padEnd(64, "x"));
    const report = (patch: Partial<TaskRunReport>): TaskRunReport => ({
      status: "PASS",
      run_id: PROJECT,
      task_id: PROJECT,
      passed: long("p", 60),
      agent_steps: long("a", 10),
      skipped: long("s", 60),
      rerun: long("p", 60).map((step_id) => ({ step_id, reason: "fingerprint_unavailable" })),
      pending: [],
      failed_step: null,
      exit_code: null,
      timed_out: false,
      error_excerpt: null,
      log_path: null,
      resume_cmd: `catenext run ${PROJECT} --resume --full --lease <lease_id>`,
      warnings: long("w", 30).map((kind) => ({
        kind: kind.slice(0, 26),
        message: "m".repeat(150),
        files: long("src/some/deep/folder/file", 20),
      })),
      metrics: {
        steps: 999,
        executed: 999,
        passed: 999,
        failed: 0,
        skipped: 999,
        pending: 0,
        duration_ms: 86_400_000,
        raw_output_bytes: 9_999_999_999,
        returned_bytes: 0,
      },
      code_fingerprint: "a".repeat(64),
      code_changed_during_run: false,
      reusable_as_evidence: true,
      ...patch,
    });

    it("stays below the limits with long lists and marks what was cut", () => {
      const pass = runReportJson(report({}));
      expect(Buffer.byteLength(pass) + 1).toBeLessThan(PASS_JSON_MAX_BYTES);
      expect(JSON.parse(pass)).toMatchObject({ status: "PASS", truncated: true });

      for (const excerpt of ["\u0001".repeat(2048), "é".repeat(1024), '"\\\n'.repeat(680)]) {
        const fail = runReportJson(
          report({
            status: "FAIL",
            pending: long("n", 60),
            failed_step: "f".repeat(64),
            error_excerpt: excerpt,
            log_path: `/${"d".repeat(5000)}`,
          }),
        );
        expect(Buffer.byteLength(fail) + 1).toBeLessThan(FAIL_JSON_MAX_BYTES);
        expect(JSON.parse(fail)).toMatchObject({ failed_step: "f".repeat(64), truncated: true });
      }
    });

    it("keeps a normal report complete", () => {
      const warnings = [
        { kind: "test_files_changed", message: "Changed (1)", files: ["a.test.ts"] },
      ];
      const small = { passed: ["lint"], agent_steps: [], skipped: [], rerun: [], warnings };
      const json = JSON.parse(runReportJson(report(small)));
      expect(json.warnings).toEqual(warnings);
      expect(json).not.toHaveProperty("truncated");
    });
  });

  describe("agent steps", () => {
    const file = (id: string, path = "src/a.txt", after?: string) =>
      JSON.stringify({ id, kind: "file_exists", path, ...(after ? { after } : {}) });
    const command = (id: string, name: string, extra: object = {}) =>
      JSON.stringify({ id, kind: "command", command: name, ...extra });
    const runs = (id: string) => withDb((db) => listTaskRuns(db, PROJECT, id));
    const rejected = (id: string, opts: Parameters<typeof taskRun>[2], message: string) =>
      expect(taskRun(service, id, { cwd: root, ...opts })).rejects.toMatchObject({
        message: expect.stringContaining(message),
      });
    const setSpec = (step: string, spec: unknown) =>
      withDb((db) =>
        db
          .prepare("UPDATE task_run_steps SET spec_json = ? WHERE step_id = ?")
          .run(JSON.stringify(spec), step),
      );
    const scoped = (argv: string[]) => {
      if (config.project_context) config.project_context.commands.test_scoped = argv;
      service = new LocalService(root, config);
    };

    it("keeps added steps for later runs, with and without --resume", async () => {
      const { id, lease } = await claimed();
      const addStep = [file("readme"), command("full", "test", { after: "lint" })];
      const first = await run(id, { lease, addStep });
      expect(first).toMatchObject({
        status: "PASS",
        passed_steps: ["git_scope", "lint", "full", "verify", "readme"],
        agent_steps: ["full", "readme"],
        reusable_as_evidence: true,
      });
      const stored = runs(id)[0]?.steps.filter(({ origin }) => origin === "agent");
      expect(stored?.map(({ step_id, spec }) => [step_id, spec])).toEqual([
        ["full", { after: "lint", command: "test" }],
        ["readme", { path: "src/a.txt" }],
      ]);
      expect(await run(id, { lease, resume: true })).toMatchObject({
        run_id: first.run_id,
        skipped_steps: ["git_scope", "lint", "full", "verify"],
        passed_steps: ["readme"],
      });
      const fresh = await run(id, { lease });
      expect(fresh.run_id).not.toBe(first.run_id);
      expect(fresh.passed_steps).toEqual(first.passed_steps);
      await rejected(id, { lease, addStep: [file("readme")] }, "already exists");
    });

    it("runs a default step even when an agent step has the same argv", async () => {
      const { id, lease } = await claimed();
      const report = await run(id, {
        lease,
        addStep: [command("again", "lint", { after: "git_scope" })],
      });
      expect(report.passed_steps).toEqual(["git_scope", "again", "lint", "verify"]);
    });

    it("passes test files to test_scoped and fails the run with it", async () => {
      scoped(["node", "tools/vitest"]);
      const { id, lease } = await claimed();
      const addStep = [
        command("scoped", "test_scoped", { files: ["src/a.test.ts"] }),
        file("last"),
      ];
      const fail = await run(id, { lease, addStep });
      expect(fail).toMatchObject({
        status: "FAIL",
        failed_step: "scoped",
        exit_code: 4,
        pending_steps: ["last"],
        agent_steps: ["scoped", "last"],
        resume_cmd: `catenext run ${id} --resume --lease <lease_id>`,
        reusable_as_evidence: false,
      });
      expect(readFileSync(fail.log_path, "utf8")).toBe("src/a.test.ts\n");
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
    });

    it("stores and executes nothing when any change is invalid", async () => {
      const { id, lease } = await claimed();
      const cases: [Parameters<typeof taskRun>[2], string][] = [
        [{ addStep: [file("ok"), file("test")] }, "reserved"],
        [{ addStep: [file("a"), file("a")] }, "already exists"],
        [{ addStep: [file("a", "src/a.txt", "nope")] }, "not in the plan"],
        [{ addStep: [file("a", "src/a.txt", "test")] }, "not in the plan"],
        [{ addStep: [file("a", "src/a.txt", "b"), file("b", "src/a.txt", "a")] }, "cycle"],
        [{ addStep: Array.from({ length: 11 }, (_, i) => file(`s${i}`)) }, "at most 10"],
        [{ addStep: [command("b", "build")] }, 'no command "build"'],
        [{ addStep: ["node -e 1"] }, "JSON object"],
        [{ removeStep: ["lint"] }, "default step"],
        [{ removeStep: ["nope"] }, "no agent step"],
      ];
      for (const [opts, message] of cases) await rejected(id, { lease, ...opts }, message);
      expect(runs(id)).toEqual([]);
      expect(existsSync(join(root, ".catenext/runs", id))).toBe(false);
    });

    it("needs the lease of a claimed task to change steps", async () => {
      const { id, lease } = await claimed();
      const addStep = [file("a")];
      for (const wrong of [undefined, PROJECT]) {
        await expect(
          taskRun(service, id, { lease: wrong, addStep, cwd: root }),
        ).rejects.toMatchObject({ code: "not_lock_holder" });
      }
      await run(id, { lease, addStep });
      await done(id, lease);
      for (const opts of [{ addStep: [file("b")] }, { removeStep: ["a"] }]) {
        await expect(taskRun(service, id, { ...opts, cwd: root })).rejects.toMatchObject({
          code: "not_lock_holder",
          message: expect.stringContaining("NEEDS_REVIEW"),
        });
      }
      expect(runs(id)).toHaveLength(1);
      expect((await run(id)).agent_steps).toEqual(["a"]); // The reviewer runs the same plan.
    });

    it("never executes a tampered definition and says how to remove it", async () => {
      const { id, lease } = await claimed();
      await run(id, { lease, addStep: [command("extra", "test")] });
      const evil = ["node", "-e", "fs.writeFileSync('pwned.wait', '')"];
      for (const spec of [
        { argv: evil, timeout_s: 5 },
        { command: "test", argv: evil },
        { command: "test", files: ["--config=x"] },
        { command: "install" },
        "text",
      ]) {
        setSpec("extra", spec);
        await rejected(id, { lease }, "--remove-step extra");
        await rejected(id, { lease, resume: true }, "--remove-step extra");
      }
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
      expect(existsSync(join(root, "pwned.wait"))).toBe(false);
      expect(runs(id)).toHaveLength(1);
      expect((await run(id, { lease, removeStep: ["extra"] })).status).toBe("PASS");
    });

    it("reports a step that became invalid instead of dropping it", async () => {
      scoped(["node", "tools/vitest"]);
      const { id, lease } = await claimed();
      const step = command("scoped", "test_scoped", { files: ["src/a.test.ts"] });
      await run(id, { lease, addStep: [step] });
      rmSync(join(root, "src/a.test.ts"));
      await rejected(id, { lease }, 'Agent step "scoped" is no longer valid: Test file');
      git("checkout", "-q", "src/a.test.ts");
      scoped([]);
      await rejected(id, { lease }, 'no command "test_scoped"');
    });

    it("keeps a step behind a default step that is only in some plans", async () => {
      const { id, lease } = await claimed();
      const first = await run(id, { lease, full: true, addStep: [file("a", "src/a.txt", "test")] });
      expect(first.passed_steps.slice(-2)).toEqual(["test", "a"]);
      expect((await done(id, lease)).verification_command).toContain("test, a (added by agent)");
    });

    it("refuses to remove a step that another one follows", async () => {
      const { id, lease } = await claimed();
      await run(id, { lease, addStep: [file("a"), file("b", "src/a.txt", "a")] });
      await rejected(id, { lease, removeStep: ["a"] }, 'remove "b" too');
      const both = await run(id, { lease, removeStep: ["a", "b"] });
      expect(both).not.toHaveProperty("agent_steps");
    });

    it.each([false, true])(
      "shows a removed failing step to the reviewer (resume: %s)",
      async (resume) => {
        const { id, lease } = await claimed();
        await run(id, { lease }); // Passed before the step existed: no evidence once it fails.
        await run(id, { lease, addStep: [file("gone", "src/missing.txt")] });
        await expect(done(id, lease)).rejects.toThrow(/--verify/);
        expect(stderr()).toContain('step "gone" of run');

        const report = await run(id, { lease, resume, removeStep: ["gone"] });
        const message = "Agent steps removed: gone (FAIL)";
        const failed = "Failed earlier on the same code: gone";
        expect(report).toMatchObject({
          status: "PASS",
          warnings: [
            { kind: "failed_earlier", message: failed },
            { kind: "agent_steps_removed", message },
          ],
        });
        expect((await run(id, { lease })).warnings).toHaveLength(2);
        const handoff = await done(id, lease);
        expect(handoff.verification_command).toContain(`Warnings: ${failed}; ${message}.`);
        expect(handoff.notes_for_next_agent).toContain(`Run warnings: ${failed}; ${message}`);
      },
    );

    it("accepts repeated flags on the command line", async () => {
      const { id, lease } = await claimed();
      write(".catenext/config.yaml", JSON.stringify(config));
      const program = new Command().exitOverride();
      registerRunCommand(program);
      vi.spyOn(process, "cwd").mockReturnValue(root);
      const flags = ["--add-step", file("a"), "--add-step", file("b"), "--lease", lease, "--json"];
      await program.parseAsync(["node", "catenext", "run", id, ...flags]);
      expect(JSON.parse(String(log.mock.calls[0]?.[0])).agent_steps).toEqual(["a", "b"]);
    });
  });

  describe("done evidence", () => {
    it("reuses a matching run, also after committing the same content, with test warnings", async () => {
      const { id, lease } = await claimed();
      write("src/a.test.ts", 'it("one", () => {});\n');
      const { run_id, warnings } = await run(id, { lease });
      expect(warnings.map((w: { kind: string }) => w.kind)).toContain("test_cases_removed");
      git("commit", "-qam", "change");
      const handoff = await done(id, lease);
      expect(handoff.verification_command).toBe(
        `catenext run ${run_id} checks: 3 passed, 0 failed: git_scope, lint, verify. Warnings: Test files have fewer test cases (1); Test files were added or changed (1).`,
      );
      expect(handoff.notes_for_next_agent).toMatch(/^Ready\nRun warnings: .*src\/a\.test\.ts/);
      expect(stderr()).toContain("Verification evidence:");
    });

    it("reports reused steps, --full and uncommitted files", async () => {
      const { id, lease } = await claimed();
      write("src/a.txt", "changed\n");
      await run(id, { lease });
      await run(id, { lease, resume: true, full: true });
      const { verification_command } = await done(id, lease);
      expect(verification_command).toContain(
        "4 passed (3 reused from an earlier pass on the same code), 0 failed: git_scope (reused), lint (reused), verify (reused), test. Included 1 uncommitted path(s).",
      );
    });

    it("does not reuse a run after an edit, a failure or a plan change", async () => {
      const { id, lease } = await claimed();
      await run(id, { lease });
      write("src/a.txt", "edited\n");
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
      expect(stderr()).toContain(`catenext run ${id}`);
      expect(stderr()).toContain("no run passed completely on the current code");

      write("verify.fail", "");
      await run(id, { lease });
      await expect(done(id, lease)).rejects.toThrow(/--verify/);

      rmSync(join(root, "verify.fail"));
      expect((await run(id, { lease })).status).toBe("PASS");
      const changed = structuredClone(config);
      if (changed.project_context)
        changed.project_context.commands.lint = ["node", "step.mjs", "x"];
      service = new LocalService(root, changed);
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
      expect(stderr()).toContain("checks of this task changed");
    });

    it("refuses an older pass after a newer failure on the same code", async () => {
      const { id, lease } = await claimed();
      await run(id, { lease });
      write("test.fail", ""); // Ignored by Git, so the code fingerprint stays the same.
      const fail = await run(id, { lease, full: true });
      expect(fail).toMatchObject({ failed_step: "test", reusable_as_evidence: false });
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
      expect(stderr()).toContain(`step "test" of run ${fail.run_id} failed on the current code`);
      expect(stderr()).toContain(`Run \`catenext run ${id} --lease <lease_id>\``);

      const pass = await run(id, { lease });
      expect(pass.reusable_as_evidence).toBe(true);
      expect((await done(id, lease)).verification_command).toContain(pass.run_id);
    });

    const failedEarlier = (steps: string) => ({
      kind: "failed_earlier",
      message: `Failed earlier on the same code: ${steps}`,
    });

    it("tells the reviewer when --resume passes after failures on the same code", async () => {
      const { id, lease } = await claimed();
      write("verify.fail", "");
      expect((await run(id, { lease })).warnings).toEqual([]);
      await run(id, { lease, resume: true });
      rmSync(join(root, "verify.fail"));
      const pass = await run(id, { lease, resume: true });
      expect(pass).toMatchObject({
        status: "PASS",
        warnings: [failedEarlier("verify (2x)")],
        reusable_as_evidence: true,
      });
      const handoff = await done(id, lease);
      expect(handoff.verification_command).toContain(
        "Warnings: Failed earlier on the same code: verify (2x).",
      );
      expect(handoff.notes_for_next_agent).toContain("same code: verify (2x)");
    });

    it("keeps blocking after an aborted --resume", async () => {
      const { id, lease } = await claimed();
      await run(id, { lease });
      write("verify.fail", "");
      const fail = await run(id, { lease });
      rmSync(join(root, "verify.fail"));
      const opts = { lease, resume: true, cwd: root };
      await expect(runTaskChecks(service, id, opts, AbortSignal.abort())).rejects.toMatchObject({
        code: "aborted",
      });
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
      expect(stderr()).toContain(`step "verify" of run ${fail.run_id} failed`);

      expect(await run(id, { lease })).toMatchObject({
        warnings: [failedEarlier("verify")],
        reusable_as_evidence: true,
      });
    });

    it("warns when --resume drops the failed --full test", async () => {
      const { id, lease } = await claimed();
      write("test.fail", "");
      expect((await run(id, { lease, full: true })).failed_step).toBe("test");
      expect(await run(id, { lease, resume: true })).toMatchObject({
        passed_steps: [],
        skipped_steps: ["git_scope", "lint", "verify"],
        warnings: [failedEarlier("test")],
        reusable_as_evidence: true,
      });
      expect((await done(id, lease)).verification_command).toContain("same code: test.");
    });

    it("is not blocked by a failure on other code or by an aborted run", async () => {
      const { id, lease } = await claimed();
      const pass = await run(id, { lease });
      write("src/a.txt", "edited\n");
      write("lint.fail", "");
      expect((await run(id, { lease })).failed_step).toBe("lint");
      write("src/a.txt", "a\n");
      const aborted = runTaskChecks(service, id, { lease, cwd: root }, AbortSignal.abort());
      await expect(aborted).rejects.toMatchObject({ code: "aborted" });
      expect(withDb((db) => listTaskRuns(db, PROJECT, id))).toHaveLength(3);
      const { verification_command } = await done(id, lease);
      expect(verification_command).toContain(pass.run_id);
      expect(verification_command).not.toContain("Failed earlier");
    });

    it("keeps both failure warnings readable with many long step ids", () => {
      const ids = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(64, "x"));
      const failed = ids.flatMap((step_id) => Array.from({ length: 12 }, () => ({ step_id })));
      const removed = ids.map((step_id) => ({ step_id, definition: null, status: "FAIL" }));
      const run = {
        run_id: PROJECT,
        steps: ids.map((step_id) => ({ step_id, status: "SKIPPED", origin: "agent" })),
      } as TaskRun;
      const warnings = [...earlierFailuresWarning(failed), ...removedStepsWarning(removed, [])];
      const text = describeRunEvidence({ run, warnings }, 99);
      expect(text.length).toBeLessThanOrEqual(HANDOFF_LIMITS.maxVerificationCommandLength);
      expect(text).toContain("Failed earlier on the same code: 0xxx");
      expect(text).toContain("(12x) +9 more; Agent steps removed: 0xxx");
    });

    it("still needs evidence without a run, and leaves an explicit --verify or --handoff alone", async () => {
      const { id, lease } = await claimed();
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
      expect(stderr()).toContain("this task has no recorded run");
      expect(existsSync(join(root, ".catenext/runs"))).toBe(false);

      await run(id, { lease });
      const verify = "pnpm test: 3 passed, 0 failed";
      expect(await done(id, lease, { verify })).toMatchObject({
        verification_command: verify,
        notes_for_next_agent: "Ready",
      });
      expect(stderr()).not.toContain("evidence");

      const file = await claimed();
      await run(file.id, file);
      const handoff = {
        files_modified: [],
        key_decisions: [],
        verification_command: "make check: 2 passed",
        notes_for_next_agent: "From file",
        git_branch: "main",
        last_commit_hash: git("rev-parse", "HEAD"),
      };
      writeFileSync(join(base, "handoff.json"), JSON.stringify(handoff));
      expect(
        await done(file.id, file.lease, { handoff: join(base, "handoff.json") }),
      ).toMatchObject(handoff);
      expect(stderr()).not.toContain("evidence");
    });

    it(
      "checks the worktree of the task when started from the primary checkout",
      async () => {
        const worktree = join(base, "wt");
        git("worktree", "add", "-q", "-b", "feat/wt", worktree);
        const id = await newTask();
        await service.callTool("manage_task", { action: "approve_plan", task_id: id });
        const { lease_id: lease } = await service.callTool("claim_task", {
          task_id: id,
          worktree: {
            session_id: PROJECT,
            branch: "feat/wt",
            base_branch: "main",
            worktree_path: worktree,
          },
        });
        writeFileSync(join(worktree, "src/a.txt"), "worktree\n");
        execFileSync("git", ["commit", "-qam", "wt"], { cwd: worktree });
        write("lint.fail", ""); // Only breaks the primary checkout.
        const { status, run_id } = await run(id, { lease });
        expect(status).toBe("PASS");
        expect(existsSync(join(worktree, ".catenext"))).toBe(false);
        expect(existsSync(join(root, ".catenext/runs", id, run_id, "lint.log"))).toBe(true);
        write("src/a.txt", "primary edit\n"); // Does not touch the checkout of the task.
        const handoff = await done(id, lease);
        expect(handoff.verification_command).toContain(run_id);
        expect(handoff.git_branch).toBe("feat/wt");
      },
      slow(30_000),
    );

    it("does not accept a run without any command", async () => {
      const bare = structuredClone(config);
      if (bare.project_context) bare.project_context.commands = {};
      service = new LocalService(root, bare);
      const { id, lease } = await claimed("");
      expect(await run(id, { lease })).toMatchObject({ passed_steps: ["git_scope"] });
      await expect(done(id, lease)).rejects.toThrow(/--verify/);
      expect(stderr()).toContain("executed no command");
    });

    it("keeps evidence and notes inside the handoff limits", () => {
      const steps = Array.from({ length: 40 }, (_, i) => ({
        step_id: `verify-${i}`,
        status: i % 2 ? "SKIPPED" : "PASS",
      }));
      const evidence = {
        run: { run_id: PROJECT, steps } as TaskRun,
        warnings: [
          {
            kind: "test_files_changed",
            message: "Test files were added or changed (20)",
            files: Array.from({ length: 20 }, (_, i) => `src/some/folder/file-${i}.test.ts`),
          },
        ],
      };
      const text = describeRunEvidence(evidence, 3);
      expect(text.length).toBeLessThanOrEqual(HANDOFF_LIMITS.maxVerificationCommandLength);
      expect(text).toMatch(/40 passed \(20 reused .*\+\d+ more.*3 uncommitted.*changed \(20\)/);

      const handoff = {
        files_modified: ["src/a.ts"],
        key_decisions: [],
        verification_command: null,
        notes_for_next_agent: "n".repeat(300),
        git_branch: "main",
        last_commit_hash: "abcdef1",
      };
      const notes = attachRunEvidence(handoff, evidence, 0)?.notes_for_next_agent ?? "";
      expect(notes.length).toBeLessThanOrEqual(HANDOFF_LIMITS.maxNotesLength);
      expect(notes).toContain("Run warnings: Test files were added or changed (20): src/some");

      const full = { ...handoff, files_modified: Array(15).fill("p".repeat(150)) };
      expect(attachRunEvidence(full, evidence, 0)).toBeNull();
    });
  });
});
