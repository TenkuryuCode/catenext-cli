import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema, epicIntegrationBranch, epicTaskBranch } from "@catenext/shared";
import { afterEach, expect, it, vi } from "vitest";
import { LocalStore } from "../db/store.js";
import { saveRun } from "../epic-run/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { pruneWorktrees } from "../worktrees/lifecycle.js";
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

async function fixture(options: { epicMode?: boolean; cap?: number; setup?: string[] } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-claim-wt-")));
  tempDirs.push(dir);
  const root = join(dir, "primary");
  await mkdir(root);
  git(root, "init", "-b", "main");
  git(root, "config", "core.autocrlf", "false");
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
    layout: options.epicMode ? "monorepo" : "polyrepo",
    ...(options.epicMode ? { isolation: { mode: "epic", max_worktrees: options.cap ?? 2 } } : {}),
    ...(options.setup ? { setup: { install: [process.execPath, ...options.setup] } } : {}),
  });
  await mkdir(join(root, ".catenext"));
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  const { epic } = await service.callTool("create_epic", { title: "Parallel" });
  async function newTask(ref: string, epicId = epic.id, persona?: string) {
    const { created } = await service.callTool("create_tasks", {
      epic_id: epicId,
      tasks: [{ ref, title: ref, prompt_instruction: "Synthetic task", persona }],
    });
    const id = created[0]?.task_id;
    if (!id) throw new Error("Missing fixture task");
    await service.callTool("manage_task", { task_id: id, action: "approve_plan" });
    return id;
  }
  return { dir, root, service, newTask, epic, config };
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

function commit(cwd: string, message: string) {
  git(cwd, "add", "--all");
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
  );
  return git(cwd, "rev-parse", "HEAD").trim();
}

it("holds the epic checkout reservation during unlocked setup, enforces cap, and records the lease", async () => {
  const setup = `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    fs.writeFileSync('.catenext-start', cp.execFileSync('git', ['branch', '--show-current']));
    const check = setInterval(() => { if (fs.existsSync('.catenext-go')) clearInterval(check); }, 20);
    setTimeout(() => { if (!fs.existsSync('.catenext-go')) process.exit(1); }, ${slow(10_000)}).unref();
  `;
  const { dir, root, service, newTask, epic, config } = await fixture({
    epicMode: true,
    cap: 1,
    setup: ["-e", setup.replaceAll("\n", " ")],
  });
  await writeFile(join(root, ".gitignore"), ".catenext/\n.catenext-start\n.catenext-go\n");
  const base = commit(root, "ignore setup fixtures");
  const first = await newTask("first");
  const sibling = await newTask("sibling");
  const { epic: otherEpic } = await service.callTool("create_epic", { title: "Other" });
  const other = await newTask("other", otherEpic.id);
  const path = join(dir, `primary-catenext-epic-${epic.id}`);
  const branch = epicTaskBranch(epic.id, first);
  const inFlight = service.callTool("claim_task", { task_id: first });
  try {
    await vi.waitFor(
      async () =>
        expect((await readFile(join(path, ".catenext-start"), "utf8")).trim()).toBe(branch),
      { timeout: slow(5_000) },
    );
    await expect(service.callTool("claim_task", { task_id: sibling })).rejects.toMatchObject({
      code: "epic_busy",
    });
    await expect(service.callTool("claim_task", { task_id: other })).rejects.toMatchObject({
      code: "epic_worktree_limit",
    });
  } finally {
    if (existsSync(path)) await writeFile(join(path, ".catenext-go"), "go");
    await inFlight;
  }
  const result = await inFlight;
  expect(result.worktree).toMatchObject({
    path,
    branch,
    created: true,
    kind: "epic",
    epic_id: epic.id,
    integration_branch: epicIntegrationBranch(epic.id),
    setup: { ran: true },
  });
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(base);
  expect(git(root, "branch", "--show-current").trim()).toBe("main");
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
  const lease = await new LocalStore(service.stateFile).read(
    config.project_id,
    (project) => project.tasks.find((task) => task.id === first)?.lease,
  );
  expect(lease?.worktree).toMatchObject({
    kind: "epic",
    epic_id: epic.id,
    integration_branch: epicIntegrationBranch(epic.id),
    session: result.worktree?.session_id,
  });
  await expect(service.callTool("claim_task", { task_id: sibling })).rejects.toMatchObject({
    code: "epic_busy",
  });
});

