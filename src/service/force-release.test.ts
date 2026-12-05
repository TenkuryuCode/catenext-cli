import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_LEASE_MS, ManageTaskOutput } from "@catenext/shared";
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

async function claimedWorktree(ref: string, worktreePath?: string) {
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

describe("manage_task force_release", () => {
  it("releases an active (non-stale) worktree lease -> TODO, records force_release event, invalidates old token", async () => {
    vi.spyOn(Date, "now").mockReturnValue(start);
    const dir = await mkdtemp(join(tmpdir(), "catenext-force-live-"));
    try {
      const { mono, taskId, sessionId, claim } = await claimedWorktree("active", dir);
      const brief = await mono.callTool("session_brief", {});
      expect(brief.stale_lease_task_ids).toBeUndefined();
      const expected = expiryOf(brief, taskId);
      expect(expected).toBeDefined();

      const out = await mono.callTool("manage_task", {
        action: "force_release",
        task_id: taskId,
        expected_lease_expires_at: expected,
      });
      expect(ManageTaskOutput.safeParse(out).success).toBe(true);
      expect(out).toMatchObject({ task_id: taskId, status: "TODO" });
      expect(JSON.stringify(out)).not.toContain(claim.lease_id);
      expect(JSON.stringify(out)).not.toContain("sha256.");

      const [event] = await mono.readTaskEvents({ taskId, event: "force_release" });
      expect(event).toMatchObject({
        actor: "human",
        note: expect.stringContaining("force release"),
        detail: {
          from: "IN_PROGRESS",
          to: "TODO",
          repo: "be",
          forced: true,
          lease_alias: null,
          lease_expires_at: expected,
          session_id: sessionId,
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("releases an active non-worktree (plain/inplace) lease exposed via session_brief", async () => {
    vi.spyOn(Date, "now").mockReturnValue(start);
    const { id } = await ctx.draft([plan("plain")]);
    await ctx.manage("approve_plan", id("plain"));
    const claim = await ctx.service.callTool("claim_task", { task_id: id("plain") });

    const brief = await ctx.service.callTool("session_brief", {});
    const line = brief.lines.find((l) => l.kind === "worktree" && l.task_id === id("plain"));
    expect(line).toMatchObject({
      lease_state: "active",
      lease_expires_at: claim.lease_expires_at,
    });

    const out = await ctx.service.callTool("manage_task", {
      action: "force_release",
      task_id: id("plain"),
      expected_lease_expires_at: line?.lease_expires_at,
    });
    expect(ManageTaskOutput.safeParse(out).success).toBe(true);
    expect(out).toMatchObject({ status: "TODO" });

    const [event] = await ctx.service.readTaskEvents({
      taskId: id("plain"),
      event: "force_release",
    });
    expect(event?.detail).toMatchObject({
      from: "IN_PROGRESS",
      to: "TODO",
      forced: true,
      session_id: null,
    });
  });

  it("transitions previously handed-off task back to REVISION_REQUESTED", async () => {
    vi.spyOn(Date, "now").mockReturnValue(start);
    const { mono, taskId, claim } = await claimedWorktree("rev");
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

    const expected = expiryOf(await mono.callTool("session_brief", {}), taskId);
    const out = await mono.callTool("manage_task", {
      action: "force_release",
      task_id: taskId,
      expected_lease_expires_at: expected,
    });
    expect(ManageTaskOutput.safeParse(out).success).toBe(true);
    expect(out).toMatchObject({ status: "REVISION_REQUESTED" });

    const [event] = await mono.readTaskEvents({ taskId, event: "force_release" });
    expect(event?.detail).toMatchObject({ to: "REVISION_REQUESTED", forced: true });
  });

  it("also allows force_release on an expired lease and keeps released_lease schema-valid", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { mono, taskId } = await claimedWorktree("exp");
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const expected = expiryOf(await mono.callTool("session_brief", {}), taskId);
    const out = await mono.callTool("manage_task", {
      action: "force_release",
      task_id: taskId,
      expected_lease_expires_at: expected,
    });
    expect(ManageTaskOutput.safeParse(out).success).toBe(true);
    expect(out).toMatchObject({
      status: "TODO",
      released_lease: { stale_reasons: ["lease_expired"], lease_expires_at: expected },
    });
  });

  it("rejects when expected_lease_expires_at mismatches or lease was renewed (lease_changed)", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { mono, taskId, claim } = await claimedWorktree("race");
    const staleExpected = expiryOf(await mono.callTool("session_brief", {}), taskId);
    await expect(
      mono.callTool("manage_task", {
        action: "force_release",
        task_id: taskId,
        expected_lease_expires_at: new Date(start + 1000).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "lease_changed" });

    clock.mockReturnValue(start + 5 * 60 * 1000);
    await mono.callTool("get_ready_tasks", { lease_id: claim.lease_id });
    await expect(
      mono.callTool("manage_task", {
        action: "force_release",
        task_id: taskId,
        expected_lease_expires_at: staleExpected,
      }),
    ).rejects.toMatchObject({ code: "lease_changed" });
  });

  it("rejects TODO/NEEDS_REVIEW without active lease (no_active_lease) and missing task/expiry", async () => {
    vi.spyOn(Date, "now").mockReturnValue(start);
    const { id } = await ctx.draft([plan("todo"), plan("rv"), plan("noexp")]);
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
        ctx.manage("force_release", id(ref), {
          expected_lease_expires_at: new Date(start).toISOString(),
        }),
      ).rejects.toMatchObject({ code: "no_active_lease" });
    }
    await expect(
      ctx.manage("force_release", randomUUID(), {
        expected_lease_expires_at: new Date(start).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(ctx.manage("force_release", id("noexp"))).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("blocks worker/reviewer agent with force_release_forbidden while allowing orchestrator", async () => {
    const { buildMcpToolCatalog } = await import("../mcp/catalog.js");
    const orchestrator = buildMcpToolCatalog("orchestrator").find((t) => t.name === "manage_task");
    expect(JSON.stringify(orchestrator?.inputSchema)).toContain("force_release");

    vi.spyOn(Date, "now").mockReturnValue(start);
    const { taskId } = await claimedWorktree("forbid");
    const agent = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" }, "agent");
    const input = {
      action: "force_release",
      task_id: taskId,
      expected_lease_expires_at: new Date(start + LOCK_LEASE_MS).toISOString(),
    };
    for (const role of ["worker", "reviewer"]) {
      process.env.CATENEXT_MCP_ROLE = role;
      await expect(agent.callTool("manage_task", input)).rejects.toMatchObject({
        code: "force_release_forbidden",
      });
    }
    process.env.CATENEXT_MCP_ROLE = "orchestrator";
    await expect(agent.callTool("manage_task", input)).resolves.toMatchObject({ status: "TODO" });
  });
});
