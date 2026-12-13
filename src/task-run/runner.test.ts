import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { LocalTask } from "../core/state.js";
import { openDatabaseAt } from "../db/open.js";
import { saveTask } from "../db/project-codec.js";
import { LocalStore } from "../db/store.js";
import { insertTaskEvents } from "../db/task-events.js";
import { findLatestPassingTaskRun, getTaskRun } from "../db/task-run-store.js";
import { getPath, setPath } from "../test-helpers/env-path.js";
import { createGitTemplate, type GitTemplate } from "../test-helpers/git-template.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { cmdShimInvocation } from "./checks.js";
import {
  commandStep,
  computeCodeFingerprint,
  fileExistsStep,
  parseVerifyCommand,
  planTaskRun,
  runTask,
  STEP_LOG_MAX_BYTES,
  type TaskRunOptions,
} from "./index.js";
import { ensureRunDir, ensureRunsDir, StepLog, StreamScrubber } from "./log-store.js";

const P = randomUUID();
const T = randomUUID();
const OTHER = randomUUID();
const EPIC = randomUUID();
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

/** Writes its name to trace.txt (ignored by Git) and fails while `<name>.fail` exists. */
const STEP_SCRIPT = `
import { appendFileSync, existsSync } from "node:fs";
const name = process.argv[2];
appendFileSync("trace.txt", name + "\\n");
if (existsSync(name + ".fail")) { console.error("Error: " + name + " failed"); process.exit(3); }
`;

const task = (id: string, patch: Partial<LocalTask> = {}): LocalTask => ({
  id,
  epicId: EPIC,
  title: "Task",
  instruction: "Do it",
  status: "IN_PROGRESS",
  dependencies: [],
  target: "repo",
  role: "backend",
  persona: null,
  position: 0,
  requiresApproval: true,
  revision: 0,
  stale: false,
  scope_files: ["src"],
  ...patch,
});