it("fails closed on an expired epic lease even with task-mode override", async () => {
  const { root, service, newTask, epic, config } = await fixture({ epicMode: true });
  const first = await newTask("first");
  const sibling = await newTask("sibling");
  const result = await service.callTool("claim_task", { task_id: first });
  const store = new LocalStore(service.stateFile);
  await store.taskTransaction(config.project_id, config.repo_name, first, (task, dirty) => {
    if (!task.lease) throw new Error("Missing fixture lease");
    task.lease.expiresAt = "2000-01-01T00:00:00.000Z";
    dirty();
  });
  if (!result.worktree) throw new Error("Missing epic checkout");
  const { path, branch } = result.worktree;
  const head = git(path, "rev-parse", "HEAD");
  const setupWouldRun = new LocalService(root, {
    ...config,
    setup: { install: [process.execPath, "-e", "process.exit(37)"], timeout_s: 10 },
  });
  await expect(setupWouldRun.callTool("claim_task", { task_id: sibling })).rejects.toMatchObject({
    code: "epic_busy",
  });
  await expect(
    setupWouldRun.callTool("claim_task", { task_id: first, isolation: "task" }),
  ).rejects.toMatchObject({ code: "epic_busy" });
  expect(git(path, "branch", "--show-current").trim()).toBe(branch);
  expect(git(path, "rev-parse", "HEAD")).toBe(head);
  expect(git(root, "branch", "--list", epicTaskBranch(epic.id, sibling))).toBe("");
  expect(
    await store.read(
      config.project_id,
      (project) => project.tasks.find((task) => task.id === first)?.lease?.expiresAt,
    ),
  ).toBe("2000-01-01T00:00:00.000Z");
});

it("reuses detached checkout and starts at latest integration SHA, not detached HEAD", async () => {
  const { root, service, newTask, epic } = await fixture({ epicMode: true });
  const first = await newTask("first");
  const result = await service.callTool("claim_task", { task_id: first });
  if (!result.worktree) throw new Error("Missing epic checkout");
  const { path, integration_branch: integration } = result.worktree;
  await service.callTool("release_task", { task_id: first, lease_id: result.lease_id });
  const old = git(path, "rev-parse", "HEAD").trim();
  git(path, "switch", "--detach", old);
  await writeFile(join(root, "next.txt"), "new integration content\n");
  const latest = commit(root, "new integration content");
  git(root, "update-ref", `refs/heads/${integration}`, latest, old);
  const next = await newTask("next");
  const claimed = await service.callTool("claim_task", { task_id: next });
  expect(claimed.worktree).toMatchObject({
    path,
    branch: epicTaskBranch(epic.id, next),
    created: false,
  });
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(latest);
  expect((await readFile(join(path, "next.txt"), "utf8")).replaceAll("\r\n", "\n")).toBe(
    "new integration content\n",
  );
  expect(git(root, "branch", "--show-current").trim()).toBe("main");
});

it("does not claim if integration moves before lease commit", async () => {
  const { root, service, newTask, epic } = await fixture({ epicMode: true });
  const id = await newTask("drift");
  const original = git(root, "rev-parse", "HEAD").trim();
  await writeFile(join(root, "next.txt"), "next\n");
  const latest = commit(root, "advance");
  git(root, "reset", "-q", "--hard", original);
  await expect(
    service.callTool(
      "claim_task",
      {
        task_id: id,
        worktree: {
          session_id: randomUUID(),
          branch: epicTaskBranch(epic.id, id),
          base_branch: "main",
        },
      },
      {
        beforeClaim: async () => {
          git(root, "update-ref", `refs/heads/${epicIntegrationBranch(epic.id)}`, latest, original);
        },
      },
    ),
  ).rejects.toMatchObject({ code: "integration_moved" });
  expect(git(root, "rev-parse", `refs/heads/${epicTaskBranch(epic.id, id)}`).trim()).toBe(original);
  const board = await service.callTool("get_project_board", { task_id: id });
  expect(board.tasks[0]?.status).toBe("TODO");
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
});

