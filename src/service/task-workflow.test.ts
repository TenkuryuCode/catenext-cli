import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { McpToolInput } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { slow } from "../test-helpers/slow.js";
import { createServiceContext, handoff, heads, plan, testSecret } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

const start = (task_id: string, extra: Record<string, unknown> = {}, local = ctx.service) =>
  local.callTool("manage_task", { action: "start", task_id, ...extra });
const record = (task_id: string, summary = handoff(), local = ctx.service) =>
  local.callTool("manage_task", { action: "record", task_id, handoff_summary: summary });

describe("LocalService orchestrator-recorded task lifecycle", () => {
  it("start delegates a ready task, record moves it to NEEDS_REVIEW, approve unlocks dependents", async () => {
    const { id } = await ctx.draft([
      plan("release-notes"),
      plan("follow-up", { depends_on: ["release-notes"] }),
    ]);
    const task_id = id("release-notes");
    await expect(start(task_id)).rejects.toMatchObject({ code: "task_not_startable" });
    await ctx.manage("approve_plan", task_id);
    await expect(record(task_id)).rejects.toMatchObject({ code: "invalid_transition" });
    expect(await start(task_id, { agent_alias: null })).toMatchObject({
      task_id,
      status: "IN_PROGRESS",
    });
    await expect(start(task_id)).rejects.toMatchObject({ code: "task_not_startable" });

    const complete = (file: string) => record(task_id, handoff({ files_modified: [file] }));
    await expect(complete("docs/Release\nNotes.md")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(complete("const x = 1")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(complete("docs/Release Notes.md")).resolves.toMatchObject({
      status: "NEEDS_REVIEW",
    });
    const events = await ctx.service.readTaskEvents({ taskId: task_id });
    expect(events.map((event) => event.event)).toEqual(
      expect.arrayContaining(["start", "handoff"]),
    );
    expect(events.find((event) => event.event === "handoff")?.detail).toMatchObject({
      recorded_by: "orchestrator",
    });

    await ctx.manage("approve_plan", id("follow-up"));
    await expect(start(id("follow-up"))).rejects.toMatchObject({ code: "dependencies_pending" });
    expect(await ctx.manage("approve", task_id)).toMatchObject({
      status: "DONE",
      unlocked_task_ids: [id("follow-up")],
    });
    await start(id("follow-up"));
    const context = await ctx.service.callTool("get_project_context", {
      task_id: id("follow-up"),
    });
    expect(context.recent_handoffs).toMatchObject([
      { task_id, compact_handoff: { files_modified: ["docs/Release Notes.md"] } },
    ]);
  });

  it("checks persona repos on start and scrubs recorded handoffs", async () => {
    const fe = await ctx.repo("fe");
    await ctx.service.callTool("upsert_persona", {
      alias: "bambang",
      role: "backend",
      repos: ["be"],
    });
    await fe.callTool("upsert_persona", { alias: "mira", role: "frontend", repos: ["fe"] });
    const { id } = await ctx.draft([
      plan("api", { persona: "bambang" }),
      plan("ui", { role: "frontend", depends_on: ["api"] }),
    ]);
    await ctx.manage("approve_plan", id("api"));
    await ctx.manage("approve_plan", id("ui"));
    await expect(start(id("ui"), { agent_alias: "mira" }, fe)).rejects.toMatchObject({
      code: "dependencies_pending",
    });
    await expect(start(id("api"), { agent_alias: "bambang" }, fe)).rejects.toMatchObject({
      code: "wrong_repo",
    });
    expect(await start(id("api"))).toMatchObject({ status: "IN_PROGRESS", persona: "bambang" });
    const summary = handoff({ notes_for_next_agent: `Key should not persist: ${testSecret}` });
    expect(await record(id("api"), summary)).toMatchObject({ status: "NEEDS_REVIEW" });
    await ctx.manage("approve", id("api"));
    expect(await start(id("ui"), { agent_alias: "mira" }, fe)).toMatchObject({
      status: "IN_PROGRESS",
    });
    const context = await fe.callTool("get_project_context", { task_id: id("ui") });
    expect(context.project_repos).toEqual(["be", "fe"]);
    expect(context.recent_handoffs).toMatchObject([
      {
        task_id: id("api"),
        compact_handoff: {
          notes_for_next_agent: "Key should not persist: [REDACTED:github_token]",
        },
      },
    ]);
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
    "keeps revision context through reset, block and unblock; marks started descendants stale",
    async () => {
      const { id } = await ctx.draft([
        plan("up"),
        plan("down", { depends_on: ["up"] }),
        plan("later", { depends_on: ["down"] }),
      ]);
      for (const ref of ["up", "down", "later"]) await ctx.manage("approve_plan", id(ref));
      for (const ref of ["up", "down"]) {
        await start(id(ref));
        await record(id(ref));
        await ctx.manage("approve", id(ref));
      }
      await start(id("later"));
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
      expect(await ctx.manage("reset", id("later"))).toMatchObject({ status: "TODO" });
      await expect(ctx.manage("reset", id("later"))).rejects.toMatchObject({
        code: "invalid_transition",
      });

      expect(await start(id("up"))).toMatchObject({ status: "IN_PROGRESS" });
      const upTask = (
        await ctx.service.callTool("get_project_board", { compact: false })
      ).tasks.find((task) => task.id === id("up"));
      expect(upTask).toMatchObject({ revision_count: 1, locked_by_repo: "be" });
      expect(await ctx.manage("reset", id("up"))).toMatchObject({
        status: "REVISION_REQUESTED",
      });

      await start(id("up"));
      await expect(ctx.manage("block", id("up"))).rejects.toMatchObject({
        code: "invalid_input",
      });
      await ctx.manage("block", id("up"), {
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
      expect(heads.current).toHaveLength(40);
    },
    slow(15_000),
  );

  it("sets epic_completed and epic_id only when the last remaining task in an epic is approved", async () => {
    const { epic, id } = await ctx.draft([plan("first"), plan("second"), plan("cancelled")]);
    // A second epic with an incomplete task must not block completion of the first epic.
    await ctx.draft([plan("other-epic-task")]);

    await ctx.service.cancelTask(id("cancelled"));
    await ctx.manage("approve_plan", id("first"));
    await ctx.manage("approve_plan", id("second"));

    await start(id("first"));
    await record(id("first"));
    const firstApproved = await ctx.manage("approve", id("first"));
    expect(firstApproved.status).toBe("DONE");
    expect("epic_completed" in firstApproved).toBe(false);
    expect("epic_id" in firstApproved).toBe(false);

    await start(id("second"));
    await record(id("second"));
    const secondApproved = await ctx.manage("approve", id("second"));
    expect(secondApproved).toMatchObject({
      status: "DONE",
      epic_completed: true,
      epic_id: epic.id,
    });
  });

  it("rejects updateTask, cancelTask, and setTaskDependencies on archived tasks with already_archived", async () => {
    const { epic, id } = await ctx.draft([plan("a"), plan("b")]);
    for (const ref of ["a", "b"]) {
      await ctx.manage("approve_plan", id(ref));
      await start(id(ref));
      await record(id(ref));
      await ctx.manage("approve", id(ref));
    }
    await ctx.service.archiveEpic(epic.id);

    await expect(ctx.service.updateTask(id("a"), { title: "Renamed" })).rejects.toMatchObject({
      code: "already_archived",
    });
    await expect(ctx.service.cancelTask(id("a"))).rejects.toMatchObject({
      code: "already_archived",
    });
    await expect(
      ctx.service.setTaskDependencies(id("b"), { depends_on: [id("a")] }),
    ).rejects.toMatchObject({
      code: "already_archived",
    });
  });
});
