import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { LocalService } from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const path of tempDirs.splice(0)) {
    await rmTemp(path);
  }
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-claim-wt-")));
  tempDirs.push(dir);
  const root = join(dir, "primary");
  await mkdir(root);
  git(root, "init", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".catenext/\n");
  git(root, "add", ".gitignore");
  git(
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "fixture",
  );
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    repo_name: "fixture",
    layout: "polyrepo",
  });
  await mkdir(join(root, ".catenext"));
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  const { epic } = await service.callTool("create_epic", { title: "Parallel" });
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
  return { dir, root, service, newTask };
}

it("creates managed worktrees for concurrent claims and returns their paths", async () => {
  const { dir, service, newTask } = await fixture();
  const [a, b] = [await newTask("a"), await newTask("b")];
  const claim = (taskId: string, name: string) =>
    service.callTool("claim_task", {
      task_id: taskId,
      create_worktree: true,
      worktree: {
        session_id: randomUUID(),
        branch: `feat/${name}`,
        worktree_path: join(dir, name),
      },
    });
  const [ra, rb] = await Promise.all([claim(a, "a"), claim(b, "b")]);
  expect(ra.worktree).toMatchObject({ path: join(dir, "a"), branch: "feat/a", created: true });
  expect(rb.worktree).toMatchObject({ path: join(dir, "b"), branch: "feat/b", created: true });
  expect(existsSync(join(dir, "a", ".git"))).toBe(true);
  expect(existsSync(join(dir, "b", ".git"))).toBe(true);
  expect(git(join(dir, "a"), "branch", "--show-current").trim()).toBe("feat/a");
  expect(git(join(dir, "b"), "branch", "--show-current").trim()).toBe("feat/b");
});

it("defaults branch checkout path when worktree_path is omitted and attaches existing checkouts", async () => {
  const { dir, root, service, newTask } = await fixture();
  const id = await newTask("default-path");
  const res = await service.callTool("claim_task", {
    task_id: id,
    create_worktree: true,
    worktree: { session_id: randomUUID(), branch: "feat/default-path" },
  });
  expect(res.worktree?.created).toBe(true);
  expect(res.worktree?.path).toBe(join(dir, `primary-catenext-${id}`));
  expect(root).not.toBe(res.worktree?.path);

  const second = await newTask("attach");
  const existing = join(dir, "attached");
  git(root, "worktree", "add", "-b", "feat/attach", existing, "main");
  const attached = await service.callTool("claim_task", {
    task_id: second,
    worktree: { session_id: randomUUID(), branch: "feat/attach", worktree_path: existing },
  });
  expect(attached.worktree).toMatchObject({ path: existing, created: false });
});

it("keeps the single non-worktree lease exclusive", async () => {
  const { dir, service, newTask } = await fixture();
  const [a, b, c] = [await newTask("a"), await newTask("b"), await newTask("c")];
  await service.callTool("claim_task", { task_id: a });
  await expect(
    service.callTool("claim_task", {
      task_id: b,
      create_worktree: true,
      worktree: { session_id: randomUUID(), branch: "feat/b", worktree_path: join(dir, "b") },
    }),
  ).resolves.toMatchObject({ task: { id: b, status: "IN_PROGRESS" } });
  await expect(service.callTool("claim_task", { task_id: c })).rejects.toMatchObject({
    code: "repo_busy",
  });
});

it("rejects a worktree claim whose branch already exists without moving it", async () => {
  const { dir, root, service, newTask } = await fixture();
  const id = await newTask("dup");
  git(root, "branch", "feat/dup");
  await expect(
    service.callTool("claim_task", {
      task_id: id,
      create_worktree: true,
      worktree: { session_id: randomUUID(), branch: "feat/dup", worktree_path: join(dir, "dup") },
    }),
  ).rejects.toMatchObject({ code: "worktree_create_failed" });
});
