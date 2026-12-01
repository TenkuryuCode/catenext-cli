import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { LocalStore } from "../db/store.js";
import { createWorktreeTestHarness, git } from "../worktrees/test-helpers.js";
import { LocalService } from "./index.js";
import { handoff, plan } from "./test-helpers.js";

const h = createWorktreeTestHarness();
beforeAll(() => h.setupAll());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

async function fixture() {
  const { root } = await h.initGitRepo();
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    repo_name: "test",
    isolation: { mode: "epic" },
  });
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  const { epic } = await service.callTool("create_epic", { title: "Epic approval" });
  const {
    created: [task],
  } = await service.callTool("create_tasks", { epic_id: epic.id, tasks: [plan("review")] });
  if (!task) throw new Error("Missing task");
  const id = task.task_id;
  await service.callTool("manage_task", { task_id: id, action: "approve_plan" });
  const res = await service.callTool("claim_task", { task_id: id });
  if (!res.worktree?.integration_branch) throw new Error("Missing epic worktree");
  const { path, branch, integration_branch: integration } = res.worktree;
  const i0 = git(root, "rev-parse", integration);
  await writeFile(join(path, "shared.ts"), "from task\n");
  git(path, "add", "shared.ts");
  git(
    path,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "task work",
  );
  const sha = git(path, "rev-parse", "HEAD");
  await service.callTool("complete_handoff", {
    task_id: id,
    lease_id: res.lease_id,
    handoff_summary: handoff({ git_branch: branch, last_commit_hash: sha }),
  });
  const store = new LocalStore(service.stateFile);
  const state = () =>
    store.read(config.project_id, (project) => project.tasks.find((t) => t.id === id));
  const { snapshot } = await service.approvalPreview(id, "approve");
  const approve = () =>
    service.callTool(
      "manage_task",
      { task_id: id, action: "approve" },
      { approvalSnapshot: snapshot },
    );
  return { root, id, service, config, store, state, approve, path, branch, integration, i0, sha };
}

it("rejects a changed task tip or interrupted guard without advancing approval", async () => {
  const { root, path, branch, integration, i0, sha, state, approve } = await fixture();
  git(root, "worktree", "lock", "--reason", "interrupted handoff", path);
  await expect(approve()).rejects.toMatchObject({ code: "epic_busy" });
  expect(git(root, "worktree", "list", "--porcelain")).toContain("locked interrupted handoff");
  git(root, "worktree", "unlock", path);
  git(root, "update-ref", `refs/heads/${branch}`, i0, sha);
  await expect(approve()).rejects.toMatchObject({ code: "invalid_input" });
  expect(git(root, "rev-parse", integration)).toBe(i0);
  expect((await state())?.status).toBe("NEEDS_REVIEW");
});

it("fails closed when integration moved outside approval, keeping checkout, handoff and state", async () => {
  const { root, path, integration, i0, state, approve, sha, service } = await fixture();
  await writeFile(join(root, "shared.ts"), "from integration\n");
  git(root, "add", "shared.ts");
  git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "integration work",
  );
  const before = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", `refs/heads/${integration}`, before, i0);
  // F3: tip is no longer the epic base (no approval yet), so merge-tree never runs.
  await expect(approve()).rejects.toMatchObject({
    code: "integration_moved",
    details: { expected: i0, actual: before },
  });
  expect(git(root, "rev-parse", integration)).toBe(before);
  expect((await service.callTool("session_brief", {})).hints?.join(" ")).toContain(
    "integration_moved",
  );
  expect(git(path, "rev-parse", "HEAD")).toBe(i0);
  expect(await state()).toMatchObject({
    status: "NEEDS_REVIEW",
    handoff: { last_commit_hash: sha },
  });
});

it("flags Git/DB drift after failed COMMIT and retries without a second merge", async () => {
  const { root, path, service, store, state, approve, integration, i0, sha } = await fixture();
  await store.writeRaw((db) =>
    db.exec(`
    CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE fixture_child (id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fixture_fail_commit AFTER INSERT ON task_events WHEN NEW.event = 'approve'
      BEGIN INSERT INTO fixture_child VALUES (42); END;
  `),
  );
  await expect(approve()).rejects.toThrow(/FOREIGN KEY constraint failed/);
  const integrated = git(root, "rev-parse", integration);
  expect(git(root, "rev-list", "--parents", "-n1", integration)).toBe(`${integrated} ${i0} ${sha}`);
  expect(git(path, "rev-parse", "HEAD")).toBe(i0);
  expect((await state())?.status).toBe("NEEDS_REVIEW");
  expect((await service.callTool("session_brief", {})).hints?.join(" ")).toContain(
    "integration_drift",
  );
  await store.writeRaw((db) => db.exec("DROP TRIGGER fixture_fail_commit"));
  await expect(approve()).resolves.toMatchObject({ status: "DONE" });
  expect(git(root, "rev-parse", integration)).toBe(integrated);
  expect((await state())?.integrated_commit).toEqual({ branch: integration, sha: integrated });
  expect((await service.callTool("session_brief", {})).hints?.join(" ") ?? "").not.toContain(
    "integration_drift",
  );
});

it("restores approval once integration is back at the expected SHA", async () => {
  const { root, integration, i0, approve } = await fixture();
  const foreign = git(root, "commit-tree", "-p", i0, "-m", "foreign", `${i0}^{tree}`);
  git(root, "update-ref", `refs/heads/${integration}`, foreign, i0);
  await expect(approve()).rejects.toMatchObject({ code: "integration_moved" });
  git(root, "update-ref", `refs/heads/${integration}`, i0, foreign);
  await expect(approve()).resolves.toMatchObject({ status: "DONE" });
});
