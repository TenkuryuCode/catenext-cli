import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TaskRunStep } from "../db/task-run-store.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  type AgentStepChanges,
  parseAgentStep,
  placeAgentSteps,
  removedStepsWarning,
  resolveAgentSteps,
} from "./agent-steps.js";

const SCOPED = ["pnpm", "exec", "vitest", "run"];

describe("agent steps", () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "catenext-agent-steps-")));
    root = join(base, "repo");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/a.ts"), "");
    writeFileSync(join(root, "src/a.test.ts"), "");
    writeFileSync(join(base, "out.test.ts"), "");
  });
  afterEach(() => rmTemp(base));

  const resolve = (
    changes: AgentStepChanges,
    commands: Record<string, string[]> = { test: ["pnpm", "test"], test_scoped: SCOPED },
    stored: TaskRunStep[] = [],
  ) => resolveAgentSteps(stored, changes, { root, commands, base: "abc123", taskId: "T" });
  const add = (step: object, commands?: Record<string, string[]>) =>
    resolve({ add: [parseAgentStep(JSON.stringify(step))] }, commands).steps[0];
  const scoped = (files?: string[]) => ({
    id: "s",
    kind: "command",
    command: "test_scoped",
    files,
  });

  it("takes the argv from the config only", () => {
    expect(add({ id: "t", kind: "command", command: "test" })).toMatchObject({
      argv: ["pnpm", "test"],
    });
    expect(add(scoped(["src/a.test.ts"]))).toMatchObject({ argv: [...SCOPED, "src/a.test.ts"] });
    expect(add({ id: "f", kind: "file_exists", path: "dist/later.js" })).toMatchObject({
      path: "dist/later.js",
    });
  });

  it("gives a bare --changed the base and refuses files the command would not use", () => {
    const changed = { test_scoped: [...SCOPED, "--changed"] };
    expect(add(scoped(), changed)).toMatchObject({ argv: [...SCOPED, "--changed", "abc123"] });
    for (const commands of [changed, { test_scoped: ["go", "test", "./..."] }]) {
      expect(() => add(scoped(["src/a.test.ts"]), commands)).toThrow("takes no files");
    }
  });

  it.each([
    ["free argv", { argv: ["rm"] }],
    ["args", { args: ["--fix"] }],
    ["environment", { env: { A: "1" } }],
    ["timeout", { timeout_s: 1 }],
    ["cwd", { cwd: "src" }],
    ["origin", { origin: "default" }],
    ["shell string", { command: "test && rm x" }],
    ["command with flag", { command: "test --watch" }],
    ["argv as command", { command: ["node"] }],
    ["install", { command: "install" }],
    ["prototype key", { command: "constructor" }],
    ["kind", { kind: "git_scope" }],
    ["path on a command", { path: "src/a.ts" }],
    ["files on another command", { files: ["src/a.test.ts"] }],
    ["numeric id", { id: 1 }],
  ])("rejects: %s", (_name, patch) => {
    expect(() => add({ id: "x", kind: "command", command: "test", ...patch })).toThrow();
  });

  it.each(["test", "lint", "build", "verify", "verify-2", "git_scope", "../x", "A", "nul", ""])(
    "rejects the id %j",
    (id) => {
      expect(() => add({ id, kind: "file_exists", path: "src/a.ts" })).toThrow();
    },
  );

  it.each(["null", "[]", '"pnpm test"', "{", ""])("rejects the value %j", (raw) => {
    expect(() => parseAgentStep(raw)).toThrow("--add-step");
  });

  const BAD_PATHS = [
    "/etc/hosts.test.ts",
    "../out.test.ts",
    "src/../../out.test.ts",
    "./src/a.test.ts",
    "-c.test.ts",
    "--config=x.test.ts",
    "C:\\x.test.ts",
    "C:/x.test.ts",
    "src\\a.test.ts",
    "\\\\server\\share\\a.test.ts",
    "src/a\n.test.ts",
    "",
  ];
  it.each(BAD_PATHS)("rejects the path %j", (path) => {
    expect(() => add({ id: "f", kind: "file_exists", path })).toThrow();
    expect(() => add(scoped([path]))).toThrow();
  });

  it("rejects directory junctions that leave the project", () => {
    // A junction needs no privilege on Windows; elsewhere the type is ignored (a plain link).
    symlinkSync(base, join(root, "up"), "junction");
    symlinkSync(join(base, "missing"), join(root, "gone"), "junction");
    for (const path of ["up/out.test.ts", "up/new", "gone/a.test.ts"]) {
      expect(() => add({ id: "f", kind: "file_exists", path })).toThrow(/outside|broken/);
      expect(() => add(scoped([path]))).toThrow(/outside|broken/);
    }
  });

  // POSIX only: file symlinks need a privilege on Windows; the junction test covers directories.
  it.skipIf(process.platform === "win32")("rejects links that leave the project", () => {
    symlinkSync(join(base, "out.test.ts"), join(root, "src/link.test.ts"));
    symlinkSync(base, join(root, "up"));
    symlinkSync(join(base, "missing"), join(root, "src/broken.test.ts"));
    for (const path of ["src/link.test.ts", "up/out.test.ts", "up/new", "src/broken.test.ts"]) {
      expect(() => add({ id: "f", kind: "file_exists", path })).toThrow(/outside|broken/);
      expect(() => add(scoped([path]))).toThrow(/outside|broken/);
    }
  });

  it("accepts only existing test files for test_scoped", () => {
    expect(() => add(scoped(["src/a.ts"]))).toThrow("not a test file");
    expect(() => add(scoped(["src/b.test.ts"]))).toThrow("does not exist");
    expect(() => add(scoped([]))).toThrow();
    expect(() => add(scoped(), {})).toThrow('no command "test_scoped"');
  });

  it("refuses a definition that looks like a secret", () => {
    const path = `src/ghp_${"a1B2".repeat(9)}`;
    expect(() => add({ id: "f", kind: "file_exists", path })).toThrow("secret");
  });

  it("validates a stored step against the file system again", () => {
    const stored = [
      { step_id: "s", kind: "command", spec: { command: "test_scoped", files: ["src/a.test.ts"] } },
    ] as TaskRunStep[];
    expect(resolve({}, undefined, stored).steps).toHaveLength(1);
    rmSync(join(root, "src/a.test.ts"));
    expect(() => resolve({}, undefined, stored)).toThrow(/"s" is no longer valid.*--remove-step s/);
    expect(resolve({ remove: ["s"] }, undefined, stored).steps).toEqual([]);
  });

  describe("order", () => {
    const step = (step_id: string) => ({ step_id });
    const place = (agents: [string, string?][], added: string[] = []) =>
      placeAgentSteps(
        ["lint", "verify"].map(step),
        agents.map(([id, after]) => ({ after, step: step(id) })),
        new Set(added),
      ).map(({ step_id }) => step_id);

    it("keeps default steps in order and agent steps in insertion order", () => {
      expect(place([["a"], ["b", "lint"], ["c", "a"], ["d", "lint"], ["e"]])).toEqual([
        ...["lint", "b", "d", "verify", "a", "c", "e"],
      ]);
      expect(place([["a", "b"], ["b"]])).toEqual(["lint", "verify", "b", "a"]);
    });

    it("moves a kept step behind the defaults when its default step is absent", () => {
      expect(place([["a"], ["b", "test"]])).toEqual(["lint", "verify", "b", "a"]);
      expect(() => place([["b", "test"]], ["b"])).toThrow("not in the plan");
      expect(() => place([["b", "gone"]])).toThrow("not in the plan");
    });

    it("rejects cycles", () => {
      expect(() => place([["a", "a"]])).toThrow("cycle");
      expect(() => place([["a", "b"], ["b", "c"], ["c", "a"], ["d"]])).toThrow("cycle");
    });
  });

  it("summarizes removed steps in a short line, failures first", () => {
    const gone = (step_id: string, status: string) => ({
      ...{ step_id, status, definition: { kind: "file_exists", spec: { path: "x" } } },
    });
    const text = (steps: ReturnType<typeof gone>[]) => removedStepsWarning(steps, [])[0]?.message;
    expect(text([])).toBeUndefined();
    expect(text([gone("a", "SKIPPED"), gone("b", "FAIL"), gone("b", "PASS")])).toBe(
      "Agent steps removed: b (FAIL), a (PASS)",
    );
    const many = Array.from({ length: 30 }, (_, i) => gone(`${i}`.padEnd(64, "x"), "PENDING"));
    expect(text(many)?.length).toBeLessThanOrEqual(105);
    const again = { id: "a", kind: "file_exists" as const, path: "x" };
    expect(removedStepsWarning([gone("a", "FAIL")], [again])).toEqual([]);
    expect(removedStepsWarning([gone("a", "FAIL")], [{ ...again, path: "y" }])).toHaveLength(1);
  });
});