it("rejects epic claims during an active run before touching Git", async () => {
  const { root, service, newTask, epic, config } = await fixture({ epicMode: true });
  const first = await newTask("first");
  const second = await newTask("second");
  const sha = git(root, "rev-parse", "HEAD").trim();
  await new LocalStore(service.stateFile).writeRaw((db) =>
    saveRun(db, config.project_id, {
      plan: {
        epic_id: epic.id,
        repo: config.repo_name,
        base: "main",
        base_sha: sha,
        check: "echo verify",
        tasks: [first, second].map((id, position) => ({
          id,
          position,
          title: "Fixture",
          instruction: "Fixture",
          dependencies: [],
          target: config.repo_name,
          persona: "be",
          role: "backend",
          requires_approval: false,
          scope: ["test.ts"],
          verify: "echo verify",
          docs: [],
          persona_definition: { role: "backend", rules: [], repos: [config.repo_name] },
        })),
      },
      status: "RUNNING",
      snapshot: "a".repeat(64),
      authorized_at: new Date().toISOString(),
      reviews: [],
      verification: [],
    }),
  );
  await expect(service.callTool("claim_task", { task_id: first })).rejects.toMatchObject({
    code: "run_active",
  });
  expect(git(root, "branch", "--list").trim()).toBe("* main");
});

it("lets read-only personas claim without taking or switching an epic checkout", async () => {
  const { root, service, newTask } = await fixture({ epicMode: true });
  await service.callTool("upsert_persona", { alias: "read-review", role: "reviewer" });
  const first = await newTask("writer");
  const result = await service.callTool("claim_task", { task_id: first });
  if (!result.worktree) throw new Error("Missing epic checkout");
  const read = await newTask("reader", undefined, "read-review");
  const claimed = await service.callTool("claim_task", {
    task_id: read,
    agent_alias: "read-review",
  });
  expect(claimed.worktree).toBeUndefined();
  expect(git(result.worktree.path, "branch", "--show-current").trim()).toBe(result.worktree.branch);
  expect(git(root, "branch", "--show-current").trim()).toBe("main");
});

it("reuses the unmerged revision's reserved branch, but starts a DONE revision from integration", async () => {
  const { root, service, newTask, epic, config } = await fixture({ epicMode: true });
  const id = await newTask("revise");
  const first = await service.callTool("claim_task", { task_id: id });
  if (!first.worktree?.integration_branch) throw new Error("Missing epic checkout");
  const { path, branch, integration_branch: integration } = first.worktree;
  const base = git(root, "rev-parse", "main").trim();
  await writeFile(join(path, "task.txt"), "first\n");
  const head = commit(path, "task work");
  const handoff = (leaseId: string) =>
    service.callTool("complete_handoff", {
      task_id: id,
      lease_id: leaseId,
      handoff_summary: {
        files_modified: ["task.txt"],
        key_decisions: [],
        notes_for_next_agent: "Fixture notes",
        verification_command: "echo verify: 1 passed, 0 failed",
        git_branch: branch,
        last_commit_hash: head,
      },
    });
  const revise = () =>
    service.callTool("manage_task", {
      task_id: id,
      action: "request_revision",
      feedback: "Update fixture work.",
    });
  await handoff(first.lease_id);
  expect(git(path, "branch", "--show-current").trim()).toBe("");
  await revise();
  const second = await service.callTool("claim_task", { task_id: id });
  expect(second.worktree?.branch).toBe(branch);
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(head);
  await handoff(second.lease_id);
  expect(git(path, "branch", "--show-current").trim()).toBe("");
  git(root, "update-ref", `refs/heads/${integration}`, head, base);
  const approval = await service.approvalPreview(id, "approve");
  await service.callTool(
    "manage_task",
    { task_id: id, action: "approve" },
    { approvalSnapshot: approval.snapshot },
  );
  await expect(
    pruneWorktrees(
      {
        root,
        config: CatenextConfigSchema.parse({ ...config, cleanup: { after: "ask" } }),
        cwd: root,
      },
      { apply: true, deleteBranch: true },
    ),
  ).resolves.toMatchObject({ removed: [path], branches_deleted: [branch] });
  expect(git(root, "rev-parse", integration).trim()).toBe(head);
  await revise();
  const third = await service.callTool("claim_task", { task_id: id });
  expect(third.worktree).toMatchObject({
    branch: epicTaskBranch(epic.id, id, 2),
    path,
    created: true,
  });
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(head);
});

