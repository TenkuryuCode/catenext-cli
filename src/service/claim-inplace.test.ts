import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema, epicIntegrationBranch, LOCK_LEASE_MS } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStore } from "../db/store.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { detectInplaceVerifyConflict } from "./claim-worktree.js";
import { LocalService } from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const path of tempDirs.splice(0)) {
    await rmTemp(path);
  }
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function inplaceFixture(
  options: {
    mode?: "epic" | "task" | "inplace";
    layout?: "polyrepo" | "monorepo";
    repoName?: string;
    stateFile?: string;
    maxParallel?: number;
    epicBranch?: boolean;
  } = {},
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-claim-inplace-")));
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
  const head = git(root, "rev-parse", "HEAD").trim();
  const config = CatenextConfigSchema.parse({
    schema_version: 2,
    project_id: randomUUID(),
    repo_name: options.repoName ?? "be",
    layout: options.layout ?? "polyrepo",
    isolation: {
      mode: options.mode ?? "inplace",
      ...(options.maxParallel !== undefined ? { max_parallel: options.maxParallel } : {}),
      ...(options.epicBranch !== undefined ? { epic_branch: options.epicBranch } : {}),
    },
    ...(options.stateFile ? { state_file: options.stateFile } : {}),
  });
  await mkdir(join(root, ".catenext"));
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  await service.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["be"] });
  await service.callTool("upsert_persona", { alias: "fe", role: "frontend", repos: ["fe"] });
  await service.callTool("upsert_persona", { alias: "rev", role: "reviewer", repos: ["be"] });
  await service.callTool("upsert_persona", { alias: "rev2", role: "reviewer", repos: ["be"] });
  const { epic } = await service.callTool("create_epic", { title: "Inplace flow" });
  async function newTask(
    ref: string,
    persona?: string,
    target_repo?: string,
    extra?: { scope_files?: string[]; epic_id?: string; verify_command?: string },
  ) {
    const { created } = await service.callTool("create_tasks", {
      epic_id: extra?.epic_id ?? epic.id,
      tasks: [
        {
          ref,
          title: ref,
          prompt_instruction: "Synthetic task",
          persona,
          target_repo,
          ...(extra?.scope_files !== undefined ? { scope_files: extra.scope_files } : {}),
          ...(extra?.verify_command !== undefined ? { verify_command: extra.verify_command } : {}),
        },
      ],
    });
    const id = created[0]?.task_id;
    if (!id) throw new Error("Missing fixture task");
    await service.callTool("manage_task", { task_id: id, action: "approve_plan" });
    return id;
  }
  return { dir, root, head, config, service, newTask, epic };
}

