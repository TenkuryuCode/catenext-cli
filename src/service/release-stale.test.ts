import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_LEASE_MS } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalService } from "./index.js";
import { createServiceContext, handoff, plan, start } from "./test-helpers.js";

const ctx = createServiceContext();
const savedRole = process.env.CATENEXT_MCP_ROLE;
beforeEach(() => ctx.setup());
afterEach(async () => {
  if (savedRole === undefined) delete process.env.CATENEXT_MCP_ROLE;
  else process.env.CATENEXT_MCP_ROLE = savedRole;
  await ctx.teardown();
});

/** Claim `ref` in a monorepo service with a recorded absolute worktree path. */
async function claimed(ref: string, worktreePath?: string) {
  const mono = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
  const { id } = await ctx.draft([plan(ref)], mono);
  await ctx.manage("approve_plan", id(ref), {}, mono);
  const sessionId = randomUUID();
  const claim = await mono.callTool("claim_task", {
    task_id: id(ref),
    worktree: {
      session_id: sessionId,
      branch: `feat/${ref}`,
      ...(worktreePath ? { worktree_path: worktreePath } : {}),
    },
  });
  return { mono, taskId: id(ref), sessionId, claim };
}

function expiryOf(brief: Awaited<ReturnType<LocalService["callTool"]>>, taskId: string) {
  const lines = (brief as { lines: Array<{ task_id?: string; lease_expires_at?: string }> }).lines;
  return lines.find((l) => l.task_id === taskId && l.lease_expires_at)?.lease_expires_at;
}