describe("task runner", () => {
  let template: GitTemplate;
  let base: string;
  let root: string;
  let dbFile: string;

  beforeAll(async () => {
    template = await createGitTemplate({
      files: {
        "step.mjs": STEP_SCRIPT,
        "src/a.txt": "a\n",
        "src/a.test.ts": 'it("one", () => {});\nit("two", () => {});\n',
        "other/b.txt": "b\n",
        ".gitignore": "trace.txt\n*.fail\n",
      },
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_DATE: ago(3),
        GIT_COMMITTER_DATE: ago(3),
      },
    });
  });
  afterAll(() => template.cleanup());

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "catenext-run-test-"));
    root = join(base, "repo");
    await template.cloneTo(root);
    mkdirSync(join(root, ".catenext"));
    dbFile = join(root, ".catenext", "catenext.sqlite");
    withDb((db) => {
      db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(P, ago(5));
      db.prepare("INSERT INTO epics (id, project_id, title) VALUES (?, ?, 'E')").run(EPIC, P);
    });
    setTask({ verify_command: "node step.mjs verify" });
    event(T, "approve_plan", 2);
    event(T, "claim", 1);
  });
  afterEach(() => rmTemp(base));

  function withDb<R>(run: (db: ReturnType<typeof openDatabaseAt>) => R): R {
    const db = openDatabaseAt(dbFile);
    try {
      return run(db);
    } finally {
      db.close();
    }
  }
  const setTask = (patch: Partial<LocalTask> = {}, id = T) =>
    withDb((db) => saveTask(db, P, task(id, patch)));
  const event = (task_id: string, name: string, hours: number, detail?: Record<string, unknown>) =>
    withDb((db) =>
      insertTaskEvents(db, P, [
        { task_id, event: name, actor: "human", detail, created_at: ago(hours) },
      ]),
    );
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = (hours = 0) =>
    execFileSync("git", ["-c", "core.safecrlf=false", "commit", "-qam", "change"], {
      cwd: root,
      env: { ...process.env, GIT_COMMITTER_DATE: ago(hours) },
    });
  /** Names of the scripts executed since the last call. */
  const trace = () => {
    const file = join(root, "trace.txt");
    const names = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    writeFileSync(file, "");
    return names.filter(Boolean);
  };
  const options = (patch: Partial<TaskRunOptions> = {}): TaskRunOptions => ({
    store: new LocalStore(dbFile),
    projectId: P,
    taskId: T,
    root,
    config: {
      project_context: {
        commands: {
          lint: ["node", "step.mjs", "lint"],
          build: ["node", "step.mjs", "build"],
          test: ["node", "step.mjs", "test"],
        },
      } as never,
    },
    ...patch,
  });
  const run = (patch: Partial<TaskRunOptions> = {}) => runTask(options(patch));
  const evidence = async () => findLatestAt(await computeCodeFingerprint(root));
  const findLatestAt = (fingerprint: string | null) =>
    withDb((db) => findLatestPassingTaskRun(db, P, T, fingerprint)?.run_id);

  describe("plan and execution", () => {
    it("runs git_scope, lint, build and verify_command in order, without the full test", async () => {
      const report = await run();
      expect(report).toMatchObject({
        status: "PASS",
        passed: ["git_scope", "lint", "build", "verify"],
        skipped: [],
        pending: [],
        failed_step: null,
        resume_cmd: null,
        timed_out: false,
        reusable_as_evidence: true,
        metrics: { steps: 4, executed: 4, passed: 4, returned_bytes: 0 },
      });
      expect(trace()).toEqual(["lint", "build", "verify"]);
      expect(await evidence()).toBe(report.run_id);

      const dir = join(root, ".catenext/runs", T, report.run_id);
      const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
      expect(meta).toMatchObject({ status: "PASS", run_id: report.run_id, task_id: T });
      expect(meta.steps.map((step: { status: string }) => step.status)).toEqual(
        Array(4).fill("PASS"),
      );
      expect(existsSync(join(dir, "lint.log"))).toBe(true);
    });

    it("runs the full test command when asked or when there is no verify_command", async () => {
      expect((await run({ full: true })).passed.slice(-2)).toEqual(["verify", "test"]);
      setTask();
      expect((await run()).passed).toEqual(["git_scope", "lint", "build", "test"]);
    });

    it("does not run the same command twice and skips unconfigured ones", async () => {
      setTask({ verify_command: "node step.mjs test && node step.mjs lint" });
      expect((await run({ full: true })).passed).toEqual([
        "git_scope",
        "lint",
        "build",
        "verify-1",
      ]);
      const plan = await planTaskRun(options({ config: {} }));
      expect(plan.steps.map((step) => step.step_id)).toEqual(["git_scope", "verify-1", "verify-2"]);
    });

    it("stops at the first failure with a compact error and a resume command", async () => {
      write("build.fail", "");
      const report = await run();
      expect(report).toMatchObject({
        status: "FAIL",
        passed: ["git_scope", "lint"],
        pending: ["verify"],
        failed_step: "build",
        exit_code: 3,
        error_excerpt: "Error: build failed",
        resume_cmd: `catenext run ${T} --resume`,
        reusable_as_evidence: false,
      });
      expect(readFileSync(report.log_path as string, "utf8")).toBe("Error: build failed\n");
      expect(report.metrics.raw_output_bytes).toBeGreaterThan(report.metrics.returned_bytes);
      expect(await evidence()).toBeUndefined();
    });

    it("appends extra steps and rejects unsafe or duplicate step ids", async () => {
      const extraSteps = [
        commandStep("types", ["node", "step.mjs", "types"], { origin: "agent" }),
        fileExistsStep("output", "src/a.txt", "agent"),
        fileExistsStep("gone", "../outside.txt", "agent"),
      ];
      const report = await run({ extraSteps });
      expect(report.passed.slice(-2)).toEqual(["types", "output"]);
      expect(report).toMatchObject({ failed_step: "gone", exit_code: null });
      for (const id of ["../x", "lint", "nul", "A", ""]) {
        await expect(run({ extraSteps: [commandStep(id, ["node"])] })).rejects.toMatchObject({
          code: "invalid_input",
        });
      }
    });

    it("fails a step whose program is missing or inside the checkout", async () => {
      for (const [command, message] of [
        ["catenext-no-such-program", "not found on PATH"],
        ["./step.mjs", "must be a name on PATH"],
      ] as const) {
        setTask({ verify_command: command });
        const report = await run({ config: {} });
        expect(report).toMatchObject({ failed_step: "verify", exit_code: null });
        expect(report.error_excerpt).toContain(message);
      }
    });

    // Windows only: `.cmd` shims exist only there; the quoting itself is unit-tested below.
    it.skipIf(process.platform !== "win32")(
      "runs a .cmd shim from PATH or by path with every argument literal",
      async () => {
        const bin = join(base, "bin");
        mkdirSync(bin);
        const echo = join(bin, "echo.mjs");
        writeFileSync(echo, "console.log(JSON.stringify(process.argv.slice(2))); process.exit(1);");
        writeFileSync(join(bin, "argv-echo.cmd"), `@"${process.execPath}" "${echo}" %*\r\n`);
        // A shim of the same name in the checkout must never run.
        write("argv-echo.cmd", "@echo planted> planted.txt\r\n");
        mkdirSync(join(root, ".git/info"), { recursive: true });
        writeFileSync(join(root, ".git/info/exclude"), "argv-echo.cmd\nplanted.txt\npwned.txt\n");
        const env = { ...process.env };
        setPath(`${bin}${delimiter}${getPath(env)}`, env);
        const args = [
          "a & b",
          "c | d > e ^ f (g)",
          "dir\\",
          "",
          "two  words",
          "& echo x> pwned.txt",
        ];
        for (const program of ["argv-echo", join(bin, "argv-echo.cmd")]) {
          const report = await run({
            config: {},
            env,
            extraSteps: [commandStep("shim", [program, ...args])],
          });
          expect(report).toMatchObject({ failed_step: "shim", exit_code: 1 });
          expect(JSON.parse(readFileSync(report.log_path as string, "utf8"))).toEqual(args);
        }
        for (const file of ["planted.txt", "pwned.txt"]) {
          expect(existsSync(join(root, file))).toBe(false);
        }
      },
      slow(20_000),
    );

    it("filters the environment of the steps", async () => {
      write("src/env.mjs", "console.log(Object.keys(process.env).join()); process.exit(1);");
      setTask({ verify_command: "node src/env.mjs" });
      const env = { ...process.env, MY_API_TOKEN: "x", GIT_DIR: "/nowhere" };
      const report = await run({ config: {}, env });
      expect(report.error_excerpt).toContain("CATENEXT_VERIFY_MAX_WORKERS");
      expect(report.error_excerpt).not.toMatch(/MY_API_TOKEN|GIT_DIR/);
    });

    it(
      "kills the whole process tree on timeout",
      async () => {
        write(
          "src/hang.mjs",
          `import { spawn } from "node:child_process";
           const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
           console.log("pid=" + child.pid);
           setInterval(() => {}, 1000);`,
        );
        setTask({ verify_command: "node src/hang.mjs" });
        const report = await run({ config: {}, timeoutS: 2 });
        expect(report).toMatchObject({ status: "FAIL", timed_out: true, exit_code: null });
        expect(report.error_excerpt).toMatch(/^Timed out after 2 s\.\npid=\d+$/);
        const pid = Number(/pid=(\d+)/.exec(report.error_excerpt ?? "")?.[1]);
        await expect.poll(() => isAlive(pid), { timeout: 5000 }).toBe(false);
      },
      slow(20_000),
    );

    it(
      "does not wait for a background process that keeps the output open",
      async () => {
        write(
          "src/daemon.mjs",
          `import { spawn } from "node:child_process";
           // Outside the checkout: on Windows a live working directory blocks the test cleanup.
           const options = { stdio: "inherit", detached: true, cwd: ${JSON.stringify(tmpdir())} };
           spawn(process.execPath, ["-e", "setTimeout(() => {}, 12_000)"], options).unref();`,
        );
        setTask({ verify_command: "node src/daemon.mjs" });
        const report = await run({ config: {} });
        expect(report.status).toBe("PASS");
        expect(report.metrics.duration_ms).toBeLessThan(10_000);
      },
      slow(20_000),
    );

    it(
      "aborts a running step and can be resumed",
      async () => {
        // Outside the checkout, so the marker does not change the code fingerprint.
        const started = join(base, "verify.started");
        write(
          "src/hang.mjs",
          `import { writeFileSync } from "node:fs";
           writeFileSync(${JSON.stringify(started)}, "");
           setInterval(() => {}, 1000);`,
        );
        setTask({ verify_command: "node src/hang.mjs" });
        const controller = new AbortController();
        const outcome = run({ config: {}, signal: controller.signal }).then(
          () => null,
          (error: unknown) => error,
        );
        // Abort once verify runs: git_scope has then passed and been recorded, on slow runners too.
        await expect.poll(() => existsSync(started), { timeout: 10_000 }).toBe(true);
        controller.abort();
        expect(await outcome).toMatchObject({ code: "aborted" });
        setTask({ verify_command: "node step.mjs verify" });
        expect(await run({ resume: true })).toMatchObject({
          status: "PASS",
          skipped: ["git_scope"],
        });
      },
      slow(20_000),
    );
  });

  describe("resume and evidence", () => {
    it("skips passed steps on unchanged code, also after a commit of the same content", async () => {
      write("src/a.txt", "edited\n");
      write("verify.fail", "");
      const first = await run();
      expect(first.failed_step).toBe("verify");
      trace();
      commit();
      execFileSync("git", ["clean", "-qfX", "--", "verify.fail"], { cwd: root });
      const second = await run({ resume: true });
      expect(second).toMatchObject({
        status: "PASS",
        run_id: first.run_id,
        passed: ["verify"],
        skipped: ["git_scope", "lint", "build"],
        rerun: [],
        reusable_as_evidence: true,
      });
      expect(trace()).toEqual(["verify"]);
    });

    it("reruns passed steps when the code changed", async () => {
      write("verify.fail", "");
      await run();
      trace();
      write("src/a.txt", "fixed\n");
      execFileSync("git", ["clean", "-qfX", "--", "verify.fail"], { cwd: root });
      const report = await run({ resume: true });
      expect(report.rerun).toEqual(
        ["git_scope", "lint", "build"].map((step_id) => ({ step_id, reason: "code_changed" })),
      );
      expect(report).toMatchObject({ status: "PASS", skipped: [], reusable_as_evidence: true });
      expect(trace()).toEqual(["lint", "build", "verify"]);
    });

    it("reruns only the step whose command changed", async () => {
      await run();
      setTask({ verify_command: "node step.mjs other" });
      const report = await run({ resume: true });
      expect(report).toMatchObject({
        passed: ["verify"],
        rerun: [{ step_id: "verify", reason: "spec_changed" }],
      });
    });

    it("starts a new run when there is nothing to resume", async () => {
      const report = await run({ resume: true });
      expect(report.status).toBe("PASS");
      expect(report.warnings.map(({ kind }) => kind)).toContain("no_previous_run");
    });

    it("is not evidence when a step rewrites code, until a resume confirms the new code", async () => {
      const before = await computeCodeFingerprint(root);
      write(
        "step.mjs",
        `${STEP_SCRIPT}
         import { writeFileSync } from "node:fs";
         if (name === "build") writeFileSync("src/a.txt", "generated\\n");`,
      );
      setTask({ scope_files: ["src", "step.mjs"], verify_command: "node step.mjs verify" });
      const planned = await computeCodeFingerprint(root);
      const first = await run();
      expect(first).toMatchObject({
        status: "PASS",
        code_changed_during_run: true,
        reusable_as_evidence: false,
        resume_cmd: `catenext run ${T} --resume`,
      });
      const after = await computeCodeFingerprint(root);
      expect(first.code_fingerprint).toBe(after);
      for (const value of [before, planned, after]) expect(findLatestAt(value)).toBeUndefined();
      const steps = withDb((db) => getTaskRun(db, P, first.run_id))?.steps;
      expect(steps?.map((step) => step.code_fingerprint)).toEqual([planned, planned, null, after]);

      const second = await run({ resume: true });
      expect(second).toMatchObject({
        skipped: ["verify"],
        passed: ["git_scope", "lint", "build"],
        reusable_as_evidence: true,
      });
      expect(await evidence()).toBe(first.run_id);
    });

    it("is not evidence when code changes and is restored in later steps", async () => {
      const file = JSON.stringify(join(root, "src/a.txt"));
      const set = (text: string) =>
        ["node", "-e", `fs.writeFileSync(${file}, ${JSON.stringify(text)})`] as const;
      const extraSteps = [commandStep("edit", set("b\n")), commandStep("restore", set("a\n"))];
      const planned = await computeCodeFingerprint(root);
      const report = await run({ extraSteps });
      expect(report).toMatchObject({ status: "PASS", code_fingerprint: planned });
      expect(report).toMatchObject({ code_changed_during_run: true, reusable_as_evidence: false });
      expect(findLatestAt(planned)).toBeUndefined();
    });

    it("never skips without a fingerprint", async () => {
      await template.cloneTo(join(root, "src/nested"));
      write("src/nested/src/a.txt", "dirty\n");
      const first = await run();
      expect(first).toMatchObject({ code_fingerprint: null, reusable_as_evidence: false });
      const second = await run({ resume: true });
      expect(second.skipped).toEqual([]);
      expect(second.rerun[0]?.reason).toBe("fingerprint_unavailable");
    });
  });

  describe("verify_command approval", () => {
    const rejected = (code: string) => expect(run()).rejects.toMatchObject({ code });

    it("refuses a command changed after the latest approval, until it is approved again", async () => {
      event(T, "update", 0, { fields: ["title"] });
      expect((await run()).status).toBe("PASS");
      trace();
      event(T, "update", 0, { fields: ["title", "verify_command"] });
      await rejected("verify_command_unapproved");
      expect(trace()).toEqual([]);
      // Order is by event id; the clock of this approval is older than the update.
      event(T, "approve_plan", 4);
      expect((await run()).status).toBe("PASS");
    });

    it("refuses drafts and tasks without a recorded approval", async () => {
      setTask({ status: "DRAFT", verify_command: "node step.mjs verify" });
      await rejected("verify_command_unapproved");
      setTask({ verify_command: "node step.mjs verify" });
      withDb((db) => db.exec("DELETE FROM task_events WHERE event = 'approve_plan'"));
      await rejected("verify_command_unapproved");
    });

    it("runs nothing when the command needs a shell", async () => {
      setTask({ verify_command: "node step.mjs verify | cat" });
      await rejected("verify_command_unsupported");
      expect(trace()).toEqual([]);
    });
  });

  describe("git_scope", () => {
    const scope = async (patch: Partial<TaskRunOptions> = {}) => run({ config: {}, ...patch });

    it("flags committed, uncommitted and untracked files, but not earlier commits", async () => {
      write("other/b.txt", "earlier task\n");
      commit(2);
      expect((await scope()).status).toBe("PASS");

      write("other/b.txt", "committed\n");
      commit();
      write("step.mjs", `${STEP_SCRIPT}\n`);
      write("untracked.txt", "x");
      const report = await scope();
      expect(report).toMatchObject({ failed_step: "git_scope", pending: ["verify"] });
      for (const path of ["other/b.txt", "step.mjs", "untracked.txt"]) {
        expect(report.error_excerpt).toContain(path);
      }
      expect(report.error_excerpt).not.toContain(".catenext");
    });

    it("ignores files of tasks sharing the checkout, also after their handoff", async () => {
      setTask({ scope_files: ["other"] }, OTHER);
      write("other/b.txt", "parallel\n");
      expect((await scope()).status).toBe("PASS");
      setTask({ scope_files: ["other"], status: "NEEDS_REVIEW" }, OTHER);
      expect((await scope()).failed_step).toBe("git_scope");
      event(OTHER, "handoff", 0);
      expect((await scope()).status).toBe("PASS");
      write("elsewhere.txt", "x");
      const report = await scope();
      expect(report.error_excerpt).toContain("1 changed file(s) outside");
    });

    it("compares a separate worktree with its base branch and honours no foreign scope", async () => {
      execFileSync("git", ["switch", "-qc", "work"], { cwd: root });
      const branch = { repo: "repo", name: "work", base_branch: "main" };
      setTask({ branch, verify_command: "node step.mjs verify" });
      setTask({ scope_files: ["other"] }, OTHER);
      write("other/b.txt", "x\n");
      commit(2); // Before the claim, yet not on the base branch.
      expect((await scope()).failed_step).toBe("git_scope");
    });

    it("fails with a clear message when the starting commit is unknown", async () => {
      withDb((db) => db.exec("DELETE FROM task_events WHERE event = 'claim'"));
      const report = await scope();
      expect(report.failed_step).toBe("git_scope");
      expect(report.error_excerpt).toContain("cannot determine which commit");
      expect((await scope({ base: "HEAD" })).status).toBe("PASS");
      expect((await scope({ base: "--output=x" })).failed_step).toBe("git_scope");
    });

    it("warns about changed, weakened and deleted tests without failing", async () => {
      write("src/a.test.ts", 'it.skip("one", () => {});\n');
      const changed = await scope();
      expect(changed.status).toBe("PASS");
      expect(changed.warnings.map(({ kind, files }) => [kind, files])).toEqual([
        ["test_cases_removed", ["src/a.test.ts"]],
        ["test_cases_disabled", ["src/a.test.ts"]],
        ["test_files_changed", ["src/a.test.ts"]],
      ]);
      execFileSync("git", ["rm", "-qf", "src/a.test.ts"], { cwd: root });
      expect((await scope()).warnings).toMatchObject([
        { kind: "test_files_deleted", files: ["src/a.test.ts"] },
      ]);
    });
  });

  describe("runs directory", () => {
    it("excludes a custom directory inside the checkout", async () => {
      const env = { ...process.env, CATENEXT_RUNS_DIR: "my-logs" };
      const report = await run({ env });
      expect(report).toMatchObject({ status: "PASS", reusable_as_evidence: true });
      expect(existsSync(join(root, "my-logs", T, report.run_id, "lint.log"))).toBe(true);
    });

    it("refuses directories that contain code", async () => {
      for (const dir of [".", "..", "src"]) {
        const env = { ...process.env, CATENEXT_RUNS_DIR: dir };
        await expect(run({ env })).rejects.toMatchObject({ code: "invalid_input" });
      }
    });

    it("accepts only UUIDs and real directories", async () => {
      const dir = await ensureRunsDir(root, {});
      await expect(ensureRunDir(dir, "../x", randomUUID())).rejects.toThrow("UUID");
      await expect(ensureRunDir(dir, T, "..")).rejects.toThrow("UUID");
      // A junction needs no privilege on Windows; elsewhere the type is ignored.
      symlinkSync(base, join(dir, T), "junction");
      await expect(ensureRunDir(dir, T, randomUUID())).rejects.toThrow("not a directory");
    });

    // POSIX only: Windows has no mode bits; the files inherit the ACL of the user profile.
    it.skipIf(process.platform === "win32")("keeps logs private", async () => {
      const { run_id } = await run();
      const dir = join(root, ".catenext/runs", T, run_id);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(dirname(dirname(dir))).mode & 0o777).toBe(0o700);
      for (const file of ["lint.log", "meta.json"]) {
        expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
      }
    });
  });

  describe("logs", () => {
    // Built at run time so that secret scanners ignore this file.
    const token = `ghp_${"a1B2".repeat(9)}`;

    it("scrubs logs, excerpts and stored commands", async () => {
      write("src/leak.mjs", `console.log("Error: " + process.argv[2]); process.exit(1);`);
      setTask({ verify_command: `node src/leak.mjs ${token}` });
      const report = await run({ config: {} });
      expect(report.error_excerpt).toBe("Error: [REDACTED:github_token]");
      const files = [
        report.log_path as string,
        join(dirname(report.log_path as string), "meta.json"),
      ];
      for (const file of files) expect(readFileSync(file, "utf8")).not.toContain(token);
      const stored = withDb((db) => getTaskRun(db, P, report.run_id));
      expect(JSON.stringify(stored)).not.toContain(token);
    });

    it("scrubs a secret wherever the stream is split", () => {
      const key = ["-----BEGIN RSA PRIVATE KEY-----", "MIIabc", "-----END RSA PRIVATE KEY-----"];
      const text = `a ${token} b\npassword:\n  hunter2-hunter2\n\u001b[31mtoken\u001b[0m=${token}\n${key.join("\n")}\nend`;
      const whole = new StreamScrubber();
      const expected = whole.push(text) + whole.end();
      for (const gone of ["ghp_", "hunter2", "MIIabc", "\u001b"])
        expect(expected).not.toContain(gone);
      expect(expected).toMatch(/^a .*\nend$/s);
      for (let i = 0; i <= text.length; i += 1) {
        const split = new StreamScrubber();
        expect(split.push(text.slice(0, i)) + split.push(text.slice(i)) + split.end()).toBe(
          expected,
        );
      }
    });

    it("bounds endless lines without leaking a secret at the cut", () => {
      const scrubber = new StreamScrubber();
      let out = "";
      for (let i = 0; i < 100; i += 1) out += scrubber.push("x".repeat(10_000));
      out += scrubber.push(`${token}\nnext\n`) + scrubber.end();
      expect(out.length).toBeLessThan(300_000);
      expect(out).toMatch(/\[long line cut\] \.\.\.\nnext\n$/);
    });

    it("keeps the start and the end of a log above the size limit", async () => {
      const log = await StepLog.create(base, "big");
      log.write("stdout", Buffer.from("first line\n"));
      const chunk = Buffer.from(`${"é".repeat(40)}\n`.repeat(1000));
      for (let i = 0; i < 60; i += 1) log.write("stderr", chunk);
      log.write("stdout", Buffer.from("last line"));
      const result = log.close();
      expect(result.raw_bytes).toBe(11 + 60 * chunk.length + 9);
      const stored = readFileSync(result.log_path, "utf8");
      expect(stored).toBe(result.text);
      expect(statSync(result.log_path).size).toBeLessThanOrEqual(STEP_LOG_MAX_BYTES);
      expect(stored).toMatch(/^first line\n/);
      expect(stored).toMatch(/output omitted.*last line$/s);
      expect(stored).not.toContain("\ufffd");
    });
  });
});