it("rejects dirty and locked idle epics before switching branches", async () => {
  const { root, service, newTask, epic } = await fixture({ epicMode: true });
  const first = await newTask("first");
  const next = await newTask("next");
  const result = await service.callTool("claim_task", { task_id: first });
  if (!result.worktree) throw new Error("Missing epic checkout");
  const { path, branch } = result.worktree;
  await service.callTool("release_task", { task_id: first, lease_id: result.lease_id });
  git(root, "worktree", "lock", "--reason", "unfinished reservation", path);
  await expect(service.callTool("claim_task", { task_id: next })).rejects.toMatchObject({
    code: "epic_busy",
  });
  expect(git(root, "worktree", "list", "--porcelain")).toContain("locked unfinished reservation");
  git(root, "worktree", "unlock", path);
  await writeFile(join(path, "untracked.txt"), "keep\n");
  await expect(service.callTool("claim_task", { task_id: next })).rejects.toMatchObject({
    code: "checkout_dirty",
  });
  expect(git(path, "branch", "--show-current").trim()).toBe(branch);
  expect(git(root, "branch", "--list", epicTaskBranch(epic.id, next))).toBe("");
});

it("rejects an epic path inside primary without creating the path or integration ref", async () => {
  const { root, service, newTask, epic } = await fixture({ epicMode: true });
  const id = await newTask("escape");
  const path = join(root, "nested");
  await expect(
    service.callTool("claim_task", {
      task_id: id,
      worktree: {
        session_id: randomUUID(),
        branch: epicTaskBranch(epic.id, id),
        worktree_path: path,
      },
    }),
  ).rejects.toMatchObject({ code: "worktree_create_failed" });
  expect(existsSync(path)).toBe(false);
  expect(git(root, "branch", "--list").trim()).toBe("* main");
});

async function epicHandoffFixture() {
  const ctx = await fixture({ epicMode: true });
  const { root, service, newTask, config } = ctx;
  const id = await newTask("handoff");
  const sibling = await newTask("after-handoff");
  const claim = await service.callTool("claim_task", { task_id: id });
  if (!claim.worktree?.integration_branch) throw new Error("Missing epic checkout");
  const { path, branch, integration_branch: integration } = claim.worktree;
  const base = git(root, "rev-parse", `refs/heads/${integration}`).trim();
  await writeFile(join(path, "task.txt"), "work\n");
  const sha = commit(path, "task work");
  const summary = {
    files_modified: ["task.txt"],
    key_decisions: [],
    notes_for_next_agent: "Fixture handoff",
    verification_command: "echo verify: 1 passed, 0 failed",
    git_branch: branch,
    last_commit_hash: sha,
  };
  const handoff = (lease = claim.lease_id, change: Partial<typeof summary> = {}) =>
    service.callTool("complete_handoff", {
      task_id: id,
      lease_id: lease,
      handoff_summary: { ...summary, ...change },
    });
  const store = new LocalStore(service.stateFile);
  const taskState = () =>
    store.read(config.project_id, (project) => project.tasks.find((task) => task.id === id));
  const expire = async () => {
    const expiry = "2000-01-01T00:00:00.000Z";
    await store.taskTransaction(config.project_id, config.repo_name, id, (task, dirty) => {
      if (!task.lease) throw new Error("Missing fixture lease");
      task.lease.expiresAt = expiry;
      dirty();
    });
    return expiry;
  };
  return {
    ...ctx,
    id,
    sibling,
    path,
    branch,
    integration,
    sha,
    base,
    handoff,
    store,
    taskState,
    expire,
  };
}

