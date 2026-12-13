import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalTask } from "../core/state.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { openDatabaseAt } from "./open.js";
import { saveTask } from "./project-codec.js";
import { LocalStore } from "./store.js";
import {
  createTaskRun,
  deleteTaskRun,
  findLatestPassingTaskRun,
  getTaskRun,
  getTaskRunTotals,
  isTaskRunStepReusable,
  listTaskRunFailures,
  listTaskRuns,
  recordTaskRunStep,
  resumeTaskRun,
  type TaskRunStepInput,
} from "./task-run-store.js";

const P = randomUUID();
const OTHER = randomUUID();
const T = randomUUID();
const epicId = randomUUID();

const task = (id = T): LocalTask => ({
  id,
  epicId,
  title: "Task",
  instruction: "Do it",
  status: "TODO",
  dependencies: [],
  target: "catenext",
  role: "backend",
  persona: null,
  position: 0,
  requiresApproval: true,
  revision: 0,
  stale: false,
});

const LINT: TaskRunStepInput = {
  step_id: "lint",
  kind: "command",
  spec: { argv: ["pnpm", "lint"] },
  check_spec: { type: "exit_code", equals: 0 },
  spec_hash: "h-lint",
};
const TEST: TaskRunStepInput = {
  step_id: "test",
  kind: "command",
  spec: { argv: ["pnpm", "test"] },
  origin: "agent",
  spec_hash: "h-test",
};
const STEPS = [LINT, TEST];

function seed(db: DatabaseSync): void {
  for (const project of [P, OTHER]) {
    db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(project, "2026-01-01");
    db.prepare("INSERT INTO epics (id, project_id, title) VALUES (?, ?, 'E')").run(epicId, project);
    saveTask(db, project, task());
  }
}

function count(db: DatabaseSync, table: "task_run_plans" | "task_run_steps"): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);
}