describe("inplace isolation mode", () => {
  it("runs sequential claims in root without worktrees and enforces repo_busy on second coding claim", async () => {
    const { root, head, service, newTask, config, epic } = await inplaceFixture();
    const first = await newTask("first", "be");
    const second = await newTask("second", "be");
    const epicBranch = epicIntegrationBranch(epic.id);

    const c1 = await service.callTool("claim_task", { task_id: first, agent_alias: "be" });
    expect(c1.worktree).toBeUndefined();
    expect(c1.task.status).toBe("IN_PROGRESS");
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(git(root, "branch", "--show-current").trim()).toBe(epicBranch);

    const stored = await new LocalStore(service.stateFile).read(config.project_id, (project) =>
      project.tasks.find((t) => t.id === first),
    );
    expect(stored?.lease?.worktree).toBeUndefined();
    expect(stored?.branch).toBeUndefined();

    await expect(
      service.callTool("claim_task", { task_id: second, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: first } });

    await service.callTool("complete_handoff", {
      task_id: first,
      lease_id: c1.lease_id,
      handoff_summary: {
        files_modified: ["src/index.ts"],
        key_decisions: [],
        notes_for_next_agent: "Completed sequentially on epic branch",
        verification_command: "pnpm test: 1 passed, 0 failed",
        git_branch: epicBranch,
        last_commit_hash: head,
      },
    });

    const c2 = await service.callTool("claim_task", { task_id: second, agent_alias: "be" });
    expect(c2.worktree).toBeUndefined();
    expect(c2.task.status).toBe("IN_PROGRESS");
    expect(git(root, "branch", "--show-current").trim()).toBe(epicBranch);
  });

  it("refuses worktree input and create_worktree in inplace mode (config and isolation override)", async () => {
    const { dir, root, service, newTask } = await inplaceFixture();
    const id = await newTask("refuse", "be");

    await expect(
      service.callTool("claim_task", { task_id: id, create_worktree: true, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "inplace_no_worktree" });

    await expect(
      service.callTool("claim_task", {
        task_id: id,
        agent_alias: "be",
        worktree: {
          session_id: randomUUID(),
          branch: "feat/x",
          worktree_path: join(dir, "wt-x"),
        },
      }),
    ).rejects.toMatchObject({ code: "inplace_no_worktree" });

    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(git(root, "branch", "--list").trim()).toBe("* main");

    // Override isolation: "inplace" on an epic-mode project also refuses worktree flags.
    const epicCtx = await inplaceFixture({ mode: "epic" });
    const epicTask = await epicCtx.newTask("override", "be");
    await expect(
      epicCtx.service.callTool("claim_task", {
        task_id: epicTask,
        agent_alias: "be",
        isolation: "inplace",
        create_worktree: true,
      }),
    ).rejects.toMatchObject({ code: "inplace_no_worktree" });
  });

  it("bypasses worktree_required for monorepo layout and existing branch reservations", async () => {
    const { dir, service, newTask, head } = await inplaceFixture({ layout: "monorepo" });
    const reserved = await newTask("reserved", "be");
    const next = await newTask("next", "be");

    // Create a branch reservation via explicit task-mode override, then hand off (keeps task.branch).
    const wtClaim = await service.callTool("claim_task", {
      task_id: reserved,
      agent_alias: "be",
      isolation: "task",
      create_worktree: true,
      worktree: {
        session_id: randomUUID(),
        branch: "feat/reserved",
        worktree_path: join(dir, "wt-reserved"),
      },
    });
    await service.callTool("complete_handoff", {
      task_id: reserved,
      lease_id: wtClaim.lease_id,
      handoff_summary: {
        files_modified: ["a.ts"],
        key_decisions: [],
        notes_for_next_agent: "Reserved branch handoff",
        verification_command: "pnpm test: 1 passed, 0 failed",
        git_branch: "feat/reserved",
        last_commit_hash: head,
      },
    });

    // In task mode on monorepo, plain claim is rejected with worktree_required.
    await expect(
      service.callTool("claim_task", { task_id: next, agent_alias: "be", isolation: "task" }),
    ).rejects.toMatchObject({ code: "worktree_required" });

    // In inplace mode on monorepo with branch reservation present, plain claim succeeds.
    const inplaceClaim = await service.callTool("claim_task", {
      task_id: next,
      agent_alias: "be",
    });
    expect(inplaceClaim.worktree).toBeUndefined();
    expect(inplaceClaim.task.status).toBe("IN_PROGRESS");
  });

  it("allows read-only personas alongside an active worktree/epic lease while keeping single non-worktree lease exclusive", async () => {
    const { dir, service, newTask } = await inplaceFixture({ layout: "monorepo" });
    const wtTask = await newTask("wt-code", "be");
    const review = await newTask("review", "rev");
    const review2 = await newTask("review2", "rev2");
    const codeNext = await newTask("code-next", "be");

    // A coding task with an explicit task worktree leaves the single non-worktree slot free for a read-only persona.
    await service.callTool("claim_task", {
      task_id: wtTask,
      agent_alias: "be",
      isolation: "task",
      create_worktree: true,
      worktree: {
        session_id: randomUUID(),
        branch: "feat/wt-code",
        worktree_path: join(dir, "wt-code"),
      },
    });

    const revClaim = await service.callTool("claim_task", {
      task_id: review,
      agent_alias: "rev",
    });
    expect(revClaim.worktree).toBeUndefined();
    expect(revClaim.task.status).toBe("IN_PROGRESS");

    // Coding inplace claim is still blocked by wtTask, and a second plain claim is blocked by repo_busy.
    await expect(
      service.callTool("claim_task", { task_id: codeNext, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "repo_busy" });
    await expect(
      service.callTool("claim_task", { task_id: review2, agent_alias: "rev2" }),
    ).rejects.toMatchObject({ code: "repo_busy" });
  });

  it("blocks inplace coding claims on live worktree/epic leases and auto-returns expired non-epic leases", async () => {
    const start = Date.UTC(2026, 11, 5, 10, 0, 0);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);

    // 1. Live and expired epic leases block inplace override claims (fail closed).
    const epicCtx = await inplaceFixture({ mode: "epic" });
    const epicTask = await epicCtx.newTask("epic-t", "be");
    const inplaceTask = await epicCtx.newTask("inplace-t", "be");
    const revTask = await epicCtx.newTask("rev-t", "rev");

    await epicCtx.service.callTool("claim_task", { task_id: epicTask, agent_alias: "be" });
    await expect(
      epicCtx.service.callTool("claim_task", {
        task_id: inplaceTask,
        agent_alias: "be",
        isolation: "inplace",
      }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: epicTask } });

    // Read-only inplace claim is allowed alongside a live epic lease.
    await expect(
      epicCtx.service.callTool("claim_task", {
        task_id: revTask,
        agent_alias: "rev",
        isolation: "inplace",
      }),
    ).resolves.toMatchObject({ task: { status: "IN_PROGRESS" } });

    // Even after TTL expiry, epic leases are NOT auto-returned and still block inplace coding claims.
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    await expect(
      epicCtx.service.callTool("claim_task", {
        task_id: inplaceTask,
        agent_alias: "be",
        isolation: "inplace",
      }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: epicTask } });

    // 2. Live task worktree lease blocks inplace; expired non-epic lease is returned automatically.
    clock.mockReturnValue(start);
    const ctx2 = await inplaceFixture({ mode: "inplace" });
    const wtTask = await ctx2.newTask("wt-t", "be");
    const ipTask = await ctx2.newTask("ip-t", "be");
    await ctx2.service.callTool("claim_task", {
      task_id: wtTask,
      agent_alias: "be",
      isolation: "task",
      create_worktree: true,
      worktree: {
        session_id: randomUUID(),
        branch: "feat/wt-t",
        worktree_path: join(ctx2.dir, "wt-t"),
      },
    });
    await expect(
      ctx2.service.callTool("claim_task", { task_id: ipTask, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: wtTask } });

    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const claimed = await ctx2.service.callTool("claim_task", {
      task_id: ipTask,
      agent_alias: "be",
    });
    expect(claimed.task.status).toBe("IN_PROGRESS");
    const board = await ctx2.service.callTool("get_project_board", { task_id: wtTask });
    expect(board.tasks[0]?.status).toBe("TODO");
  });

  it("isolates repo_busy per repo when sharing a state_file across polyrepo checkouts", async () => {
    const beCtx = await inplaceFixture({ repoName: "be" });
    const feRoot = join(beCtx.dir, "fe");
    await mkdir(feRoot);
    git(feRoot, "init", "-b", "main");
    await writeFile(join(feRoot, ".gitignore"), ".catenext/\n");
    git(feRoot, "add", ".gitignore");
    git(
      feRoot,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "fe init",
    );
    const feConfig = CatenextConfigSchema.parse({
      schema_version: 2,
      project_id: beCtx.config.project_id,
      repo_name: "fe",
      isolation: { mode: "inplace" },
      state_file: beCtx.service.stateFile,
    });
    const feService = new LocalService(feRoot, feConfig);

    const beTask = await beCtx.newTask("be-1", "be", "be");
    const feTask = await beCtx.newTask("fe-1", "fe", "fe");

    await beCtx.service.callTool("claim_task", { task_id: beTask, agent_alias: "be" });
    const feClaim = await feService.callTool("claim_task", { task_id: feTask, agent_alias: "fe" });
    expect(feClaim.worktree).toBeUndefined();
    expect(feClaim.task.status).toBe("IN_PROGRESS");
  });

  it("allows 2 disjoint-scope coding tasks in parallel on the same epic and rejects a 3rd above max_parallel", async () => {
    const { service, newTask } = await inplaceFixture();
    const t1 = await newTask("t1", "be", undefined, { scope_files: ["src/auth.ts"] });
    const t2 = await newTask("t2", "be", undefined, { scope_files: ["src/billing.ts"] });
    const t3 = await newTask("t3", "be", undefined, { scope_files: ["src/reports.ts"] });
    const rev = await newTask("rev-parallel", "rev");

    const c1 = await service.callTool("claim_task", { task_id: t1, agent_alias: "be" });
    expect(c1.task.status).toBe("IN_PROGRESS");
    expect(c1.warnings).toEqual([]);

    // Read-only persona may run alongside coding tasks without consuming coding max_parallel quota.
    const cRev = await service.callTool("claim_task", { task_id: rev, agent_alias: "rev" });
    expect(cRev.task.status).toBe("IN_PROGRESS");

    const c2 = await service.callTool("claim_task", { task_id: t2, agent_alias: "be" });
    expect(c2.task.status).toBe("IN_PROGRESS");
    expect(c2.warnings).toHaveLength(1);
    expect(c2.warnings[0]).toContain("2/2");

    // 3rd disjoint coding task exceeds default max_parallel=2.
    await expect(
      service.callTool("claim_task", { task_id: t3, agent_alias: "be" }),
    ).rejects.toMatchObject({
      code: "repo_busy",
      details: { task_id: t1, max_parallel: 2, active_count: 2 },
    });
  });

  it("rejects overlapping scope_files (exact match and directory prefix) while allowing sibling prefixes", async () => {
    const { service, newTask } = await inplaceFixture({ maxParallel: 4 });
    const tExactBase = await newTask("exact-base", "be", undefined, {
      scope_files: ["src/api/users.ts"],
    });
    const tExactDup = await newTask("exact-dup", "be", undefined, {
      scope_files: ["./src/api/users.ts"],
    });
    const tDir = await newTask("dir-scope", "be", undefined, { scope_files: ["web/"] });
    const tNested = await newTask("nested-scope", "be", undefined, {
      scope_files: ["./web/app.ts"],
    });
    const tSibling = await newTask("sibling-scope", "be", undefined, {
      scope_files: ["web-admin/app.ts"],
    });

    await service.callTool("claim_task", { task_id: tExactBase, agent_alias: "be" });

    // Exact match after POSIX normalization is rejected with scope_overlap.
    await expect(
      service.callTool("claim_task", { task_id: tExactDup, agent_alias: "be" }),
    ).rejects.toMatchObject({
      code: "scope_overlap",
      details: { task_id: tExactBase, overlaps: ["src/api/users.ts"] },
    });

    // Disjoint directory scope succeeds.
    await service.callTool("claim_task", { task_id: tDir, agent_alias: "be" });

    // Nested file under active directory scope is rejected with scope_overlap.
    await expect(
      service.callTool("claim_task", { task_id: tNested, agent_alias: "be" }),
    ).rejects.toMatchObject({
      code: "scope_overlap",
      details: { task_id: tDir, overlaps: ["web/app.ts"] },
    });

    // Sibling prefix (web vs web-admin/app.ts) is disjoint and allowed.
    const cSibling = await service.callTool("claim_task", { task_id: tSibling, agent_alias: "be" });
    expect(cSibling.task.status).toBe("IN_PROGRESS");
  });

  it("rejects parallel inplace claim when either incoming or active task lacks scope_files", async () => {
    const { service, newTask } = await inplaceFixture();
    const scoped = await newTask("scoped", "be", undefined, { scope_files: ["src/a.ts"] });
    const unscoped = await newTask("unscoped", "be");

    const cScoped = await service.callTool("claim_task", { task_id: scoped, agent_alias: "be" });
    await expect(
      service.callTool("claim_task", { task_id: unscoped, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: scoped } });

    await service.callTool("release_task", { task_id: scoped, lease_id: cScoped.lease_id });

    await service.callTool("claim_task", { task_id: unscoped, agent_alias: "be" });
    await expect(
      service.callTool("claim_task", { task_id: scoped, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: unscoped } });
  });

  it("enforces same-epic constraint when epic_branch is true and allows cross-epic disjoint claims when epic_branch is false", async () => {
    // 1. Default epic_branch: true rejects cross-epic coding claim even with disjoint scope_files.
    const strictCtx = await inplaceFixture({ epicBranch: true });
    const { epic: otherEpic } = await strictCtx.service.callTool("create_epic", {
      title: "Second epic",
    });
    const e1Task = await strictCtx.newTask("e1-task", "be", undefined, {
      scope_files: ["src/epic1.ts"],
    });
    const e2Task = await strictCtx.newTask("e2-task", "be", undefined, {
      scope_files: ["src/epic2.ts"],
      epic_id: otherEpic.id,
    });

    await strictCtx.service.callTool("claim_task", { task_id: e1Task, agent_alias: "be" });
    await expect(
      strictCtx.service.callTool("claim_task", { task_id: e2Task, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: e1Task } });

    // 2. epic_branch: false allows cross-epic coding claim when scope_files are disjoint.
    const relaxedCtx = await inplaceFixture({ epicBranch: false });
    const { epic: relaxedEpic2 } = await relaxedCtx.service.callTool("create_epic", {
      title: "Second relaxed epic",
    });
    const r1 = await relaxedCtx.newTask("r1", "be", undefined, { scope_files: ["src/a.ts"] });
    const r2 = await relaxedCtx.newTask("r2", "be", undefined, {
      scope_files: ["src/b.ts"],
      epic_id: relaxedEpic2.id,
    });

    await relaxedCtx.service.callTool("claim_task", { task_id: r1, agent_alias: "be" });
    const c2 = await relaxedCtx.service.callTool("claim_task", { task_id: r2, agent_alias: "be" });
    expect(c2.task.status).toBe("IN_PROGRESS");
  });

  it("auto-creates and checks out epic integration branch, allows parallel dirty claim on same epic, and preserves branch on cross-epic rejection", async () => {
    const { root, service, newTask, epic } = await inplaceFixture();
    const { epic: otherEpic } = await service.callTool("create_epic", { title: "Other epic" });
    const t1 = await newTask("t1", "be", undefined, { scope_files: ["src/task1.ts"] });
    const t2 = await newTask("t2", "be", undefined, { scope_files: ["src/task2.ts"] });
    const otherTask = await newTask("other-epic-task", "be", undefined, {
      scope_files: ["src/other.ts"],
      epic_id: otherEpic.id,
    });
    const epicBranch = epicIntegrationBranch(epic.id);

    expect(git(root, "branch", "--show-current").trim()).toBe("main");

    // Task 1 creates and checks out catenext/epic/<id>/integration.
    const c1 = await service.callTool("claim_task", { task_id: t1, agent_alias: "be" });
    expect(c1.task.status).toBe("IN_PROGRESS");
    expect(git(root, "branch", "--show-current").trim()).toBe(epicBranch);

    // Simulate uncommitted local edits from task 1 (both untracked and tracked changes).
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/task1.ts"), "export const task1 = 1;\n");
    await writeFile(join(root, ".gitignore"), ".catenext/\n# local edit\n");

    // Task 2 on the same epic with disjoint scope_files succeeds without re-checking out.
    const c2 = await service.callTool("claim_task", { task_id: t2, agent_alias: "be" });
    expect(c2.task.status).toBe("IN_PROGRESS");
    expect(git(root, "branch", "--show-current").trim()).toBe(epicBranch);

    // Task from another epic is rejected with repo_busy and does not switch or create its branch.
    await expect(
      service.callTool("claim_task", { task_id: otherTask, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "repo_busy", details: { task_id: t1 } });
    expect(git(root, "branch", "--show-current").trim()).toBe(epicBranch);
    expect(git(root, "branch", "--list", epicIntegrationBranch(otherEpic.id)).trim()).toBe("");
  });

  it("rejects switching from a dirty main checkout with checkout_dirty and leaves branch and lease untouched", async () => {
    const { root, service, newTask, epic } = await inplaceFixture();
    const t1 = await newTask("dirty-claim", "be", undefined, { scope_files: ["src/a.ts"] });

    // Dirty the root checkout on main before claiming.
    await writeFile(join(root, "untracked.txt"), "dirty\n");

    await expect(
      service.callTool("claim_task", { task_id: t1, agent_alias: "be" }),
    ).rejects.toMatchObject({ code: "checkout_dirty", details: { paths: ["untracked.txt"] } });

    expect(git(root, "branch", "--show-current").trim()).toBe("main");
    expect(git(root, "branch", "--list", epicIntegrationBranch(epic.id)).trim()).toBe("");
    const board = await service.callTool("get_project_board", { task_id: t1 });
    expect(board.tasks[0]?.status).toBe("TODO");
  });

  it("stays on active branch when epic_branch is false or when persona is read-only", async () => {
    // 1. epic_branch: false never creates or switches to an epic branch.
    const noBranchCtx = await inplaceFixture({ epicBranch: false });
    const t1 = await noBranchCtx.newTask("no-branch", "be", undefined, {
      scope_files: ["src/a.ts"],
    });
    const c1 = await noBranchCtx.service.callTool("claim_task", {
      task_id: t1,
      agent_alias: "be",
    });
    expect(c1.task.status).toBe("IN_PROGRESS");
    expect(git(noBranchCtx.root, "branch", "--show-current").trim()).toBe("main");
    expect(
      git(noBranchCtx.root, "branch", "--list", epicIntegrationBranch(noBranchCtx.epic.id)).trim(),
    ).toBe("");

    // 2. Read-only persona claim does not switch branches even when epic_branch is true.
    const roCtx = await inplaceFixture({ epicBranch: true });
    const revTask = await roCtx.newTask("rev-only", "rev");
    const cRev = await roCtx.service.callTool("claim_task", {
      task_id: revTask,
      agent_alias: "rev",
    });
    expect(cRev.task.status).toBe("IN_PROGRESS");
    expect(git(roCtx.root, "branch", "--show-current").trim()).toBe("main");
    expect(git(roCtx.root, "branch", "--list", epicIntegrationBranch(roCtx.epic.id)).trim()).toBe(
      "",
    );
  });

  it("checks out existing epic branch when returning from main and handles non-git root gracefully", async () => {
    // 1. Existing epic branch is checked out cleanly when root is back on main.
    const { root, service, newTask, epic } = await inplaceFixture();
    const t1 = await newTask("first-pass", "be", undefined, { scope_files: ["src/a.ts"] });
    const t2 = await newTask("second-pass", "be", undefined, { scope_files: ["src/b.ts"] });
    const epicBranch = epicIntegrationBranch(epic.id);

    const c1 = await service.callTool("claim_task", { task_id: t1, agent_alias: "be" });
    expect(git(root, "branch", "--show-current").trim()).toBe(epicBranch);
    await service.callTool("release_task", { task_id: t1, lease_id: c1.lease_id });

    git(root, "checkout", "main");
    expect(git(root, "branch", "--show-current").trim()).toBe("main");

    const c2 = await service.callTool("claim_task", { task_id: t2, agent_alias: "be" });
    expect(c2.task.status).toBe("IN_PROGRESS");
    expect(git(root, "branch", "--show-current").trim()).toBe(epicBranch);

    // 2. Non-Git directory gracefully skips branch checkout.
    const nonGitDir = await realpath(await mkdtemp(join(tmpdir(), "catenext-nongit-inplace-")));
    tempDirs.push(nonGitDir);
    const nonGitConfig = CatenextConfigSchema.parse({
      schema_version: 2,
      project_id: randomUUID(),
      repo_name: "be",
      isolation: { mode: "inplace", epic_branch: true },
    });
    const nonGitService = new LocalService(nonGitDir, nonGitConfig);
    await nonGitService.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["be"] });
    const { epic: ngEpic } = await nonGitService.callTool("create_epic", { title: "Non-git epic" });
    const { created } = await nonGitService.callTool("create_tasks", {
      epic_id: ngEpic.id,
      tasks: [{ ref: "ng1", title: "ng1", prompt_instruction: "No git", persona: "be" }],
    });
    const ngId = created[0]?.task_id;
    if (!ngId) throw new Error("Missing non-git task");
    await nonGitService.callTool("manage_task", { task_id: ngId, action: "approve_plan" });
    const ngClaim = await nonGitService.callTool("claim_task", {
      task_id: ngId,
      agent_alias: "be",
    });
    expect(ngClaim.task.status).toBe("IN_PROGRESS");
  });

  describe("parallel inplace verify_command conflict detector", () => {
    it("classifies targeted commands as clean, unscoped suites as soft warnings, and installs/migrations as hard conflicts", () => {
      const activeTargeted = [
        { id: "active-1", verify_command: "pnpm --filter catenext test src/a.test.ts" },
      ];

      // No active tasks -> always clean.
      expect(detectInplaceVerifyConflict("pnpm install", [])).toEqual({
        severity: "none",
        warnings: [],
      });

      // Targeted tests / filtered builds -> clean.
      for (const cmd of [
        "pnpm --filter catenext test src/service/claim-inplace.test.ts",
        "pnpm test src/auth.test.ts",
        "npm test -- src/auth.test.ts",
        "vitest run src/billing.test.ts",
        "pnpm --filter @catenext/shared build",
      ]) {
        expect(detectInplaceVerifyConflict(cmd, activeTargeted)).toEqual({
          severity: "none",
          warnings: [],
        });
      }

      // Unscoped full test/build suites -> soft warning.
      for (const cmd of ["pnpm test", "npm test", "pnpm run build", "vitest run"]) {
        const res = detectInplaceVerifyConflict(cmd, activeTargeted);
        expect(res.severity).toBe("soft");
        expect(res.category).toBe("unscoped_verify");
        expect(res.warnings).toHaveLength(1);
        expect(res.warnings[0]).toContain("isolation.mode: epic");
        expect(res.warnings[0]).toContain("targeted test command");
      }

      // Package install / lockfile mutations -> hard conflict.
      for (const cmd of [
        "pnpm install",
        "npm ci",
        "yarn install",
        "pnpm install --frozen-lockfile && pnpm test src/a.test.ts",
      ]) {
        const res = detectInplaceVerifyConflict(cmd, activeTargeted);
        expect(res.severity).toBe("hard");
        expect(res.category).toBe("package_install");
        expect(res.conflicting_task_id).toBe("active-1");
        expect(res.reason).toContain("isolation.mode: epic");
        expect(res.reason).toContain("sequentially");
      }

      // DB migrations -> hard conflict.
      for (const cmd of [
        "npx prisma migrate dev",
        "pnpm exec prisma db push",
        "pnpm db:push",
        "npx drizzle-kit push",
      ]) {
        const res = detectInplaceVerifyConflict(cmd, activeTargeted);
        expect(res.severity).toBe("hard");
        expect(res.category).toBe("db_migration");
        expect(res.conflicting_task_id).toBe("active-1");
        expect(res.reason).toContain("isolation.mode: epic");
      }

      // Active task holding a hard-conflict command also rejects incoming parallel claim.
      const activeMigration = [{ id: "active-db", verify_command: "npx drizzle-kit push" }];
      const vsActiveHard = detectInplaceVerifyConflict(
        "vitest run src/auth.test.ts",
        activeMigration,
      );
      expect(vsActiveHard.severity).toBe("hard");
      expect(vsActiveHard.category).toBe("db_migration");
      expect(vsActiveHard.conflicting_task_id).toBe("active-db");
    });

    it("allows disjoint targeted parallel claims cleanly without verify_command warnings", async () => {
      const { service, newTask } = await inplaceFixture();
      const t1 = await newTask("targeted-1", "be", undefined, {
        scope_files: ["src/auth.ts"],
        verify_command: "pnpm --filter catenext test src/auth.test.ts",
      });
      const t2 = await newTask("targeted-2", "be", undefined, {
        scope_files: ["src/billing.ts"],
        verify_command: "pnpm --filter catenext test src/billing.test.ts",
      });

      const c1 = await service.callTool("claim_task", { task_id: t1, agent_alias: "be" });
      expect(c1.warnings).toEqual([]);

      const c2 = await service.callTool("claim_task", { task_id: t2, agent_alias: "be" });
      expect(c2.task.status).toBe("IN_PROGRESS");
      expect(c2.warnings).toHaveLength(1);
      expect(c2.warnings[0]).toContain("Parallel inplace claim (2/2)");
    });

    it("attaches a non-blocking warning on parallel inplace claims with unscoped pnpm test", async () => {
      const { service, newTask } = await inplaceFixture();
      const t1 = await newTask("targeted-active", "be", undefined, {
        scope_files: ["src/auth.ts"],
        verify_command: "vitest run src/auth.test.ts",
      });
      const t2 = await newTask("unscoped-test", "be", undefined, {
        scope_files: ["src/billing.ts"],
        verify_command: "pnpm test",
      });

      await service.callTool("claim_task", { task_id: t1, agent_alias: "be" });
      const c2 = await service.callTool("claim_task", { task_id: t2, agent_alias: "be" });

      expect(c2.task.status).toBe("IN_PROGRESS");
      expect(c2.warnings.length).toBeGreaterThanOrEqual(2);
      expect(
        c2.warnings.some((w) => w.includes("verify_command warning") && w.includes("pnpm test")),
      ).toBe(true);
      expect(c2.warnings.some((w) => w.includes("isolation.mode: epic"))).toBe(true);
    });

    it("rejects parallel inplace claims running pnpm install or DB migrations with actionable hint", async () => {
      const { service, newTask } = await inplaceFixture({ maxParallel: 4 });
      const tActive = await newTask("active-ok", "be", undefined, {
        scope_files: ["src/auth.ts"],
        verify_command: "vitest run src/auth.test.ts",
      });
      const tInstall = await newTask("parallel-install", "be", undefined, {
        scope_files: ["src/deps.ts"],
        verify_command: "pnpm install",
      });
      const tMigrate = await newTask("parallel-migrate", "be", undefined, {
        scope_files: ["src/schema.ts"],
        verify_command: "npx prisma migrate dev",
      });
      const tDrizzle = await newTask("parallel-drizzle", "be", undefined, {
        scope_files: ["src/drizzle.ts"],
        verify_command: "npx drizzle-kit push",
      });

      const cActive = await service.callTool("claim_task", { task_id: tActive, agent_alias: "be" });

      await expect(
        service.callTool("claim_task", { task_id: tInstall, agent_alias: "be" }),
      ).rejects.toMatchObject({
        code: "verify_command_conflict",
        message: expect.stringMatching(/isolation\.mode: epic.*sequentially/i),
        details: { task_id: tActive, category: "package_install", command: "pnpm install" },
      });

      await expect(
        service.callTool("claim_task", { task_id: tMigrate, agent_alias: "be" }),
      ).rejects.toMatchObject({
        code: "verify_command_conflict",
        message: expect.stringMatching(/isolation\.mode: epic.*sequentially/i),
        details: { task_id: tActive, category: "db_migration", command: "npx prisma migrate dev" },
      });

      await expect(
        service.callTool("claim_task", { task_id: tDrizzle, agent_alias: "be" }),
      ).rejects.toMatchObject({
        code: "verify_command_conflict",
        details: { task_id: tActive, category: "db_migration", command: "npx drizzle-kit push" },
      });

      // Rejected tasks remain TODO and can be claimed sequentially once the active lease is released.
      await service.callTool("release_task", { task_id: tActive, lease_id: cActive.lease_id });
      const cSequential = await service.callTool("claim_task", {
        task_id: tInstall,
        agent_alias: "be",
      });
      expect(cSequential.task.status).toBe("IN_PROGRESS");
      expect(cSequential.warnings).toEqual([]);
    });
  });
});