it("parks a late epic handoff at the current integration SHA and serializes stale release", async () => {
  const {
    root,
    service,
    id,
    sibling,
    path,
    branch,
    integration,
    sha,
    base,
    handoff,
    taskState,
    expire,
  } = await epicHandoffFixture();
  await writeFile(join(root, "integration.txt"), "integration\n");
  const latest = commit(root, "advance integration");
  git(root, "update-ref", `refs/heads/${integration}`, latest, base);
  const expected = await expire();
  const admin = git(path, "rev-parse", "--absolute-git-dir").trim();
  const parked = handoff();
  // Wait for handoff to own its Git guard while it still holds the state write lock.
  await vi.waitFor(() => expect(existsSync(join(admin, "locked"))).toBe(true), { interval: 2 });
  const stale = service.callTool("manage_task", {
    task_id: id,
    action: "release_stale",
    expected_lease_expires_at: expected,
  });
  const results = await Promise.allSettled([parked, stale]);
  expect(results[0]).toMatchObject({ status: "fulfilled", value: { status: "NEEDS_REVIEW" } });
  expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "no_active_lease" } });
  const row = await taskState();
  expect(row?.lease).toBeUndefined();
  expect(row?.branch?.name).toBe(branch);
  expect(row?.handoff?.last_commit_hash).toBe(sha);
  expect(git(path, "branch", "--show-current").trim()).toBe("");
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(latest);
  expect(git(root, "rev-parse", `refs/heads/${branch}`).trim()).toBe(sha);
  expect(git(root, "branch", "--show-current").trim()).toBe("main");
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
  await expect(service.callTool("claim_task", { task_id: sibling })).resolves.toMatchObject({
    worktree: { path, created: false },
  });
});

it("rejects epic handoff after stale release wins, without switching or creating a guard", async () => {
  const { root, service, id, path, branch, handoff, expire } = await epicHandoffFixture();
  await service.callTool("manage_task", {
    task_id: id,
    action: "release_stale",
    expected_lease_expires_at: await expire(),
  });
  await expect(handoff()).rejects.toMatchObject({ code: "not_lock_holder" });
  expect(git(path, "branch", "--show-current").trim()).toBe(branch);
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
});

it("refuses wrong owner, branch, SHA, dirty state, and unrelated epic guard", async () => {
  const { root, path, branch, sha, base, handoff, taskState } = await epicHandoffFixture();
  await expect(handoff(randomUUID())).rejects.toMatchObject({ code: "not_lock_holder" });
  await expect(handoff(undefined, { git_branch: "main" })).rejects.toMatchObject({
    code: "branch_mismatch",
  });
  await expect(handoff(undefined, { last_commit_hash: base })).rejects.toMatchObject({
    code: "handoff_head_mismatch",
  });
  await expect(handoff(undefined, { last_commit_hash: sha.slice(0, 8) })).rejects.toMatchObject({
    code: "handoff_head_mismatch",
  });
  await writeFile(join(path, "keep-untracked.txt"), "unsaved\n");
  await expect(handoff()).rejects.toMatchObject({ code: "checkout_dirty" });
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
  git(root, "worktree", "lock", "--reason", "interrupted epic claim", path);
  await expect(handoff()).rejects.toMatchObject({ code: "epic_busy" });
  expect(git(root, "worktree", "list", "--porcelain")).toContain("locked interrupted epic claim");
  expect(git(path, "branch", "--show-current").trim()).toBe(branch);
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(sha);
  expect((await taskState())?.status).toBe("IN_PROGRESS");
});

