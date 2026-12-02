import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema, ClaimTaskOutput } from "@catenext/shared";
import { afterEach, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { checkClaimBase, checkEpicPreflight } from "./claim-base-check.js";
import { LocalService } from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const path of tempDirs.splice(0)) await rmTemp(path);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-claim-base-")));
  tempDirs.push(dir);
  const root = join(dir, "primary");
  await mkdir(root);
  git(root, "init", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".catenext/\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-m", "fixture");
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    repo_name: "fixture",
    layout: "polyrepo",
  });
  await mkdir(join(root, ".catenext"));
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  const { epic } = await service.callTool("create_epic", { title: "Base" });
  async function newTask(ref: string) {
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [{ ref, title: ref, prompt_instruction: "Synthetic task" }],
    });
    const id = created[0]?.task_id;
    if (!id) throw new Error("Missing fixture task");
    await service.callTool("manage_task", { task_id: id, action: "approve_plan" });
    return id;
  }
  function advanceMain(count: number) {
    for (let i = 0; i < count; i++) {
      git(root, "commit", "--allow-empty", "-m", `main ${i}`);
    }
  }
  function claim(taskId: string, path: string, branch: string) {
    return service.callTool("claim_task", {
      task_id: taskId,
      worktree: { session_id: randomUUID(), branch, worktree_path: path },
    });
  }
  return { dir, root, service, newTask, advanceMain, claim };
}

it("B1: base behind local default adds warning_details and a matching warnings entry", async () => {
  const { dir, root, newTask, advanceMain, claim } = await fixture();
  const path = join(dir, "wt");
  git(root, "worktree", "add", "-b", "feat/behind", path, "main");
  git(path, "commit", "--allow-empty", "-m", "own work");
  advanceMain(2);
  const res = await claim(await newTask("behind"), path, "feat/behind");
  expect(res.warning_details).toHaveLength(1);
  const detail = res.warning_details?.[0];
  expect(detail).toMatchObject({
    code: "worktree_base_behind_default",
    default_branch: "main",
    behind: 2,
    ahead: 1,
  });
  expect(detail?.merge_base).toBe(git(root, "rev-parse", "HEAD~2").trim());
  expect(detail?.default_commit).toBe(git(root, "rev-parse", "main").trim());
  expect(detail?.head).toBe(git(path, "rev-parse", "HEAD").trim());
  expect(res.warnings).toContain(detail?.message);
  expect(detail?.message.length).toBeLessThanOrEqual(240);
  expect(ClaimTaskOutput.safeParse(res).success).toBe(true);
});

it("B2: base equal to or ahead of default gives no warning", async () => {
  const { dir, root, newTask, claim } = await fixture();
  const path = join(dir, "wt");
  git(root, "worktree", "add", "-b", "feat/uptodate", path, "main");
  git(path, "commit", "--allow-empty", "-m", "own work");
  const res = await claim(await newTask("uptodate"), path, "feat/uptodate");
  expect(res.warning_details).toBeUndefined();
  expect(res.warnings).toEqual([]);
});

it("B3: git failure or timeout never yields a warning and the claim still succeeds", async () => {
  const { dir, root, newTask, advanceMain, claim } = await fixture();
  const path = join(dir, "wt");
  git(root, "worktree", "add", "-b", "feat/fail", path, "main");
  advanceMain(1);
  // Unit: runner failure and hanging runner (timeout) resolve to undefined.
  await expect(
    checkClaimBase(path, {
      runner: async () => {
        throw new Error("git exploded");
      },
    }),
  ).resolves.toBeUndefined();
  await expect(
    checkClaimBase(path, { runner: () => new Promise<string>(() => {}), timeoutMs: 20 }),
  ).resolves.toBeUndefined();
  // Unusable checkout path: claim itself is unaffected.
  const res = await claim(await newTask("fail"), join(dir, "does-not-exist"), "feat/fail");
  expect(res.task.status).toBe("IN_PROGRESS");
  expect(res.warning_details).toBeUndefined();
  expect(res.warnings).toEqual([]);
});

it("B4: claim without a worktree path runs no base check", async () => {
  const { root, advanceMain, newTask, service } = await fixture();
  advanceMain(1);
  const res = await service.callTool("claim_task", { task_id: await newTask("plain") });
  expect(res.worktree).toBeUndefined();
  expect(res.warning_details).toBeUndefined();
  expect(res.warnings).toEqual([]);
  expect(root).toBeTruthy();
});

