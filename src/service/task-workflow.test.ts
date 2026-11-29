import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { LOCK_LEASE_MS, type McpToolInput } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as skillCatalog from "../skills/index.js";
import { slow } from "../test-helpers/slow.js";
import { LocalService } from "./index.js";
import { createServiceContext, handoff, heads, plan, start, testSecret } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService task workflows", () => {
  it("commits the lease and permits independent claims while optional skill discovery waits", async () => {
    const monoConfig = { ...ctx.config, layout: "monorepo" } as const;
    const mono = new LocalService(ctx.root, monoConfig);
    const { id } = await ctx.draft([plan("first"), plan("parallel")], mono);
    for (const ref of ["first", "parallel"]) {
      await ctx.manage("approve_plan", id(ref), {}, mono);
    }

    let markScanStarted!: () => void;
    const scanStarted = new Promise<void>((resolve) => {
      markScanStarted = resolve;
    });
    let failScan!: (error: Error) => void;
    const catalog = new Promise<skillCatalog.SkillCatalogResult>((_resolve, reject) => {
      failScan = reject;
    });
    const discover = vi.spyOn(skillCatalog, "discoverSkillCatalog").mockImplementation(() => {
      markScanStarted();
      return catalog;
    });
    const claim = (client: LocalService, ref: string, include_context = false) =>
      client.callTool("claim_task", {
        task_id: id(ref),
        include_context,
        worktree: { session_id: randomUUID(), branch: `feat/${ref}` },
      });
    const first = claim(mono, "first", true);
    try {
      await Promise.race([
        scanStarted,
        first.then(() => {
          throw new Error("Claim returned before skill discovery started");
        }),
      ]);

      await expect(access(`${mono.stateFile}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
      const other = new LocalService(ctx.root, monoConfig);
      expect(await other.readTaskEvents({ taskId: id("first"), event: "claim" })).toHaveLength(1);
      await expect(claim(other, "first", true)).rejects.toMatchObject({ code: "already_claimed" });
      await expect(claim(other, "parallel")).resolves.toMatchObject({
        task: { id: id("parallel"), status: "IN_PROGRESS" },
      });
      expect(discover).toHaveBeenCalledTimes(1);
    } finally {
      failScan(new Error("Skill discovery failed"));
      await first.catch(() => {});
    }
    const claimed = await first;
    expect(claimed.task).toMatchObject({ id: id("first"), status: "IN_PROGRESS" });
    expect(claimed.context_pack).toEqual({ epic_summary: "Delivery" });
    await expect(
      mono.callTool("release_task", { task_id: id("first"), lease_id: claimed.lease_id }),
    ).resolves.toMatchObject({ status: "TODO" });
  });

  it("preserves spaces in file paths submitted through complete_handoff", async () => {
    const { id } = await ctx.draft([
      plan("release-notes"),
      plan("follow-up", { depends_on: ["release-notes"] }),
    ]);
    const task_id = id("release-notes");
    await ctx.manage("approve_plan", task_id);
    const { lease_id } = await ctx.service.callTool("claim_task", { task_id });
    const complete = (file: string) =>
      ctx.service.callTool("complete_handoff", {
        lease_id,
        task_id,
        handoff_summary: handoff({ files_modified: [file] }),
      });

    await expect(complete("docs/Release\nNotes.md")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(complete("const x = 1")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(complete("docs/Release Notes.md")).resolves.toMatchObject({
      status: "NEEDS_REVIEW",
    });

    await ctx.manage("approve", task_id);
    await ctx.manage("approve_plan", id("follow-up"));
    const followUp = await ctx.service.callTool("claim_task", { task_id: id("follow-up") });
    expect(followUp.dependencies).toMatchObject([
      {
        task_id,
        compact_handoff: { files_modified: ["docs/Release Notes.md"] },
      },
    ]);
  });

  it("keeps drafts out of ready tasks and unlocks cross-repo dependencies only after local approval", async () => {
    const fe = await ctx.repo("fe");
    await ctx.service.callTool("upsert_persona", {
      alias: "bambang",
      role: "backend",
      repos: ["be"],
      rules: ["Run tests"],
    });
    await fe.callTool("upsert_persona", { alias: "mira", role: "frontend", repos: ["fe"] });
    await ctx.service.callTool("upsert_persona", { alias: "bambang", role: "backend" });
    const { id, epic, created } = await ctx.draft([
      plan("api", { persona: "bambang" }),
      plan("ui", { role: "frontend", depends_on: ["api"] }),
    ]);
    expect(created.map((task) => task.status)).toEqual(["DRAFT", "DRAFT"]);
    expect(await ctx.service.callTool("list_epics", {})).toMatchObject({
      epics: [{ id: epic.id, task_counts: { DRAFT: 2 } }],
    });
    expect(await ctx.service.callTool("get_ready_tasks", { agent_alias: "bambang" })).toEqual({
      tasks: [],
    });
    await ctx.manage("approve_plan", id("api"));
    await ctx.manage("return_to_draft", id("api"));
    await expect(
      ctx.service.callTool("claim_task", { task_id: id("api"), agent_alias: "bambang" }),
    ).rejects.toMatchObject({ code: "task_not_claimable" });
    await ctx.manage("approve_plan", id("api"));
    await ctx.manage("approve_plan", id("ui"));
    await expect(
      fe.callTool("claim_task", { task_id: id("ui"), agent_alias: "mira" }),
    ).rejects.toMatchObject({ code: "dependencies_pending" });
    await expect(
      fe.callTool("claim_task", { task_id: id("api"), agent_alias: "bambang" }),
    ).rejects.toMatchObject({ code: "wrong_repo" });
    await expect(
      ctx.service.callTool("claim_task", { task_id: id("api"), agent_alias: "mira" }),
    ).rejects.toMatchObject({ code: "persona_mismatch" });
    expect(await ctx.service.callTool("get_ready_tasks", {})).toEqual({ tasks: [] });
    const claim = await ctx.service.callTool("claim_task", {
      task_id: id("api"),
      agent_alias: "bambang",
      compact: false,
    });
    expect(claim).toMatchObject({
      task: { status: "IN_PROGRESS", target_repo: "be" },
      persona: { rules: ["Run tests"] },
    });
    const summary = handoff({ notes_for_next_agent: `Key should not persist: ${testSecret}` });
    expect(
      await ctx.service.callTool("complete_handoff", {
        lease_id: claim.lease_id,
        task_id: id("api"),
        handoff_summary: summary,
      }),
    ).toMatchObject({ status: "NEEDS_REVIEW", unlocked_task_ids: [] });
    expect(
      await ctx.service.callTool("review_pull_request", { request: { action: "list" } }),
    ).toEqual({
      reviews: [],
    });
    expect(await fe.callTool("get_ready_tasks", { agent_alias: "mira" })).toEqual({ tasks: [] });
    expect(await ctx.manage("approve", id("api"))).toMatchObject({
      status: "DONE",
      unlocked_task_ids: [id("ui")],
    });
    expect(await fe.callTool("get_ready_tasks", { agent_alias: "mira" })).toMatchObject({
      tasks: [{ id: id("ui"), target_repo: "fe" }],
    });
    const context = await fe.callTool("get_project_context", { agent_alias: "mira" });
    expect(context.project_repos).toEqual(["be", "fe"]);
    expect(context.recent_handoffs).toMatchObject([
      {
        task_id: id("api"),
        compact_handoff: {
          notes_for_next_agent: "Key should not persist: [REDACTED:github_token]",
        },
      },
    ]);
    expect(context.recent_handoffs?.[0]).not.toHaveProperty("integrated_commit");
    const board = await ctx.service.callTool("get_project_board", {
      status: ["DONE", "TODO"],
      limit: 1,
    });
    expect(board).toMatchObject({ epics: [{ counts: { DONE: 1, TODO: 1 } }], truncated: true });
    expect(await readFile(ctx.service.stateFile, "utf8")).not.toContain(testSecret);
  });

  it("rejects cycles, foreign dependencies, and incompatible persona repos atomically", async () => {
    const { id } = await ctx.draft([plan("good")]);
    const foreign = await ctx.repo("other", randomUUID());
    const { id: foreignId } = await ctx.draft([plan("foreign")], foreign);
    const { epic } = await ctx.service.callTool("create_epic", { title: "Invalid plan" });
    const create = (tasks: McpToolInput<"create_tasks">["tasks"]) =>
      ctx.service.callTool("create_tasks", { epic_id: epic.id, tasks });
    await expect(
      create([plan("a", { depends_on: ["b"] }), plan("b", { depends_on: ["a"] })]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      create([
        plan("a", { depends_on: [id("good")] }),
        plan("b", { depends_on: [foreignId("foreign")] }),
      ]),
    ).rejects.toMatchObject({ code: "dependency_not_found" });
    await ctx.service.callTool("upsert_persona", {
      alias: "mira",
      role: "frontend",
      repos: ["fe"],
    });
    await expect(
      create([plan("a"), plan("b", { persona: "mira", target_repo: "be" })]),
    ).rejects.toMatchObject({ code: "persona_repo_mismatch" });
    expect(await ctx.service.callTool("get_project_board", { epic_id: epic.id })).toMatchObject({
      tasks: [],
    });
    const result = await create([plan("a", { depends_on: [id("good")] })]);
    const taskId = result.created[0]?.task_id;
    expect(await ctx.service.callTool("get_project_board", { epic_id: epic.id })).toMatchObject({
      tasks: [{ id: taskId, depends_on: [id("good")] }],
    });
  });

  it(
    "keeps revision context through release, block and unblock; marks started descendants stale",
    async () => {
      const { id } = await ctx.draft([
        plan("up"),
        plan("down", { depends_on: ["up"] }),
        plan("later", { depends_on: ["down"] }),
      ]);
      for (const ref of ["up", "down", "later"]) await ctx.manage("approve_plan", id(ref));
      for (const ref of ["up", "down"]) {
        const { lease_id } = await ctx.service.callTool("claim_task", { task_id: id(ref) });
        await ctx.service.callTool("complete_handoff", {
          lease_id,
          task_id: id(ref),
          handoff_summary: handoff(),
        });
        await ctx.manage("approve", id(ref));
      }
      const later = await ctx.service.callTool("claim_task", { task_id: id("later") });
      expect(
        await ctx.manage("request_revision", id("up"), { feedback: "Fix cross-repo contract." }),
      ).toMatchObject({
        status: "REVISION_REQUESTED",
        revision_count: 1,
        stale_task_ids: [id("down"), id("later")],
      });
      expect(
        await ctx.service.callTool("get_project_board", { status: ["DONE", "IN_PROGRESS"] }),
      ).toMatchObject({
        tasks: [
          { id: id("down"), is_stale: true },
          { id: id("later"), is_stale: true },
        ],
      });
      await expect(ctx.service.callTool("claim_task", { task_id: id("up") })).rejects.toMatchObject(
        {
          code: "repo_busy",
        },
      );
      await ctx.service.callTool("release_task", {
        task_id: id("later"),
        lease_id: later.lease_id,
      });
      // Task stale tetap claimable (flag `is_stale` di board, bukan status); tanpa ini ia terkunci permanen.
      expect(await ctx.service.callTool("get_ready_tasks", {})).toMatchObject({
        tasks: [{ id: id("up"), revision: true }, { id: id("later") }],
      });
      const upClaim = await ctx.service.callTool("claim_task", { task_id: id("up") });
      expect(upClaim).toMatchObject({
        revision: {
          review_feedback: "Fix cross-repo contract.",
          previous_handoff: { last_commit_hash: heads.current },
        },
      });
      expect(
        await ctx.service.callTool("release_task", {
          task_id: id("up"),
          lease_id: upClaim.lease_id,
        }),
      ).toMatchObject({
        status: "REVISION_REQUESTED",
      });
      const upAgain = await ctx.service.callTool("claim_task", { task_id: id("up") });
      await ctx.service.callTool("report_blocker", {
        lease_id: upAgain.lease_id,
        task_id: id("up"),
        category: "missing_env",
        reason: "Missing test environment.",
      });
      expect(
        await ctx.service.callTool("get_project_board", { status: ["BLOCKED"] }),
      ).toMatchObject({
        tasks: [{ blocker_reason: "Missing test environment." }],
      });
      expect(await ctx.manage("unblock", id("up"))).toMatchObject({ status: "REVISION_REQUESTED" });
      expect(
        await ctx.service.callTool("get_project_board", {
          status: ["REVISION_REQUESTED"],
          compact: false,
        }),
      ).toMatchObject({ tasks: [{ blocker_reason: null }] });
    },
    slow(15_000),
  );

  it("enforces branch/session reservations and expires worktrees without matching heartbeats", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const mono = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
    const { id } = await ctx.draft([plan("a"), plan("b"), plan("c")], mono);
    for (const ref of ["a", "b", "c"]) await ctx.manage("approve_plan", id(ref), {}, mono);
    const a = { branch: "feat/a", session_id: randomUUID() };
    const b = { branch: "feat/b", session_id: randomUUID() };
    await expect(mono.callTool("claim_task", { task_id: id("a") })).rejects.toMatchObject({
      code: "worktree_required",
    });
    const { lease_id: aLease } = await mono.callTool("claim_task", {
      task_id: id("a"),
      worktree: a,
    });
    expect(aLease).toBeDefined();
    await expect(
      mono.callTool("claim_task", { task_id: id("b"), worktree: a }),
    ).rejects.toMatchObject({ code: "session_busy" });
    await expect(
      mono.callTool("claim_task", { task_id: id("b"), worktree: { ...b, branch: a.branch } }),
    ).rejects.toMatchObject({ code: "branch_busy" });
    const { lease_id: bLease } = await mono.callTool("claim_task", {
      task_id: id("b"),
      worktree: b,
    });
    await expect(
      mono.callTool("release_task", { task_id: id("a"), lease_id: bLease }),
    ).rejects.toMatchObject({ code: "not_lock_holder" });
    clock.mockReturnValue(start + LOCK_LEASE_MS - 1);
    await mono.callTool("get_ready_tasks", { lease_id: aLease });
    clock.mockReturnValue(start + LOCK_LEASE_MS);
    // Lease `a` expired tapi belum dilepas (handoff terlambat tetap diterima); `b` masih dipegang.
    expect(await mono.callTool("get_project_board", {})).toMatchObject({
      tasks: [{ status: "IN_PROGRESS" }, { status: "IN_PROGRESS" }, { status: "TODO" }],
    });
    await expect(
      mono.callTool("complete_handoff", {
        task_id: id("a"),
        lease_id: aLease,
        handoff_summary: handoff(),
      }),
    ).rejects.toMatchObject({ code: "branch_mismatch" });
    await mono.callTool("complete_handoff", {
      task_id: id("a"),
      lease_id: aLease,
      handoff_summary: handoff({ git_branch: a.branch }),
    });
    await expect(
      mono.callTool("claim_task", { task_id: id("c"), worktree: { ...b, branch: a.branch } }),
    ).rejects.toMatchObject({ code: "branch_busy" });
    await ctx.manage("request_revision", id("a"), { feedback: "Follow up on tests." }, mono);
    await expect(
      mono.callTool("claim_task", { task_id: id("a"), worktree: b }),
    ).rejects.toMatchObject({ code: "reserved_branch" });
    expect(await mono.callTool("claim_task", { task_id: id("a"), worktree: a })).toMatchObject({
      revision: { review_feedback: "Follow up on tests." },
    });
    await expect(
      mono.callTool("release_task", { task_id: id("a"), lease_id: aLease }),
    ).rejects.toMatchObject({ code: "not_lock_holder" });
  });

  it("lets worktree claims proceed beside a non-worktree lease; plain claims still conflict", async () => {
    const { id } = await ctx.draft([plan("a"), plan("b"), plan("c"), plan("d")]);
    for (const ref of ["a", "b", "c", "d"]) await ctx.manage("approve_plan", id(ref));
    const wt = (branch: string) => ({ session_id: randomUUID(), branch });
    const plain = await ctx.service.callTool("claim_task", { task_id: id("a") });
    await expect(ctx.service.callTool("claim_task", { task_id: id("b") })).rejects.toMatchObject({
      code: "repo_busy",
    });
    await expect(
      ctx.service.callTool("claim_task", { task_id: id("b"), worktree: wt("feat/b") }),
    ).resolves.toMatchObject({ task: { id: id("b"), status: "IN_PROGRESS" } });
    await ctx.service.callTool("release_task", { task_id: id("a"), lease_id: plain.lease_id });
    await ctx.service.callTool("claim_task", { task_id: id("c"), worktree: wt("feat/c") });
    await expect(ctx.service.callTool("claim_task", { task_id: id("d") })).rejects.toMatchObject({
      code: "repo_busy",
    });
  });

  it("auto-returns an expired foreign lease on repo_busy; late handoff survives until then", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { id } = await ctx.draft([plan("a"), plan("b"), plan("c")]);
    for (const ref of ["a", "b", "c"]) await ctx.manage("approve_plan", id(ref));
    const a = await ctx.service.callTool("claim_task", { task_id: id("a") });
    await expect(ctx.service.callTool("claim_task", { task_id: id("b") })).rejects.toMatchObject({
      code: "repo_busy",
    });
    clock.mockReturnValue(start + LOCK_LEASE_MS);
    // Late handoff by the owner still works while nobody replaced the lease.
    await ctx.service.callTool("complete_handoff", {
      task_id: id("a"),
      lease_id: a.lease_id,
      handoff_summary: handoff(),
    });
    const c = await ctx.service.callTool("claim_task", { task_id: id("c") });
    clock.mockReturnValue(start + 2 * LOCK_LEASE_MS);
    // Crashed session on c: expired lease must not block b; c is returned to TODO.
    const b = await ctx.service.callTool("claim_task", { task_id: id("b") });
    expect(b.lease_id).toBeDefined();
    expect(c.lease_id).not.toBe(b.lease_id);
    expect(await ctx.service.callTool("get_project_board", { status: ["TODO"] })).toMatchObject({
      tasks: [{ id: id("c") }],
    });
    await expect(
      ctx.service.callTool("complete_handoff", {
        task_id: id("c"),
        lease_id: c.lease_id,
        handoff_summary: handoff(),
      }),
    ).rejects.toBeDefined();
  });
});