it("keeps the handoff guard on DB failure after parking, including after stale release", async () => {
  const { root, service, id, sibling, path, sha, branch, base, handoff, store, taskState, expire } =
    await epicHandoffFixture();
  const expected = await expire();
  await store.writeRaw((db) =>
    db.exec(
      `CREATE TRIGGER fail_fixture_handoff BEFORE INSERT ON task_events WHEN NEW.event = 'handoff' BEGIN SELECT RAISE(ABORT, 'fixture event abort'); END;`,
    ),
  );
  await expect(handoff()).rejects.toThrow("fixture event abort");
  expect((await taskState())?.lease?.expiresAt).toBe(expected);
  expect((await taskState())?.status).toBe("IN_PROGRESS");
  expect(git(path, "branch", "--show-current").trim()).toBe("");
  expect(git(path, "rev-parse", "HEAD").trim()).toBe(base);
  expect(git(root, "rev-parse", `refs/heads/${branch}`).trim()).toBe(sha);
  const locked = git(root, "worktree", "list", "--porcelain");
  expect(locked).toContain("locked catenext: epic handoff in progress");
  await expect(handoff()).rejects.toMatchObject({ code: "epic_busy" });
  await service.callTool("manage_task", {
    task_id: id,
    action: "release_stale",
    expected_lease_expires_at: expected,
  });
  await expect(service.callTool("claim_task", { task_id: sibling })).rejects.toMatchObject({
    code: "epic_busy",
  });
  expect(git(root, "worktree", "list", "--porcelain")).toBe(locked);
});

it("refuses recreation from an unexplained integration ref", async () => {
  const { root, service, newTask, epic } = await fixture({ epicMode: true });
  const id = await newTask("orphan");
  const branch = epicIntegrationBranch(epic.id);
  git(root, "branch", branch, "main");
  await expect(service.callTool("claim_task", { task_id: id })).rejects.toMatchObject({
    code: "worktree_create_failed",
  });
  expect(git(root, "rev-parse", branch)).toBe(git(root, "rev-parse", "main"));
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
});

it("rejects a non-default caller base_branch on first epic claim without Git side effects", async () => {
  const { root, service, newTask, epic } = await fixture({ epicMode: true });
  const id = await newTask("base");
  git(root, "branch", "attacker-base", "main");
  const claim = (base_branch: string) =>
    service.callTool("claim_task", {
      task_id: id,
      worktree: { session_id: randomUUID(), branch: epicTaskBranch(epic.id, id), base_branch },
    });
  await expect(claim("attacker-base")).rejects.toMatchObject({ code: "worktree_changed" });
  expect(git(root, "branch", "--list", epicIntegrationBranch(epic.id))).toBe("");
  expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  const ok = await claim("main");
  expect(ok.worktree).toMatchObject({ kind: "epic", base_branch: "main", created: true });
});

it("rejects an epic worktree_path outside the repository's parent folder", async () => {
  const { dir, root, service, newTask, epic } = await fixture({ epicMode: true });
  const id = await newTask("path");
  await mkdir(join(dir, "deeper"));
  const claim = (worktree_path: string) =>
    service.callTool("claim_task", {
      task_id: id,
      worktree: { session_id: randomUUID(), branch: epicTaskBranch(epic.id, id), worktree_path },
    });
  for (const path of [join(dir, "deeper", "epic"), join(tmpdir(), `catenext-escape-${id}`)]) {
    await expect(claim(path)).rejects.toMatchObject({ code: "worktree_create_failed" });
    expect(existsSync(path)).toBe(false);
  }
  expect(git(root, "branch", "--list", epicIntegrationBranch(epic.id))).toBe("");
  const sibling = join(dir, "custom-epic");
  await expect(claim(sibling)).resolves.toMatchObject({ worktree: { path: sibling } });
});
