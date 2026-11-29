import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServiceContext, handoff, plan } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("token-optimized MCP & ctx.service payloads", () => {
  it("hides 100%-DONE epics on default compact board, scopes epics[] by filter, and strips null/false/empty fields", async () => {
    const doneEpic = await ctx.service.callTool("create_epic", {
      title: "Completed Epic",
      description: "All tasks done.",
    });
    const doneTasks = await ctx.service.callTool("create_tasks", {
      epic_id: doneEpic.epic.id,
      tasks: [plan("done-1")],
    });
    const doneId = doneTasks.created[0]?.task_id ?? "";
    await ctx.manage("approve_plan", doneId);
    const doneClaim = await ctx.service.callTool("claim_task", { task_id: doneId });
    await ctx.service.callTool("complete_handoff", {
      lease_id: doneClaim.lease_id,
      task_id: doneId,
      handoff_summary: handoff(),
    });
    await ctx.manage("approve", doneId);

    const activeEpic = await ctx.service.callTool("create_epic", {
      title: "Active Epic",
      description: "Has open work.",
    });
    const activeTasks = await ctx.service.callTool("create_tasks", {
      epic_id: activeEpic.epic.id,
      tasks: [plan("open-1"), plan("open-2")],
    });
    const open1 = activeTasks.created[0]?.task_id ?? "";
    const open2 = activeTasks.created[1]?.task_id ?? "";
    await ctx.manage("approve_plan", open1);

    const defaultBoard = await ctx.service.callTool("get_project_board", {});
    expect(defaultBoard.repos).toEqual([]);
    expect(defaultBoard.personas).toEqual([]);
    expect(defaultBoard.done_epic_count).toBe(1);
    expect(defaultBoard.epics.map((e) => e.id)).toEqual([activeEpic.epic.id]);
    const openTaskRow = defaultBoard.tasks.find((t) => t.id === open1);
    expect(openTaskRow).toBeDefined();
    expect(openTaskRow).not.toHaveProperty("blocker_reason");
    expect(openTaskRow).not.toHaveProperty("locked_by_repo");
    expect(openTaskRow).not.toHaveProperty("is_stale");
    expect(openTaskRow).not.toHaveProperty("revision_count");
    expect(openTaskRow).not.toHaveProperty("depends_on");
    expect(openTaskRow?.is_ready).toBe(true);

    const draftOnlyBoard = await ctx.service.callTool("get_project_board", { status: ["DRAFT"] });
    expect(draftOnlyBoard.epics.map((e) => e.id)).toEqual([activeEpic.epic.id]);
    expect(draftOnlyBoard.tasks.map((t) => t.id)).toEqual([open2]);

    const withDoneBoard = await ctx.service.callTool("get_project_board", {
      include_done_epics: true,
    });
    expect(withDoneBoard.done_epic_count).toBeUndefined();
    expect(withDoneBoard.epics.map((e) => e.id).sort()).toEqual(
      [doneEpic.epic.id, activeEpic.epic.id].sort(),
    );

    const targetedDoneBoard = await ctx.service.callTool("get_project_board", { task_id: doneId });
    expect(targetedDoneBoard.epics.map((e) => e.id)).toEqual([doneEpic.epic.id]);
    expect(targetedDoneBoard.tasks.map((t) => t.id)).toEqual([doneId]);
  });

  it("omits repeated options on session_brief unless verbose and reports done_epics_unarchived_count", async () => {
    const doneEpic = await ctx.service.callTool("create_epic", {
      title: "Unarchived Done Epic",
      description: "Ready to archive.",
    });
    const doneCreated = await ctx.service.callTool("create_tasks", {
      epic_id: doneEpic.epic.id,
      tasks: [plan("d1")],
    });
    const doneId = doneCreated.created[0]?.task_id ?? "";
    await ctx.manage("approve_plan", doneId);
    const doneClaim = await ctx.service.callTool("claim_task", { task_id: doneId });
    await ctx.service.callTool("complete_handoff", {
      lease_id: doneClaim.lease_id,
      task_id: doneId,
      handoff_summary: handoff(),
    });
    await ctx.manage("approve", doneId);

    const { id } = await ctx.draft([plan("pending-plan")]);
    const compactBrief = await ctx.service.callTool("session_brief", {});
    expect(compactBrief.done_epics_unarchived_count).toBe(1);
    const compactCard = compactBrief.pending_approvals.find(
      (c) => c.task_id === id("pending-plan"),
    );
    expect(compactCard?.approval_snapshot).toMatch(/^[a-f0-9]{64}$/);
    expect(compactCard?.options).toBeUndefined();

    const verboseBrief = await ctx.service.callTool("session_brief", { verbose: true });
    const verboseCard = verboseBrief.pending_approvals.find(
      (c) => c.task_id === id("pending-plan"),
    );
    expect(verboseCard?.options).toHaveLength(3);
  });

  it("filters get_project_context by sections[], shortens epic_summary, and omits empty arrays when compact", async () => {
    const epic = await ctx.service.callTool("create_epic", {
      title: "Long Summary Epic",
      description: "x".repeat(700),
    });
    const created = await ctx.service.callTool("create_tasks", {
      epic_id: epic.epic.id,
      tasks: [plan("ctx-task")],
    });
    const taskId = created.created[0]?.task_id ?? "";
    await ctx.manage("approve_plan", taskId);
    const claimed = await ctx.service.callTool("claim_task", { task_id: taskId });

    const compactCtx = await ctx.service.callTool("get_project_context", {
      lease_id: claimed.lease_id,
    });
    expect(compactCtx.epic_summary?.length ?? 0).toBeLessThanOrEqual(400);
    expect(compactCtx.workspace_roots).toBeUndefined();
    expect(compactCtx.recent_handoffs).toBeUndefined();

    const scopedCtx = await ctx.service.callTool("get_project_context", {
      lease_id: claimed.lease_id,
      sections: ["project", "epic_summary"],
    });
    expect(scopedCtx.project?.repo_name).toBe("be");
    expect(scopedCtx.epic_summary).toBeDefined();
    expect(scopedCtx.directives).toBeUndefined();
    expect(scopedCtx.skills).toBeUndefined();
    expect(scopedCtx.documents).toBeUndefined();
  });

  it("keeps dependency_handoffs accessible on claim_task when predecessor epic is archived and searches epic_summary_fts by default", async () => {
    const prevEpic = await ctx.service.callTool("create_epic", {
      title: "Archived Auth Foundation",
      description: "Built JWT auth and key rotation.",
    });
    const prevCreated = await ctx.service.callTool("create_tasks", {
      epic_id: prevEpic.epic.id,
      tasks: [plan("auth-base")],
    });
    const prevId = prevCreated.created[0]?.task_id ?? "";
    await ctx.manage("approve_plan", prevId);
    const prevClaim = await ctx.service.callTool("claim_task", { task_id: prevId });
    await ctx.service.callTool("complete_handoff", {
      lease_id: prevClaim.lease_id,
      task_id: prevId,
      handoff_summary: handoff({
        key_decisions: ["Use RS256 rotation"],
        notes_for_next_agent: "Auth foundation ready",
      }),
    });
    await ctx.manage("approve", prevId);
    await ctx.service.archiveEpic(prevEpic.epic.id);

    const nextEpic = await ctx.service.callTool("create_epic", {
      title: "Downstream Consumer",
      description: "Consumes archived auth.",
    });
    const nextCreated = await ctx.service.callTool("create_tasks", {
      epic_id: nextEpic.epic.id,
      tasks: [plan("consumer", { depends_on: [prevId] })],
    });
    const nextId = nextCreated.created[0]?.task_id ?? "";
    await ctx.manage("approve_plan", nextId);

    const claim = await ctx.service.callTool("claim_task", {
      task_id: nextId,
      include_context: true,
    });
    expect(claim.dependencies).toMatchObject([
      {
        task_id: prevId,
        compact_handoff: {
          key_decisions: ["Use RS256 rotation"],
          notes_for_next_agent: "Auth foundation ready",
        },
      },
    ]);
    expect(claim.context_pack?.epic_summary).toContain("Downstream Consumer");

    const search = await ctx.service.callTool("search_context", { query: "RS256" });
    expect(search.hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "epic_summary",
          ref: prevEpic.epic.id,
        }),
      ]),
    );
  });
});