describe("task run store", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = openDatabaseAt(":memory:");
    seed(db);
  });
  afterEach(() => db.close());

  const create = (run_id: string, fingerprint: string | null = "fp1", steps = STEPS, project = P) =>
    createTaskRun(db, project, { run_id, task_id: T, code_fingerprint: fingerprint, steps });
  const pass = (
    run_id: string,
    step_id: string,
    code_fingerprint: string | null = "fp1",
    project = P,
  ) =>
    recordTaskRunStep(db, project, run_id, step_id, {
      status: "PASS",
      code_fingerprint,
      exit_code: 0,
      duration_ms: 10,
      log_path: `${step_id}.log`,
      raw_output_bytes: 1000,
      returned_bytes: 50,
    });
  const passAll = (run_id: string, fingerprint: string | null = "fp1", project = P) => {
    for (const { step_id } of STEPS) pass(run_id, step_id, fingerprint, project);
  };

  it("creates, reads, lists and deletes runs", () => {
    const run = createTaskRun(db, P, {
      run_id: "r1",
      task_id: T,
      code_fingerprint: "fp1",
      head_sha: "abc",
      steps: STEPS,
    });
    expect(run).toMatchObject({
      run_id: "r1",
      task_id: T,
      code_fingerprint: "fp1",
      head_sha: "abc",
    });
    expect(run.steps).toMatchObject([
      { ...LINT, task_id: T, position: 0, origin: "default", status: "PENDING", exit_code: null },
      { ...TEST, position: 1, origin: "agent", check_spec: null, status: "PENDING" },
    ]);
    create("r2");
    expect(getTaskRun(db, P, "r1")).toEqual(run);
    expect(listTaskRuns(db, P, T).map((r) => r.run_id)).toEqual(["r2", "r1"]);
    expect(listTaskRuns(db, P, T, { limit: 1 }).map((r) => r.run_id)).toEqual(["r2"]);

    expect(deleteTaskRun(db, P, "r1")).toBe(true);
    expect(deleteTaskRun(db, P, "r1")).toBe(false);
    expect(getTaskRun(db, P, "r1")).toBeUndefined();
    expect(count(db, "task_run_steps")).toBe(2);
  });

  it("rejects unknown targets and leaves nothing behind when creation fails", () => {
    expect(() =>
      createTaskRun(db, P, { run_id: "x", task_id: randomUUID(), steps: STEPS }),
    ).toThrowError(expect.objectContaining({ code: "not_found" }));
    expect(() => create("x", "fp1", [LINT, LINT])).toThrow();
    expect(() => create("x", "fp1", [{ ...LINT, spec: undefined }])).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
    expect(count(db, "task_run_plans")).toBe(0);
    create("r1");
    for (const call of [
      () => pass("r1", "nope"),
      () => pass("nope", "lint"),
      () => resumeTaskRun(db, P, "nope", { code_fingerprint: "fp1", steps: STEPS }),
    ]) {
      expect(call).toThrowError(expect.objectContaining({ code: "not_found" }));
    }
    expect(getTaskRunTotals(db, P, "nope")).toBeUndefined();
  });

  it("enforces status and origin in the database", () => {
    create("r1");
    expect(() => db.exec("UPDATE task_run_steps SET status = 'DONE'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE task_run_steps SET origin = 'human'")).toThrow(/CHECK/);
  });

  it("works inside a caller transaction", () => {
    db.exec("BEGIN IMMEDIATE");
    create("r1");
    passAll("r1");
    db.exec("ROLLBACK");
    expect(count(db, "task_run_plans")).toBe(0);
  });

  it("matches only non-null, equal fingerprint and spec hash", () => {
    const step = { status: "PASS", code_fingerprint: "fp1", spec_hash: "h" } as const;
    const current = { code_fingerprint: "fp1", spec_hash: "h" };
    expect(isTaskRunStepReusable(step, current)).toBe(true);
    expect(isTaskRunStepReusable({ ...step, status: "SKIPPED" }, current)).toBe(true);
    expect(isTaskRunStepReusable({ ...step, status: "FAIL" }, current)).toBe(false);
    expect(isTaskRunStepReusable({ ...step, status: "PENDING" }, current)).toBe(false);
    for (const key of ["code_fingerprint", "spec_hash"] as const) {
      expect(isTaskRunStepReusable(step, { ...current, [key]: "other" })).toBe(false);
      expect(isTaskRunStepReusable(step, { ...current, [key]: null })).toBe(false);
      expect(isTaskRunStepReusable({ ...step, [key]: null }, current)).toBe(false);
      expect(isTaskRunStepReusable({ ...step, [key]: null }, { ...current, [key]: null })).toBe(
        false,
      );
    }
  });

  it("resumes after a failure, keeping reused evidence and clearing the failed result", () => {
    create("r1");
    pass("r1", "lint");
    recordTaskRunStep(db, P, "r1", "test", {
      status: "FAIL",
      code_fingerprint: "fp1",
      exit_code: 1,
      error_excerpt: "boom",
    });

    const first = resumeTaskRun(db, P, "r1", { code_fingerprint: "fp1", steps: STEPS });
    expect(first.reused).toMatchObject([
      { step_id: "lint", status: "SKIPPED", code_fingerprint: "fp1", log_path: "lint.log" },
    ]);
    expect(first.pending).toMatchObject([
      { step_id: "test", status: "PENDING", exit_code: null, error_excerpt: null },
    ]);
    // A second resume still reuses the carried PASS.
    const second = resumeTaskRun(db, P, "r1", { code_fingerprint: "fp1", steps: STEPS });
    expect(second.reused.map((s) => s.step_id)).toEqual(["lint"]);
  });

  it.each([
    ["different", "fp1", "fp2"],
    ["null current", "fp1", null],
    ["null stored", null, "fp1"],
    ["both null", null, null],
  ])("makes passed steps pending again on a %s fingerprint", (_name, stored, current) => {
    create("r1", stored);
    passAll("r1", stored);
    const res = resumeTaskRun(db, P, "r1", { code_fingerprint: current, steps: STEPS });
    expect(res.reused).toEqual([]);
    expect(res.pending.map((s) => s.step_id)).toEqual(["lint", "test"]);
    expect(res.run.code_fingerprint).toBe(current);
  });

  it("applies the current plan on resume: changed, added and removed steps", () => {
    create("r1");
    passAll("r1");
    const changed = { ...TEST, spec: { argv: ["pnpm", "test", "--all"] }, spec_hash: "h-new" };
    const added = { ...LINT, step_id: "build", spec_hash: "h-build" };
    const res = resumeTaskRun(db, P, "r1", {
      code_fingerprint: "fp1",
      steps: [added, LINT, changed],
    });
    expect(res.reused.map((s) => s.step_id)).toEqual(["lint"]);
    expect(res.pending).toMatchObject([
      { step_id: "build" },
      { step_id: "test", spec: changed.spec },
    ]);

    const fewer = resumeTaskRun(db, P, "r1", { code_fingerprint: "fp1", steps: [LINT] });
    expect(fewer.run.steps.map((s) => s.step_id)).toEqual(["lint"]);
  });

  it("lets a newer failure on the same code block an older pass", () => {
    const latest = (fp = "fp1") => findLatestPassingTaskRun(db, P, T, fp)?.run_id;
    const failure = (fp: string | null = "fp1") => listTaskRunFailures(db, P, T, fp).at(-1);
    const fail = (run: string, fp: string | null = "fp1", project = P) =>
      recordTaskRunStep(db, project, run, "lint", { status: "FAIL", code_fingerprint: fp });
    create("failed-before");
    fail("failed-before");
    create("ok");
    passAll("ok");
    create("aborted");
    pass("aborted", "lint");
    create("other-code", "fp2");
    fail("other-code", "fp2");
    create("changed-code"); // The code changed while the step ran.
    fail("changed-code", null);
    create("other-project", "fp1", STEPS, OTHER);
    fail("other-project", "fp1", OTHER);
    const otherTask = randomUUID();
    saveTask(db, P, task(otherTask));
    createTaskRun(db, P, {
      run_id: "other-task",
      task_id: otherTask,
      code_fingerprint: "fp1",
      steps: STEPS,
    });
    fail("other-task");
    expect(latest()).toBe("ok");
    expect(failure()).toMatchObject({ run_id: "failed-before", step_id: "lint" });
    expect(failure(null)).toBeUndefined();

    create("failed", "fp1", [LINT]); // Another plan counts too.
    fail("failed");
    // Order is the insertion order, not the clock.
    db.prepare("UPDATE task_run_plans SET created_at = '2000', updated_at = '2000'").run();
    expect(latest()).toBeUndefined();
    expect(failure()).toMatchObject({ run_id: "failed" });
    create("aborted-again");
    expect(latest()).toBeUndefined();
    create("ok-again");
    passAll("ok-again");
    expect(latest()).toBe("ok-again");
  });

  describe("failure history", () => {
    const latest = (fp = "fp1") => findLatestPassingTaskRun(db, P, T, fp)?.run_id;
    const failures = (fp = "fp1") =>
      listTaskRunFailures(db, P, T, fp).map(({ run_id, step_id }) => `${run_id}:${step_id}`);
    const fail = (run: string, step: string, fp: string | null = "fp1") =>
      recordTaskRunStep(db, P, run, step, {
        status: "FAIL",
        code_fingerprint: fp,
        error_excerpt: "private output",
      });
    const resume = (run: string, steps = STEPS, fp = "fp1") =>
      resumeTaskRun(db, P, run, { code_fingerprint: fp, steps });
    const events = () =>
      db.prepare("SELECT event, detail_json FROM task_events ORDER BY id").all() as {
        event: string;
        detail_json: string;
      }[];

    it("stores a failure without output, and nothing for runs that never fail", () => {
      create("ok");
      passAll("ok");
      expect(events()).toEqual([]);
      create("r1");
      fail("r1", "lint");
      expect(events().map(({ event, detail_json }) => [event, JSON.parse(detail_json)])).toEqual([
        [
          "run_step_failed",
          { run_id: "r1", step_id: "lint", code_fingerprint: "fp1", spec_hash: "h-lint" },
        ],
      ]);
      // A failed write leaves neither the result nor the event.
      expect(() => fail("r1", "nope")).toThrow();
      expect(events()).toHaveLength(1);
    });

    it("stores the result and its event together", () => {
      create("r1");
      db.exec(`CREATE TRIGGER no_events BEFORE INSERT ON task_events
        BEGIN SELECT RAISE(ABORT, 'no'); END`);
      expect(() => fail("r1", "lint")).toThrow("no");
      expect(getTaskRun(db, P, "r1")?.steps[0]?.status).toBe("PENDING");
    });

    it("keeps blocking through resumes until the failed step passes in a complete run", () => {
      create("old");
      passAll("old");
      create("r1");
      pass("r1", "lint");
      fail("r1", "test");
      expect(latest()).toBeUndefined();
      resume("r1"); // Clears the FAIL row, then aborts.
      expect(getTaskRun(db, P, "r1")?.steps[1]?.status).toBe("PENDING");
      expect(latest()).toBeUndefined();
      pass("r1", "test");
      expect(latest()).toBe("r1");
      expect(failures()).toEqual(["r1:test"]);

      fail("r1", "test"); // Fails once more after it had recovered.
      expect(latest()).toBeUndefined();
      create("r2");
      passAll("r2");
      expect(latest()).toBe("r2");
      expect(failures()).toEqual(["r1:test", "r1:test"]);
    });

    it("accepts a resume that drops the failed step, but only once it is complete", () => {
      create("r1");
      pass("r1", "lint");
      fail("r1", "test");
      resume("r1", [LINT]); // Complete at once: lint is reused.
      expect(latest()).toBe("r1");
      expect(failures()).toEqual(["r1:test"]);
    });

    it("considers every failed step, not only the latest", () => {
      create("r1");
      fail("r1", "test");
      create("r2");
      fail("r2", "lint");
      create("r3", "fp1", [LINT]);
      pass("r3", "lint");
      expect(latest()).toBe("r3"); // Its plan has no test step.
      create("r4");
      pass("r4", "lint");
      expect(latest()).toBe("r3");
      fail("r4", "lint");
      expect(latest()).toBeUndefined();
      expect(failures()).toEqual(["r1:test", "r2:lint", "r4:lint"]);
    });

    it("does not let a pass from before a parallel failure clear it", () => {
      create("a");
      create("b");
      pass("b", "lint");
      fail("a", "lint"); // Run a is still active and fails after b passed the same step.
      pass("b", "test");
      expect(getTaskRun(db, P, "b")?.steps.map((s) => s.status)).toEqual(["PASS", "PASS"]);
      expect(latest()).toBeUndefined();
      const { pending, reused } = resume("b"); // Not a dead end: lint runs again.
      expect([pending, reused].map((list) => list.map((s) => s.step_id))).toEqual([
        ["lint"],
        ["test"],
      ]);
      expect(latest()).toBeUndefined();
      pass("b", "lint");
      expect(latest()).toBe("b");
    });

    it("ignores other code and null fingerprints, and counts the same code again", () => {
      create("ok");
      passAll("ok");
      create("other", "fp2");
      fail("other", "lint", "fp2");
      create("changing");
      fail("changing", "lint", null);
      expect(latest()).toBe("ok");
      expect(failures()).toEqual([]);
      expect(failures("fp2")).toEqual(["other:lint"]);
      expect(listTaskRunFailures(db, OTHER, T, "fp2")).toEqual([]);
    });

    it("keeps failures of deleted runs and copes with unexpected rows", () => {
      create("r1");
      fail("r1", "lint");
      deleteTaskRun(db, P, "r1");
      create("legacy"); // A FAIL row without an event, as stored before events existed.
      db.prepare("UPDATE task_run_steps SET status = 'FAIL', code_fingerprint = 'fp1'").run();
      db.prepare("UPDATE task_events SET detail_json = detail_json || ' '").run();
      db.prepare(
        `INSERT INTO task_events (project_id, task_id, event, actor, detail_json, created_at)
         VALUES (?, ?, 'run_step_failed', 'x', '{broken', ''), (?, ?, 'run_step_failed', 'x', NULL, '')`,
      ).run(P, T, P, T);
      expect(latest()).toBeUndefined();
      expect(failures()).toEqual(["r1:lint"]);
      create("ok");
      passAll("ok");
      expect(latest()).toBe("ok");
    });
  });

  it("finds the latest fully passing run for a fingerprint", () => {
    const latest = (fp: string | null) => findLatestPassingTaskRun(db, P, T, fp)?.run_id;
    create("empty", "fp1", []);
    create("pending");
    pass("pending", "lint");
    create("failed");
    pass("failed", "lint");
    recordTaskRunStep(db, P, "failed", "test", { status: "FAIL", code_fingerprint: "fp1" });
    create("mixed");
    pass("mixed", "lint");
    pass("mixed", "test", "fp2");
    create("null-step");
    pass("null-step", "lint");
    pass("null-step", "test", null);
    create("null-run", null);
    passAll("null-run", null);
    expect(latest("fp1")).toBeUndefined();
    expect(latest(null)).toBeUndefined();

    create("ok1");
    passAll("ok1");
    create("ok2");
    passAll("ok2");
    create("newer", "fp2");
    passAll("newer", "fp2");
    expect(latest("fp1")).toBe("ok2");
    expect(latest("fp2")).toBe("newer");
    expect(latest("fp3")).toBeUndefined();

    // Reused steps satisfy the run once the remaining ones pass.
    resumeTaskRun(db, P, "pending", { code_fingerprint: "fp1", steps: STEPS });
    deleteTaskRun(db, P, "ok1");
    deleteTaskRun(db, P, "ok2");
    expect(latest("fp1")).toBeUndefined();
    pass("pending", "test");
    expect(latest("fp1")).toBe("pending");
  });

  it("reports totals for executed steps only", () => {
    create("r1");
    pass("r1", "lint");
    expect(getTaskRunTotals(db, P, "r1")).toMatchObject({ executed: 1, pending: 1, skipped: 0 });
    resumeTaskRun(db, P, "r1", { code_fingerprint: "fp1", steps: STEPS });
    recordTaskRunStep(db, P, "r1", "test", {
      status: "FAIL",
      code_fingerprint: "fp1",
      duration_ms: 7,
      raw_output_bytes: 300,
      returned_bytes: 20,
    });
    expect(getTaskRunTotals(db, P, "r1")).toEqual({
      steps: 2,
      executed: 1,
      passed: 0,
      failed: 1,
      skipped: 1,
      pending: 0,
      duration_ms: 7,
      raw_output_bytes: 300,
      returned_bytes: 20,
    });
  });

  it("isolates projects that share task and run ids", () => {
    create("r1");
    create("r1", "fp1", STEPS, OTHER);
    passAll("r1", "fp1", OTHER);
    expect(getTaskRun(db, P, "r1")?.steps.map((s) => s.status)).toEqual(["PENDING", "PENDING"]);
    expect(findLatestPassingTaskRun(db, P, T, "fp1")).toBeUndefined();
    expect(findLatestPassingTaskRun(db, OTHER, T, "fp1")?.run_id).toBe("r1");
    expect(getTaskRunTotals(db, P, "r1")?.executed).toBe(0);
    resumeTaskRun(db, P, "r1", { code_fingerprint: "fp2", steps: [LINT] });
    deleteTaskRun(db, P, "r1");
    expect(listTaskRuns(db, P, T)).toEqual([]);
    expect(getTaskRun(db, OTHER, "r1")?.steps.map((s) => s.status)).toEqual(["PASS", "PASS"]);
  });
});

describe("task run history and LocalStore saves", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-task-run-"));
  });
  afterEach(() => rmTemp(dir));

  it("survives normal saves and is removed with the task", async () => {
    const store = new LocalStore(join(dir, "state.sqlite"));
    await store.transaction(P, "catenext", (project, dirty) => {
      project.epics.push({ id: epicId, title: "E", description: null });
      project.tasks.push(task());
      dirty();
    });
    await store.writeRaw((db) => createTaskRun(db, P, { run_id: "r1", task_id: T, steps: STEPS }));
    const runs = () => store.query((db) => listTaskRuns(db, P, T).length);

    await store.taskTransaction(P, "catenext", T, (t, dirty) => {
      t.title = "Renamed";
      dirty();
    });
    expect(await runs()).toBe(1);
    await store.transaction(P, "catenext", (project, dirty) => {
      for (const t of project.tasks) t.title = "Renamed again";
      dirty();
    });
    expect(await runs()).toBe(1);

    await store.transaction(P, "catenext", (project, dirty) => {
      project.tasks = [];
      dirty();
    });
    await store.query((db) => {
      expect(count(db, "task_run_plans")).toBe(0);
      expect(count(db, "task_run_steps")).toBe(0);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    });
  });
});
