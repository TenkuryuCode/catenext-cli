import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema, LOCK_LEASE_MS } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStore } from "../db/store.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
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
    isolation: { mode: options.mode ?? "inplace" },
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
  async function newTask(ref: string, persona?: string, target_repo?: string) {
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [{ ref, title: ref, prompt_instruction: "Synthetic task", persona, target_repo }],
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
    const { root, head, service, newTask, config } = await inplaceFixture();
    const first = await newTask("first", "be");
    const second = await newTask("second", "be");

    const c1 = await service.callTool("claim_task", { task_id: first, agent_alias: "be" });
    expect(c1.worktree).toBeUndefined();
    expect(c1.task.status).toBe("IN_PROGRESS");
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(git(root, "branch", "--list").trim()).toBe("* main");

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
        notes_for_next_agent: "Completed sequentially on main",
        verification_command: "pnpm test: 1 passed, 0 failed",
        git_branch: "main",
        last_commit_hash: head,
      },
    });

    const c2 = await service.callTool("claim_task", { task_id: second, agent_alias: "be" });
    expect(c2.worktree).toBeUndefined();
    expect(c2.task.status).toBe("IN_PROGRESS");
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
});
