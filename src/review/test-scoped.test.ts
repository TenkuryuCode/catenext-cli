import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { taskDone, taskReviewTestScoped } from "../cli/handlers/fallback-index.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  defaultTestScopedRunner,
  formatTestScopedCard,
  parseTestCounts,
  resolveTestScopedArgv,
  runTestScoped,
  scopeArgv,
  scopedTestFiles,
  type TestScopedRunner,
} from "./test-scoped.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function initSampleGitRepo() {
  const root = await mkdtemp(join(tmpdir(), "catenext-test-scoped-unit-"));
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  await mkdir(join(root, "src/__tests__"), { recursive: true });
  await writeFile(
    join(root, "src/math.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
  );
  await writeFile(
    join(root, "src/math.test.ts"),
    'import { add } from "./math.js";\nconsole.log(add(1, 2));\n',
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "initial commit");
  return root;
}

describe("test-scoped unit tests", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    await Promise.all(tempDirs.splice(0).map((dir) => rmTemp(dir)));
  });

  it("parses test counts across vitest, jest, pytest, mocha, and go test outputs", () => {
    expect(parseTestCounts("\u001b[32mTests  42 passed (42)\u001b[0m")).toEqual({
      passed: 42,
      failed: 0,
      skipped: 0,
    });
    expect(parseTestCounts("Tests  1 failed | 3 passed (4)")).toEqual({
      passed: 3,
      failed: 1,
      skipped: 0,
    });
    expect(parseTestCounts("Tests: 1 failed, 2 skipped, 3 passed, 6 total")).toEqual({
      passed: 3,
      failed: 1,
      skipped: 2,
    });
    expect(parseTestCounts("=== 17 passed, 1 skipped in 0.42s ===")).toEqual({
      passed: 17,
      failed: 0,
      skipped: 1,
    });
    expect(parseTestCounts("  8 passing (12ms)\n  2 failing")).toEqual({
      passed: 8,
      failed: 2,
      skipped: 0,
    });
    expect(parseTestCounts("ok  example.com/pkg/a 0.01s\nFAIL example.com/pkg/b 0.02s")).toEqual({
      passed: 1,
      failed: 1,
      skipped: 0,
    });
    expect(parseTestCounts("random log without summary")).toBeNull();
  });

  it("resolves scoped test files from modified source and test files present at SHA", () => {
    const tree = new Set([
      "src/a.ts",
      "src/a.test.ts",
      "src/b.ts",
      "src/b.spec.ts",
      "src/c.ts",
      "src/__tests__/c.test.ts",
      "src/deleted.test.ts",
      "py/worker.py",
      "py/test_worker.py",
    ]);
    tree.delete("src/deleted.test.ts");

    expect(
      scopedTestFiles(
        ["src/a.ts", "src/b.ts", "src/c.ts", "src/deleted.test.ts", "py/worker.py"],
        tree,
      ),
    ).toEqual(["py/test_worker.py", "src/__tests__/c.test.ts", "src/a.test.ts", "src/b.spec.ts"]);
  });

  it("resolves command precedence and adjusts argv for clean worktree (--changed & file runners)", () => {
    const cfg = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: "11111111-2222-4333-8444-555555555555",
      repo_name: "be",
      verify: { task: ["pnpm", "exec", "vitest", "run"] },
      project_context: {
        schema_version: 1,
        confirmed: true,
        work_style: "balanced",
        platforms: ["claude-code"],
        persona_seed: "minimal",
        stack: ["typescript"],
        commands: {
          test: ["pnpm", "test"],
          test_scoped: ["pnpm", "exec", "vitest", "run", "--changed"],
        },
        folder_map: [],
        conventions: { commit: "conventional" },
        docs_index: [],
        detected_at: "2026-01-01T00:00:00.000Z",
        fingerprint: "0".repeat(64),
      },
    });

    expect(resolveTestScopedArgv(cfg, ["npx", "vitest", "run"])).toEqual(["npx", "vitest", "run"]);
    expect(resolveTestScopedArgv(cfg)).toEqual(["pnpm", "exec", "vitest", "run", "--changed"]);
    expect(
      resolveTestScopedArgv({
        verify: { task: ["pnpm", "exec", "vitest", "run"], max_workers: 1 },
      }),
    ).toEqual(["pnpm", "exec", "vitest", "run"]);
    expect(resolveTestScopedArgv({})).toBeNull();

    const mergeBase = "1".repeat(40);
    expect(
      scopeArgv(["pnpm", "exec", "vitest", "run", "--changed"], ["src/a.test.ts"], mergeBase),
    ).toEqual(["pnpm", "exec", "vitest", "run", "--changed", mergeBase]);
    expect(scopeArgv(["node_modules/.bin/vitest", "run"], ["src/a.test.ts"], mergeBase)).toEqual([
      "node_modules/.bin/vitest",
      "run",
      "src/a.test.ts",
    ]);
    expect(scopeArgv(["pnpm", "test"], ["src/a.test.ts"], mergeBase)).toEqual(["pnpm", "test"]);
  });

  it("runs test_scoped on exact handoff SHA in a clean detached worktree and cleans up", async () => {
    const root = await initSampleGitRepo();
    tempDirs.push(root);

    git(root, "checkout", "-b", "feat/calc");
    await writeFile(
      join(root, "src/math.ts"),
      "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n",
    );
    await writeFile(join(root, "src/extra.ts"), "export const extra = true;\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "feat calc");
    const handoffSha = git(root, "rev-parse", "HEAD");

    // Leave dirty/newer commit on branch & main to prove detached clean worktree runs on handoffSha.
    git(root, "checkout", "main");
    await writeFile(join(root, "dirty.txt"), "uncommitted local work\n");

    let observedCwd = "";
    let observedHead = "";
    let observedDirty = "";
    let observedEnv: NodeJS.ProcessEnv = {};
    const runner: TestScopedRunner = async (argv, cwd, env) => {
      observedCwd = cwd;
      observedHead = git(cwd, "rev-parse", "HEAD");
      observedDirty = git(cwd, "status", "--porcelain");
      observedEnv = env;
      expect(argv).toEqual(["pnpm", "exec", "vitest", "run", "src/math.test.ts"]);
      return { exitCode: 0, output: "Tests  5 passed (5)\n", timedOut: false };
    };

    const result = await runTestScoped({
      repoRoot: root,
      sha: handoffSha,
      baseBranch: "main",
      argv: ["pnpm", "exec", "vitest", "run"],
      handoffFiles: ["src/math.ts", "src/extra.ts"],
      scopeFiles: ["src/math.ts", "src/math.test.ts"],
      setup: false,
      runner,
    });

    expect(observedHead).toBe(handoffSha);
    expect(observedDirty).toBe("");
    expect(existsSync(observedCwd)).toBe(false);
    expect(Object.keys(observedEnv).some((k) => k.startsWith("GIT_"))).toBe(false);
    expect(result.sha).toBe(handoffSha);
    expect(result.diff.total_files).toBe(2);
    expect(result.diff.scope_drift?.drift_detected).toBe(true);
    expect(result.test).toMatchObject({
      ok: true,
      exit_code: 0,
      counts: { passed: 5, failed: 0, skipped: 0 },
      scoped_files: ["src/math.test.ts"],
    });

    const card = formatTestScopedCard(
      {
        task_id: "11111111-2222-4333-8444-555555555555",
        title: "Add sub helper",
        status: "NEEDS_REVIEW",
        branch: "feat/calc",
        snapshot: "a".repeat(64),
        verification_command: "pnpm test: 5 passed, 0 failed",
      },
      result,
    );
    const text = card.join("\n");
    expect(text).toContain("APPROVAL NEEDED");
    expect(text).toContain(`SHA:        ${handoffSha}`);
    expect(text).toContain("Diff:       2 file (+2/-0) · scope_drift=yes");
    expect(text).toContain("src/extra.ts +1/-0 (di luar scope)");
    expect(text).toContain("Verify worker: pnpm test: 5 passed, 0 failed");
    expect(text).toContain("test_scoped: OK · lulus: 5 passed, 0 failed, 0 skipped");
    expect(text).toContain(`approval_snapshot: ${"a".repeat(64)}`);
    expect(text).toContain("1) approve / 2) revise / 3) next");
  });

  it("includes scrubbed output_tail in approval card when test_scoped fails", async () => {
    const root = await initSampleGitRepo();
    tempDirs.push(root);
    const headSha = git(root, "rev-parse", "HEAD");
    const secret = `ghp_${"z".repeat(28)}`;

    const result = await runTestScoped({
      repoRoot: root,
      sha: headSha,
      baseBranch: "main",
      argv: ["pnpm", "test"],
      setup: false,
      runner: async () => ({
        exitCode: 1,
        output: `FAIL src/math.test.ts secret=${secret}\nTests  1 failed | 2 passed (3)\n`,
        timedOut: false,
      }),
    });

    expect(result.test.ok).toBe(false);
    expect(result.test.counts).toEqual({ passed: 2, failed: 1, skipped: 0 });
    const text = formatTestScopedCard(
      {
        task_id: "11111111-2222-4333-8444-555555555555",
        title: "Failing test",
        status: "NEEDS_REVIEW",
      },
      result,
    ).join("\n");
    expect(text).toContain("test_scoped: GAGAL · gagal (exit 1): 2 passed, 1 failed, 0 skipped");
    expect(text).not.toContain(secret);
    expect(text).toContain("[REDACTED:");
  });

  it("rejects empty/unverified handoff in complete_handoff & taskDone, and runs reviewTestScoped end-to-end", async () => {
    const root = await initSampleGitRepo();
    tempDirs.push(root);

    git(root, "checkout", "-b", "feat/handoff");
    await writeFile(
      join(root, "src/math.ts"),
      "export const add = (a: number, b: number) => a + b + 0;\n",
    );
    git(root, "add", ".");
    git(root, "commit", "-m", "feat handoff");
    const handoffSha = git(root, "rev-parse", "HEAD");

    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: "11111111-2222-4333-8444-555555555555",
      repo_name: "be",
      verify: { task: ["pnpm", "exec", "vitest", "run"] },
    });
    const service = new LocalService(root, config);
    const { epic } = await service.callTool("create_epic", { title: "Verify Gate" });
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        {
          ref: "t1",
          title: "Math change",
          prompt_instruction: "Update math",
          scope_files: ["src/math.ts", "src/math.test.ts"],
        },
      ],
    });
    const taskId = created[0]?.task_id;
    if (!taskId) throw new Error("Missing taskId");
    await service.callTool("manage_task", { action: "approve_plan", task_id: taskId });
    const claim = await service.callTool("claim_task", { task_id: taskId });

    // 1. complete_handoff rejects null/empty/command-only verification_command
    for (const badVerify of [null, "", "pnpm test"]) {
      await expect(
        service.callTool("complete_handoff", {
          task_id: taskId,
          lease_id: claim.lease_id,
          handoff_summary: {
            files_modified: ["src/math.ts"],
            key_decisions: ["Keep add pure"],
            verification_command: badVerify,
            notes_for_next_agent: "Done",
            git_branch: "feat/handoff",
            last_commit_hash: handoffSha,
          },
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }

    // 2. CLI taskDone also rejects missing or command-only --verify
    await expect(
      taskDone(service, taskId, {
        notes: "Done",
        decision: [],
        file: [],
        lease: claim.lease_id,
        cwd: root,
      }),
    ).rejects.toThrow(/--verify \/ verification_command wajib/);

    await expect(
      taskDone(service, taskId, {
        notes: "Done",
        decision: [],
        file: [],
        verify: "pnpm test",
        lease: claim.lease_id,
        cwd: root,
      }),
    ).rejects.toThrow(/ringkasan hasil test nyata/);

    // 3. Valid handoff succeeds
    await service.callTool("complete_handoff", {
      task_id: taskId,
      lease_id: claim.lease_id,
      handoff_summary: {
        files_modified: ["src/math.ts"],
        key_decisions: ["Keep add pure"],
        verification_command: "pnpm exec vitest run src/math.test.ts: 2 passed, 0 failed",
        notes_for_next_agent: "Ready",
        git_branch: "feat/handoff",
        last_commit_hash: handoffSha,
      },
    });

    // 4. LocalService.reviewTestScoped executes in clean detached worktree and returns APPROVAL NEEDED card
    const report = await service.reviewTestScoped(taskId, {
      setup: false,
      runner: async (argv, cwd) => {
        expect(git(cwd, "rev-parse", "HEAD")).toBe(handoffSha);
        expect(argv).toEqual(["pnpm", "exec", "vitest", "run", "src/math.test.ts"]);
        return { exitCode: 0, output: "Tests  2 passed (2)\n", timedOut: false };
      },
    });
    expect(report.card).toMatchObject({
      task_id: taskId,
      status: "NEEDS_REVIEW",
      branch: "feat/handoff",
      snapshot: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(report.result.sha).toBe(handoffSha);
    expect(report.result.diff.total_files).toBe(1);
    expect(report.result.test.ok).toBe(true);
    expect(report.approval_card.join("\n")).toContain(`SHA:        ${handoffSha}`);
    expect(report.approval_card.join("\n")).toContain("test_scoped: OK");

    // 5. CLI handler taskReviewTestScoped runs and prints card (with node runner via --cmd)
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    await taskReviewTestScoped(service, taskId, {
      setup: false,
      cmd: [process.execPath, "-e", "console.log('Tests  1 passed (1)')"],
    });
    const cliCard = logs.join("\n");
    expect(cliCard).toContain("APPROVAL NEEDED");
    expect(cliCard).toContain(`SHA:        ${handoffSha}`);
    expect(cliCard).toContain("Diff:       1 file");
    expect(cliCard).toContain("test_scoped: OK · lulus: 1 passed, 0 failed, 0 skipped");
    expect(process.exitCode).toBeUndefined();

    // 6. CLI handler sets exitCode = 1 when test fails
    logs.length = 0;
    await taskReviewTestScoped(service, taskId, {
      setup: false,
      cmd: [
        process.execPath,
        "-e",
        "console.log('Tests  1 failed | 0 passed (1)'); process.exit(1)",
      ],
      json: true,
    });
    expect(process.exitCode).toBe(1);
    const parsedJson = JSON.parse(logs[0] ?? "{}") as { result: { test: { ok: boolean } } };
    expect(parsedJson.result.test.ok).toBe(false);

    // 7. Rejects stale --sha and checkout-local binary paths
    await expect(
      service.reviewTestScoped(taskId, {
        sha: "0".repeat(40),
        setup: false,
      }),
    ).rejects.toMatchObject({ code: "stale_commit" });

    await expect(
      runTestScoped({
        repoRoot: root,
        sha: handoffSha,
        baseBranch: "main",
        argv: ["./evil-local-bin"],
        setup: false,
      }),
    ).rejects.toThrow();

    expect(() => defaultTestScopedRunner([join(root, "evil-bin")], root, {}, 1000)).toThrow(
      /dalam checkout/,
    );
  });
});
