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
    await ctx.service.callTool("manage_task", {
      action: "start",
      task_id: doneId,
    });
    await ctx.service.callTool("manage_task", {
      action: "record",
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
    await ctx.service.callTool("manage_task", {
      action: "start",
      task_id: doneId,
    });
    await ctx.service.callTool("manage_task", {
      action: "record",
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

  it("groups pending approvals by epic with DRAFT/NEEDS_REVIEW counts and handoff essentials", async () => {
    const epicIds: string[] = [];
    const reviewIds: string[] = [];
    for (const name of ["alpha", "beta"]) {
      const epic = await ctx.service.callTool("create_epic", { title: `Epic ${name}` });
      epicIds.push(epic.epic.id);
      const created = await ctx.service.callTool("create_tasks", {
        epic_id: epic.epic.id,
        tasks: [plan(`${name}-one`), plan(`${name}-two`), plan(`${name}-tri`)],
      });
      const first = created.created[0]?.task_id ?? "";
      reviewIds.push(first);
      await ctx.manage("approve_plan", first);
      await ctx.service.callTool("manage_task", { action: "start", task_id: first });
      await ctx.service.callTool("manage_task", {
        action: "record",
        task_id: first,
        handoff_summary: handoff({
          files_modified: ["a.ts", "b.ts", "c.ts"],
          notes_for_next_agent: `token ghp_${"a".repeat(36)} ${"long note ".repeat(30)}`,
        }),
      });
    }
    const brief = await ctx.service.callTool("session_brief", {});
    expect(brief.pending_approvals_total).toBe(6);
    expect(brief.approvals_by_epic).toEqual([
      { epic_id: epicIds[0], epic_title: "Epic alpha", draft: 2, needs_review: 1 },
      { epic_id: epicIds[1], epic_title: "Epic beta", draft: 2, needs_review: 1 },
    ]);
    expect(brief.pending_approvals.map((c) => c.epic_id)).toEqual([
      epicIds[0],
      epicIds[0],
      epicIds[0],
      epicIds[1],
      epicIds[1],
      epicIds[1],
    ]);
    const review = brief.pending_approvals.find((c) => c.task_id === reviewIds[0]);
    expect(review?.status).toBe("NEEDS_REVIEW");
    expect(review?.branch).toBe("feat/local");
    expect(review?.commit).toMatch(/^[a-f0-9]{7,64}$/);
    expect(review?.verify_command).toBe("pnpm test: 5 passed, 0 failed");
    expect(review?.files_modified_count).toBe(3);
    expect(review?.notes_excerpt?.length).toBeLessThanOrEqual(80);
    expect(review?.notes_excerpt).not.toContain("ghp_");
    const draftCard = brief.pending_approvals.find((c) => c.status === "DRAFT");
    expect(draftCard).not.toHaveProperty("files_modified_count");
    expect(draftCard).not.toHaveProperty("notes_excerpt");
    expect(JSON.stringify(brief)).not.toMatch(/catenext approve/);
  });

  it("keeps the display cap (5 DRAFT cards) while per-epic counts cover every pending task", async () => {
    const epic = await ctx.service.callTool("create_epic", { title: "Big Epic" });
    const refs = Array.from({ length: 13 }, (_, i) => `cap-${String.fromCharCode(97 + i)}`);
    await ctx.service.callTool("create_tasks", {
      epic_id: epic.epic.id,
      tasks: refs.map((ref) => plan(ref)),
    });
    const brief = await ctx.service.callTool("session_brief", {});
    expect(brief.pending_approvals).toHaveLength(5);
    expect(brief.pending_approvals_total).toBe(13);
    expect(brief.approvals_by_epic).toEqual([
      { epic_id: epic.epic.id, epic_title: "Big Epic", draft: 13, needs_review: 0 },
    ]);
  });

  it("caps mixed pending cards at 10 (5 DRAFT + 5 NEEDS_REVIEW) while totals and per-epic counts cover all", async () => {
    // alpha: 4 DRAFT + 3 NEEDS_REVIEW; beta: 4 DRAFT + 4 NEEDS_REVIEW -> 8 DRAFT + 7 NEEDS_REVIEW.
    const layout = [
      { name: "alpha", draft: 4, review: 3 },
      { name: "beta", draft: 4, review: 4 },
    ];
    const epicIds: string[] = [];
    const reviewIds = new Set<string>();
    for (const { name, draft, review } of layout) {
      const epic = await ctx.service.callTool("create_epic", { title: `Mixed ${name}` });
      epicIds.push(epic.epic.id);
      const refs = Array.from({ length: review + draft }, (_, i) => `${name}-${i}`);
      const created = await ctx.service.callTool("create_tasks", {
        epic_id: epic.epic.id,
        tasks: refs.map((ref) => plan(ref)),
      });
      for (const row of created.created.slice(0, review)) {
        const taskId = row.task_id;
        reviewIds.add(taskId);
        await ctx.manage("approve_plan", taskId);
        await ctx.service.callTool("manage_task", {
          action: "start",
          task_id: taskId,
        });
        await ctx.service.callTool("manage_task", {
          action: "record",
          task_id: taskId,
          handoff_summary: handoff({
            files_modified: ["a.ts", "b.ts"],
            notes_for_next_agent: `token ghp_${"c".repeat(36)} ${"long note ".repeat(30)}`,
          }),
        });
      }
    }
    const brief = await ctx.service.callTool("session_brief", {});
    expect(brief.pending_approvals_total).toBe(15);
    expect(brief.pending_approvals).toHaveLength(10);
    expect(brief.pending_approvals.filter((c) => c.status === "DRAFT")).toHaveLength(5);
    expect(brief.pending_approvals.filter((c) => c.status === "NEEDS_REVIEW")).toHaveLength(5);
    expect(brief.approvals_by_epic).toEqual([
      { epic_id: epicIds[0], epic_title: "Mixed alpha", draft: 4, needs_review: 3 },
      { epic_id: epicIds[1], epic_title: "Mixed beta", draft: 4, needs_review: 4 },
    ]);
    // Grouped by epic, DRAFT before NEEDS_REVIEW inside each epic.
    expect(brief.pending_approvals.map((c) => [c.epic_id, c.status])).toEqual([
      ...Array.from({ length: 4 }, () => [epicIds[0], "DRAFT"]),
      ...Array.from({ length: 3 }, () => [epicIds[0], "NEEDS_REVIEW"]),
      [epicIds[1], "DRAFT"],
      [epicIds[1], "NEEDS_REVIEW"],
      [epicIds[1], "NEEDS_REVIEW"],
    ]);
    for (const card of brief.pending_approvals) {
      if (card.status === "NEEDS_REVIEW") {
        expect(reviewIds.has(card.task_id)).toBe(true);
        expect(card.files_modified_count).toBe(2);
        expect(card.notes_excerpt?.length).toBeLessThanOrEqual(80);
        expect(card.notes_excerpt).not.toContain("ghp_");
      } else {
        expect(card).not.toHaveProperty("files_modified_count");
        expect(card).not.toHaveProperty("notes_excerpt");
      }
    }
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
    await ctx.service.callTool("manage_task", { action: "start", task_id: taskId });

    const compactCtx = await ctx.service.callTool("get_project_context", {
      task_id: taskId,
    });
    expect(compactCtx.epic_summary?.length ?? 0).toBeLessThanOrEqual(400);
    expect(compactCtx.workspace_roots).toBeUndefined();
    expect(compactCtx.recent_handoffs).toBeUndefined();

    const scopedCtx = await ctx.service.callTool("get_project_context", {
      task_id: taskId,
      sections: ["project", "epic_summary"],
    });
    expect(scopedCtx.project?.repo_name).toBe("be");
    expect(scopedCtx.epic_summary).toBeDefined();
    expect(scopedCtx.directives).toBeUndefined();
    expect(scopedCtx.skills).toBeUndefined();
    expect(scopedCtx.documents).toBeUndefined();
  });

  it("keeps dependency handoffs accessible via get_project_context when predecessor epic is archived and searches epic_summary_fts by default", async () => {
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
    await ctx.service.callTool("manage_task", { action: "start", task_id: prevId });
    await ctx.service.callTool("manage_task", {
      action: "record",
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

    await ctx.service.callTool("manage_task", { action: "start", task_id: nextId });
    const claim = await ctx.service.callTool("get_project_context", { task_id: nextId });
    expect(claim.recent_handoffs).toMatchObject([
      {
        task_id: prevId,
        compact_handoff: {
          key_decisions: ["Use RS256 rotation"],
          notes_for_next_agent: "Auth foundation ready",
        },
      },
    ]);
    expect(claim.epic_summary).toContain("Downstream Consumer");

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

  it("keeps search_context snippets <= 280 chars around deep matches and the payload within budget", async () => {
    const filler = (seed: string, n: number) =>
      Array.from({ length: n }, (_, i) => `${seed}${i}`).join(" ");
    for (let i = 0; i < 8; i++) {
      await ctx.service.callTool("save_document", {
        slug: `long-doc-${i}`,
        title: `Long Doc ${i}`,
        kind: "other",
        content: `# Long Doc ${i}\n\n${filler("alpha", 300)} keyrotation lives here ${filler("omega", 300)}`,
      });
    }
    const search = await ctx.service.callTool("search_context", {
      query: "keyrotation",
      sources: ["document"],
    });
    expect(search.hits).toHaveLength(8);
    for (const hit of search.hits) {
      // Hard cap: any leading/trailing "…" counts toward the 280 chars.
      expect(hit.snippet.length).toBeLessThanOrEqual(280);
      expect(hit.snippet).toContain("keyrotation");
    }
    // 8 hits used to carry up to 800-char snippets (~1,600+ tokens); keep well under 1,000 tokens.
    const payloadChars = JSON.stringify(search).length;
    expect(payloadChars).toBeLessThanOrEqual(3_600);
  });
});