it("B5: a remote-only default ref is skipped", async () => {
  const calls: string[][] = [];
  const runner = async (_cwd: string, args: string[]) => {
    calls.push(args);
    if (args[0] === "symbolic-ref") return "refs/remotes/origin/main\n";
    if (args[0] === "rev-parse" && args.at(-1) === "refs/remotes/origin/main^{commit}") {
      return `${"a".repeat(40)}\n`;
    }
    throw new Error("unknown ref");
  };
  await expect(checkClaimBase("/nowhere", { runner })).resolves.toBeUndefined();
  expect(calls.some((args) => args[0] === "rev-list")).toBe(false);
});

it("B6: output parses with and without warning_details (old clients)", async () => {
  const { dir, root, newTask, claim } = await fixture();
  const path = join(dir, "wt");
  git(root, "worktree", "add", "-b", "feat/schema", path, "main");
  const res = await claim(await newTask("schema"), path, "feat/schema");
  const { warning_details: _omit, ...legacy } = res;
  expect(ClaimTaskOutput.parse(legacy).warning_details).toBeUndefined();
  const detail = {
    code: "worktree_base_behind_default",
    message: "m",
    default_branch: "main",
    default_commit: "a".repeat(40),
    merge_base: "b".repeat(40),
    head: "c".repeat(40),
    behind: 1,
    ahead: 0,
  };
  expect(ClaimTaskOutput.parse({ ...legacy, warning_details: [detail] }).warning_details).toEqual([
    detail,
  ]);
  expect(
    ClaimTaskOutput.safeParse({ ...legacy, warning_details: Array(6).fill(detail) }).success,
  ).toBe(false);
});

it("B5: secret-looking branch name is redacted in message and default_branch", async () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const sha = "a".repeat(40);
  const runner = async (_cwd: string, args: string[]) => {
    if (args[0] === "symbolic-ref") return `refs/remotes/origin/${token}\n`;
    if (args[0] === "rev-list") return "2\t1\n";
    return `${sha}\n`;
  };
  const warning = await checkClaimBase("/x", { runner });
  expect(warning).toBeDefined();
  expect(warning?.message).not.toContain(token);
  expect(warning?.default_branch).not.toContain(token);
  expect(warning?.message).toContain("[REDACTED");
  expect(warning?.message.length).toBeLessThanOrEqual(240);
});

it("B7: checkEpicPreflight passes on clean epic state and catches all 5 traps with fixes", async () => {
  const { dir, root } = await fixture();
  const baseSha = git(root, "rev-parse", "main").trim();
  const integBranch = "catenext/epic-1/integration";
  const taskBranch = "catenext/epic-1/task-1";
  git(root, "branch", integBranch, baseSha);
  const wt = join(dir, "epic-wt");
  git(root, "worktree", "add", "-b", taskBranch, wt, integBranch);
  git(wt, "commit", "--allow-empty", "-m", "task commit");
  const headSha = git(wt, "rev-parse", "HEAD").trim();

  // Passing case: no issues.
  await expect(
    checkEpicPreflight({
      root,
      worktreePath: wt,
      baseBranch: "main",
      expectedBaseBranch: "main",
      taskBranch,
      handoffSha: headSha,
      integrationBranch: integBranch,
      expectedIntegrationSha: baseSha,
      taskStale: false,
    }),
  ).resolves.toEqual([]);

  // All 5 traps triggered:
  // 1) base_branch mismatch
  // 2) dependency_symlink (vendor symlink)
  // 3) handoff_head_mismatch (stale handoff SHA)
  // 4) manual_fast_forward (integration fast-forwarded to a foreign commit)
  // 5) stale_flag (taskStale + staleCliFlags)
  const extDeps = join(dir, "ext-vendor");
  await mkdir(extDeps);
  await symlink(extDeps, join(wt, "vendor"));
  const foreignFf = git(
    root,
    "commit-tree",
    "-p",
    baseSha,
    "-m",
    "manual-ff",
    `${baseSha}^{tree}`,
  ).trim();
  git(root, "update-ref", `refs/heads/${integBranch}`, foreignFf, baseSha);

  const issues = await checkEpicPreflight({
    root,
    worktreePath: wt,
    baseBranch: "develop",
    expectedBaseBranch: "main",
    taskBranch,
    handoffSha: baseSha,
    integrationBranch: integBranch,
    expectedIntegrationSha: baseSha,
    taskStale: true,
    taskId: "task-1",
    staleCliFlags: ["--create-worktree"],
  });

  expect(issues.map((i) => i.trap)).toEqual([
    "base_branch",
    "dependency_symlink",
    "handoff_head_mismatch",
    "manual_fast_forward",
    "stale_flag",
    "stale_flag",
  ]);
  for (const issue of issues) {
    expect(issue.message.length).toBeGreaterThan(10);
    expect(issue.fix.length).toBeGreaterThan(10);
  }
});
