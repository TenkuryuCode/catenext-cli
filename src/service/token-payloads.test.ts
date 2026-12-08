import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAIM_CONTEXT_PACK_MAX_BYTES } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexProjectGraph } from "../db/graph-index.js";
import { boundClaimContextPack } from "./claim-context.js";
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
      const claim = await ctx.service.callTool("claim_task", { task_id: first });
      await ctx.service.callTool("complete_handoff", {
        lease_id: claim.lease_id,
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
        const claim = await ctx.service.callTool("claim_task", { task_id: taskId });
        await ctx.service.callTool("complete_handoff", {
          lease_id: claim.lease_id,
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

  it("auto-includes context_pack by default, respects include_context=false, and handles compact=false with/without seeds", async () => {
    const epic = await ctx.service.callTool("create_epic", {
      title: "Auto Context Epic",
      description: "Verify default include_context behavior.",
    });
    const created = await ctx.service.callTool("create_tasks", {
      epic_id: epic.epic.id,
      tasks: [
        plan("default-compact"),
        plan("explicit-off", { scope_files: ["src/a.ts"] }),
        plan("full-no-seeds"),
        plan("full-with-scope", { scope_files: ["src/a.ts"] }),
      ],
    });
    const [tDefault, tOff, tFullNoSeeds, tFullWithScope] = created.created.map((c) => c.task_id);
    if (!tDefault || !tOff || !tFullNoSeeds || !tFullWithScope) {
      throw new Error("Expected created tasks");
    }
    for (const id of [tDefault, tOff, tFullNoSeeds, tFullWithScope]) {
      await ctx.manage("approve_plan", id);
    }

    const defaultClaim = await ctx.service.callTool("claim_task", { task_id: tDefault });
    expect(defaultClaim.context_pack?.epic_summary).toContain("Auto Context Epic");
    await ctx.service.callTool("release_task", {
      task_id: tDefault,
      lease_id: defaultClaim.lease_id,
    });

    const offClaim = await ctx.service.callTool("claim_task", {
      task_id: tOff,
      include_context: false,
    });
    expect(offClaim.context_pack).toBeUndefined();
    await ctx.service.callTool("release_task", { task_id: tOff, lease_id: offClaim.lease_id });

    const fullNoSeedsClaim = await ctx.service.callTool("claim_task", {
      task_id: tFullNoSeeds,
      compact: false,
    });
    expect(fullNoSeedsClaim.context_pack).toBeUndefined();
    await ctx.service.callTool("release_task", {
      task_id: tFullNoSeeds,
      lease_id: fullNoSeedsClaim.lease_id,
    });

    const fullWithScopeClaim = await ctx.service.callTool("claim_task", {
      task_id: tFullWithScope,
      compact: false,
    });
    expect(fullWithScopeClaim.context_pack?.epic_summary).toContain("Auto Context Epic");
  });

  it("derives fallback seeds from dependency handoffs + backticked symbols, populates doc_hints + impact_count, and uses worktree_path for graphRootDirs", async () => {
    await ctx.service.callTool("save_document", {
      slug: "architecture",
      title: "Architecture",
      kind: "architecture",
      content: [
        "# Architecture",
        "## Overview",
        "Core graph and claim context design.",
        "## Claim Context",
        "Resolves seeds, doc hints, and impact counts.",
      ].join("\n"),
    });
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/core.ts"),
      "export function buildClaimSeeds() { return 1; }\n",
    );
    await writeFile(
      join(ctx.root, "src/consumer.ts"),
      'import { buildClaimSeeds } from "./core.js";\nexport function runConsumer() { return buildClaimSeeds(); }\n',
    );
    await writeFile(
      join(ctx.root, "src/core.test.ts"),
      'import { buildClaimSeeds } from "./core.js";\nexport const ok = buildClaimSeeds();\n',
    );
    await indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

    const epic = await ctx.service.callTool("create_epic", {
      title: "Fallback Seeds Epic",
      description: "Covers fallback seeds, doc_hints, impact_count, and worktree graph root.",
    });
    const upstreamCreated = await ctx.service.callTool("create_tasks", {
      epic_id: epic.epic.id,
      tasks: [plan("upstream")],
    });
    const upstreamId = upstreamCreated.created[0]?.task_id ?? "";
    await ctx.manage("approve_plan", upstreamId);
    const upClaim = await ctx.service.callTool("claim_task", {
      task_id: upstreamId,
      include_context: false,
    });
    await ctx.service.callTool("complete_handoff", {
      lease_id: upClaim.lease_id,
      task_id: upstreamId,
      handoff_summary: handoff({ files_modified: ["src/consumer.ts"] }),
    });
    await ctx.manage("approve", upstreamId);

    const downstreamCreated = await ctx.service.callTool("create_tasks", {
      epic_id: epic.epic.id,
      tasks: [
        plan("downstream", {
          depends_on: [upstreamId],
          prompt_instruction: "Extend `buildClaimSeeds` and update consumer handling.",
          doc_refs: ["architecture#Claim Context", "missing-doc"],
        }),
      ],
    });
    const downstreamId = downstreamCreated.created[0]?.task_id ?? "";
    await ctx.manage("approve_plan", downstreamId);

    const worktreeDir = await mkdtemp(join(tmpdir(), "catenext-claim-wt-"));
    try {
      await mkdir(join(worktreeDir, "src"), { recursive: true });
      await writeFile(
        join(worktreeDir, "src/core.ts"),
        "export function buildClaimSeeds() { return 1; }\n",
      );
      await writeFile(
        join(worktreeDir, "src/consumer.ts"),
        'import { buildClaimSeeds } from "./core.js";\nexport function runConsumer() { return buildClaimSeeds(); }\n',
      );
      const future = new Date(Date.now() + 10_000);
      await utimes(join(worktreeDir, "src/core.ts"), future, future);
      await utimes(join(worktreeDir, "src/consumer.ts"), future, future);

      const claimed = await ctx.service.callTool("claim_task", {
        task_id: downstreamId,
        worktree: {
          session_id: randomUUID(),
          branch: "feat/downstream",
          worktree_path: worktreeDir,
        },
      });

      const pack = claimed.context_pack;
      expect(pack).toBeDefined();
      expect(pack?.doc_hints).toBeDefined();
      expect(pack?.doc_hints?.[0]).toMatchObject({
        slug: "architecture",
        section: "Claim Context",
      });
      expect(Buffer.byteLength(JSON.stringify(pack?.doc_hints), "utf8")).toBeLessThanOrEqual(400);

      expect(pack?.graph_slice?.map((f) => f.path)).toEqual(["src/consumer.ts", "src/core.ts"]);
      expect(pack?.graph_slice?.find((f) => f.path === "src/core.ts")?.impact_count).toBe(1);
      expect(pack?.graph_slice?.find((f) => f.path === "src/consumer.ts")?.impact_count).toBe(0);
      // Stale in worktree_path (future mtime) omits symbol_locations even though ctx.root is fresh.
      for (const file of pack?.graph_slice ?? []) {
        expect(file.symbol_locations).toBeUndefined();
      }
      expect(pack?.test_files).toEqual(["src/core.test.ts"]);
    } finally {
      await rm(worktreeDir, { recursive: true, force: true });
    }
  });

  it("boundClaimContextPack shrinks sync_board_excerpt (~400 chars) and epic_summary before dropping test_files, graph_slice, or symbol_locations", () => {
    const graphSlice = [
      {
        path: "src/core.ts",
        edges: [{ kind: "imports", from: "src/consumer.ts", to: "src/core.ts" }],
        symbols: ["buildClaimSeeds"],
        symbol_locations: [{ name: "buildClaimSeeds", line: 1 }],
        impact_count: 1,
      },
    ];
    const bounded = boundClaimContextPack({
      epic_summary: "E".repeat(240),
      sync_board_excerpt: "S".repeat(CLAIM_CONTEXT_PACK_MAX_BYTES + 200),
      graph_slice: graphSlice,
      test_files: ["src/core.test.ts"],
    });
    expect(bounded.truncated).toBe(true);
    expect(Array.from(bounded.sync_board_excerpt ?? "").length).toBeLessThanOrEqual(400);
    expect(bounded.graph_slice).toEqual(graphSlice);
    expect(bounded.test_files).toEqual(["src/core.test.ts"]);
    expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(
      CLAIM_CONTEXT_PACK_MAX_BYTES,
    );

    // When sync_board_excerpt (even shrunk) + epic_summary push a large graph_slice over budget,
    // narrative shrinks/drops before symbol_locations/test_files/graph_slice are lost.
    const bigGraph = [
      {
        path: "src/big.ts",
        edges: [],
        symbols: ["s".repeat(5400)],
        symbol_locations: [{ name: "bigSym", line: 12 }],
        impact_count: 2,
      },
    ];
    const boundedNarrative = boundClaimContextPack({
      epic_summary: "Epic detail ".repeat(20),
      sync_board_excerpt: "Board note ".repeat(70),
      graph_slice: bigGraph,
      test_files: ["src/big.test.ts"],
    });
    expect(boundedNarrative.truncated).toBe(true);
    expect(boundedNarrative.graph_slice).toEqual(bigGraph);
    expect(boundedNarrative.test_files).toEqual(["src/big.test.ts"]);
    expect(Buffer.byteLength(JSON.stringify(boundedNarrative), "utf8")).toBeLessThanOrEqual(
      CLAIM_CONTEXT_PACK_MAX_BYTES,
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