describe("manage_task release_stale", () => {
  it("A1: lease kedaluwarsa -> TODO, event release_stale, token lama not_lock_holder", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { mono, taskId, claim } = await claimed("exp");
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const brief = await mono.callTool("session_brief", {});
    const expected = expiryOf(brief, taskId);
    expect(expected).toBeDefined();
    const out = await mono.callTool("manage_task", {
      action: "release_stale",
      task_id: taskId,
      expected_lease_expires_at: expected,
    });
    expect(out).toMatchObject({
      status: "TODO",
      released_lease: { stale_reasons: ["lease_expired"], lease_expires_at: expected },
    });
    expect(JSON.stringify(out)).not.toContain(claim.lease_id);
    expect(JSON.stringify(out)).not.toContain("sha256.");
    const [event] = await mono.readTaskEvents({ taskId, event: "release_stale" });
    expect(event).toMatchObject({
      actor: "human",
      note: expect.stringContaining("stale lease"),
      detail: {
        from: "IN_PROGRESS",
        to: "TODO",
        stale_reasons: ["lease_expired"],
        lease_expires_at: expected,
        worktree_path_missing: false,
      },
    });
    await expect(
      mono.callTool("release_task", { task_id: taskId, lease_id: claim.lease_id }),
    ).rejects.toMatchObject({ code: "not_lock_holder" });
    await expect(
      mono.callTool("complete_handoff", {
        task_id: taskId,
        lease_id: claim.lease_id,
        handoff_summary: handoff(),
      }),
    ).rejects.toMatchObject({ code: "not_lock_holder" });
  });

  it("A2: worktree path hilang pada lease aktif -> dilepas", async () => {
    vi.spyOn(Date, "now").mockReturnValue(start);
    const gone = join(ctx.root, `gone-${randomUUID()}`);
    const { mono, taskId } = await claimed("gone", gone);
    const brief = await mono.callTool("session_brief", {});
    expect(brief.stale_lease_task_ids).toEqual([taskId]);
    const line = brief.lines.find((l) => l.kind === "worktree" && l.task_id === taskId);
    expect(line).toMatchObject({ lease_state: "worktree_missing" });
    expect(line?.text).toContain("STALE(worktree_missing)");
    expect(line?.text).toContain("expires=");
    const out = await mono.callTool("manage_task", {
      action: "release_stale",
      task_id: taskId,
      expected_lease_expires_at: line?.lease_expires_at,
    });
    expect(out).toMatchObject({
      status: "TODO",
      released_lease: { stale_reasons: ["worktree_missing"] },
    });
    const [event] = await mono.readTaskEvents({ taskId, event: "release_stale" });
    expect(event?.detail).toMatchObject({ worktree_path_missing: true });
    expect(JSON.stringify(event?.detail)).not.toContain(gone);
  });

  it("A3: lease hidup dengan worktree ada -> lease_not_stale", async () => {
    vi.spyOn(Date, "now").mockReturnValue(start);
    const dir = await mkdtemp(join(tmpdir(), "catenext-live-"));
    try {
      const { mono, taskId } = await claimed("live", dir);
      const brief = await mono.callTool("session_brief", {});
      expect(brief.stale_lease_task_ids).toBeUndefined();
      const expected = expiryOf(brief, taskId);
      await expect(
        mono.callTool("manage_task", {
          action: "release_stale",
          task_id: taskId,
          expected_lease_expires_at: expected,
        }),
      ).rejects.toMatchObject({
        code: "lease_not_stale",
        details: { lease_expires_at: expected, worktree_path_recorded: true },
      });
      const board = await mono.callTool("get_project_board", {});
      expect(board.tasks.find((t) => t.id === taskId)?.status).toBe("IN_PROGRESS");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("A4: expiry salah atau lease diperpanjang -> lease_changed", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { mono, taskId, claim } = await claimed("renew");
    const stale = expiryOf(await mono.callTool("session_brief", {}), taskId);
    await expect(
      mono.callTool("manage_task", {
        action: "release_stale",
        task_id: taskId,
        expected_lease_expires_at: new Date(start + 1000).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "lease_changed" });
    // Renewal (liveness proof) moves expiresAt; the previously read value must now fail.
    clock.mockReturnValue(start + 10 * 60 * 1000);
    await mono.callTool("get_ready_tasks", { lease_id: claim.lease_id });
    await expect(
      mono.callTool("manage_task", {
        action: "release_stale",
        task_id: taskId,
        expected_lease_expires_at: stale,
      }),
    ).rejects.toMatchObject({ code: "lease_changed" });
  });

  it("A5: ada handoff -> REVISION_REQUESTED", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { mono, taskId, claim } = await claimed("rev");
    await mono.callTool("complete_handoff", {
      task_id: taskId,
      lease_id: claim.lease_id,
      handoff_summary: handoff({ git_branch: "feat/rev" }),
    });
    await ctx.manage("request_revision", taskId, { feedback: "Perbaiki dulu ya." }, mono);
    await mono.callTool("claim_task", {
      task_id: taskId,
      worktree: { session_id: randomUUID(), branch: "feat/rev" },
    });
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const expected = expiryOf(await mono.callTool("session_brief", {}), taskId);
    await expect(
      mono.callTool("manage_task", {
        action: "release_stale",
        task_id: taskId,
        expected_lease_expires_at: expected,
      }),
    ).resolves.toMatchObject({ status: "REVISION_REQUESTED" });
    const [event] = await mono.readTaskEvents({ taskId, event: "release_stale" });
    expect(event?.detail).toMatchObject({ to: "REVISION_REQUESTED" });
  });

  it("A6: worker/reviewer agent -> release_stale_forbidden; tidak ada di daftar tool", async () => {
    const { buildMcpToolCatalog } = await import("../mcp/catalog.js");
    for (const role of ["worker", "reviewer"] as const) {
      expect(buildMcpToolCatalog(role).map((t) => t.name)).not.toContain("manage_task");
    }
    const orchestrator = buildMcpToolCatalog("orchestrator").find((t) => t.name === "manage_task");
    expect(JSON.stringify(orchestrator?.inputSchema)).toContain("release_stale");
    expect(JSON.stringify(orchestrator?.inputSchema)).not.toContain('"approve"');

    vi.spyOn(Date, "now").mockReturnValue(start + 0);
    const { taskId } = await claimed("forbid", join(ctx.root, "nope"));
    const agent = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" }, "agent");
    const input = {
      action: "release_stale",
      task_id: taskId,
      expected_lease_expires_at: new Date(start + LOCK_LEASE_MS).toISOString(),
    };
    for (const role of ["worker", "reviewer"]) {
      process.env.CATENEXT_MCP_ROLE = role;
      await expect(agent.callTool("manage_task", input)).rejects.toMatchObject({
        code: "release_stale_forbidden",
      });
    }
    // Orchestrator agent passes the role gate (reaches lease checks; expiry matches the lease).
    process.env.CATENEXT_MCP_ROLE = "orchestrator";
    await expect(agent.callTool("manage_task", input)).resolves.toMatchObject({ status: "TODO" });
  });

  it("A7: TODO/NEEDS_REVIEW tanpa lease -> no_active_lease", async () => {
    vi.spyOn(Date, "now").mockReturnValue(start);
    const { id } = await ctx.draft([plan("todo"), plan("rv")]);
    await ctx.manage("approve_plan", id("todo"));
    await ctx.manage("approve_plan", id("rv"));
    const claim = await ctx.service.callTool("claim_task", { task_id: id("rv") });
    await ctx.service.callTool("complete_handoff", {
      task_id: id("rv"),
      lease_id: claim.lease_id,
      handoff_summary: handoff(),
    });
    for (const ref of ["todo", "rv"]) {
      await expect(
        ctx.manage("release_stale", id(ref), {
          expected_lease_expires_at: new Date(start).toISOString(),
        }),
      ).rejects.toMatchObject({ code: "no_active_lease" });
    }
  });

  it("A8: task tidak ada -> not_found", async () => {
    await expect(
      ctx.manage("release_stale", randomUUID(), {
        expected_lease_expires_at: new Date(start).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("A9: tanpa expected_lease_expires_at -> invalid_input", async () => {
    const { id } = await ctx.draft([plan("noexp")]);
    await expect(ctx.manage("release_stale", id("noexp"))).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("A12: brief menandai lease kedaluwarsa dan menambah baris ask", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { mono, taskId } = await claimed("brief");
    const fresh = await mono.callTool("session_brief", {});
    expect(fresh.lines.find((l) => l.task_id === taskId && l.kind === "worktree")).toMatchObject({
      lease_state: "active",
    });
    expect(fresh.stale_lease_task_ids).toBeUndefined();
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const brief = await mono.callTool("session_brief", {});
    const line = brief.lines.find((l) => l.kind === "worktree" && l.task_id === taskId);
    expect(line).toMatchObject({ lease_state: "expired" });
    expect(line?.lease_expires_at).toBe(new Date(start + LOCK_LEASE_MS).toISOString());
    expect(line?.text).toMatch(/expires=\S+ · STALE\(expired\)$/);
    expect(brief.stale_lease_task_ids).toEqual([taskId]);
    expect(
      brief.lines.some(
        (l) =>
          l.kind === "ask" &&
          l.task_id === taskId &&
          l.text.includes("release_stale") &&
          l.text.includes(line?.lease_expires_at ?? "?"),
      ),
    ).toBe(true);
    expect(JSON.stringify(brief)).not.toContain("sha256.");
  });

  it("A13: ask stale lease menyamarkan alias yang menyerupai secret", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    // AgentAliasSchema is a lowercase slug (max 32 chars): use a 28-char fake ghp_ token.
    const secretAlias = `ghp_${"b".repeat(24)}`;
    const mono = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
    await mono.callTool("upsert_persona", { alias: secretAlias, role: "testing" });
    const { id } = await ctx.draft([plan("scrub")], mono);
    await ctx.manage("approve_plan", id("scrub"), {}, mono);
    await mono.callTool("claim_task", {
      task_id: id("scrub"),
      agent_alias: secretAlias,
      worktree: { session_id: randomUUID(), branch: "feat/scrub" },
    });
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const brief = await mono.callTool("session_brief", {});
    const ask = brief.lines.find(
      (l) => l.kind === "ask" && l.task_id === id("scrub") && l.text.includes("Stale lease"),
    );
    expect(ask).toBeDefined();
    expect(ask?.text).toContain("release_stale");
    expect(ask?.text).toContain("[REDACTED:github_token]");
    expect(ask?.text).not.toContain(secretAlias);
    expect(ask?.text).not.toContain("ghp_");
    expect(JSON.stringify(brief)).not.toContain(secretAlias);
  });
});