describe("parseVerifyCommand", () => {
  it("splits commands, quotes and leading directories", () => {
    expect(parseVerifyCommand(`pnpm --filter "a b" test -- 'x*' "" && pnpm lint`)).toEqual([
      { argv: ["pnpm", "--filter", "a b", "test", "--", "x*", ""] },
      { argv: ["pnpm", "lint"] },
    ]);
    expect(parseVerifyCommand("cd apps/cli && a && cd .. && b && cd .. && c")).toEqual([
      { argv: ["a"], cwd: "apps/cli" },
      { argv: ["b"], cwd: "apps" },
      { argv: ["c"] },
    ]);
  });

  it.each([
    ...["a | b", "a; b", "a || b", "a > f", "a < f", "a $(b)", "a `b`", "a &", "a & b", "a $B"],
    ...[
      'a "$B"',
      'a "`b`"',
      "(a)",
      "a\nb",
      "a &&",
      "&& a",
      "a && && b",
      "a 'b",
      "a *.ts",
      "a {b,c}",
    ],
    ...["~/a", "a # b", "a b\\ c", "A=1 b", "export A=1", "cd /tmp && a", "cd .. && a", "cd a", ""],
    ...["cd a b && c", "cd - && a", "cd C:/x && a"],
  ])("rejects %j", (command) => {
    expect(() => parseVerifyCommand(command)).toThrow("verify_command is run without a shell");
  });
});

describe("cmdShimInvocation", () => {
  const shim = "C:\\Program Files\\nodejs\\pnpm.cmd";

  it("quotes every argument for cmd.exe", () => {
    expect(cmdShimInvocation(shim, ["run", "a & b | c > d ^ e", "dir\\"], "C:\\Windows")).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/v:off", "/s", "/c", `""${shim}" "run" "a & b | c > d ^ e" "dir\\\\""`],
      windowsVerbatimArguments: true,
    });
  });

  it.each(['a" & calc', "%PATH%", "a!b", "a\nb"])("refuses %j", (arg) => {
    expect(() => cmdShimInvocation(shim, [arg], "C:\\Windows")).toThrow("cannot be passed safely");
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
