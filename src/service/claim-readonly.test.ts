import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalService } from "./index.js";
import { createServiceContext, handoff, plan } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

async function setup(layout?: "monorepo") {
  const svc = layout ? new LocalService(ctx.root, { ...ctx.config, layout }) : ctx.service;
  await svc.callTool("upsert_persona", { alias: "dev", role: "backend", repos: ["be"] });
  await svc.callTool("upsert_persona", { alias: "rev", role: "reviewer", repos: ["be"] });
  await svc.callTool("upsert_persona", { alias: "rev2", role: "reviewer", repos: ["be"] });
  const { id } = await ctx.draft(
    [
      plan("write", { persona: "dev" }),
      plan("write2", { persona: "dev" }),
      plan("read", { persona: "rev" }),
      plan("read2", { persona: "rev2" }),
    ],
    svc,
  );
  for (const ref of ["write", "write2", "read", "read2"]) {
    await ctx.manage("approve_plan", id(ref), {}, svc);
  }
  return { svc, id };
}

describe("claim without worktree for read/verify personas", () => {
  it("returns the check command to write personas only", async () => {
    await ctx.service.callTool("upsert_persona", { alias: "dev", role: "backend", repos: ["be"] });
    await ctx.service.callTool("upsert_persona", {
      alias: "arch",
      role: "architect",
      repos: ["be"],
    });
    const { id } = await ctx.draft([
      plan("read", { persona: "arch", verify_command: "npm test" }),
      plan("write", { persona: "dev", verify_command: "npm test" }),
    ]);
    for (const ref of ["read", "write"]) await ctx.manage("approve_plan", id(ref));
    const read = await ctx.service.callTool("claim_task", {
      task_id: id("read"),
      agent_alias: "arch",
    });
    expect(read).not.toHaveProperty("next_step_hint");
    await ctx.service.callTool("release_task", { task_id: id("read"), lease_id: read.lease_id });
    const write = await ctx.service.callTool("claim_task", {
      task_id: id("write"),
      agent_alias: "dev",
    });
    expect(write.next_step_hint).toContain(`catenext run ${id("write")} --lease ${write.lease_id}`);
  });

  it("lets a reviewer claim without worktree while a branch reservation exists", async () => {
    const { svc, id } = await setup();
    const { lease_id } = await svc.callTool("claim_task", {
      task_id: id("write"),
      agent_alias: "dev",
      worktree: { session_id: randomUUID(), branch: "feat/write" },
    });
    // Handoff clears the lease but keeps the branch reservation.
    await svc.callTool("complete_handoff", {
      lease_id,
      task_id: id("write"),
      handoff_summary: handoff({ git_branch: "feat/write" }),
    });
    await expect(
      svc.callTool("claim_task", { task_id: id("write2"), agent_alias: "dev" }),
    ).rejects.toMatchObject({ code: "worktree_required" });
    const claim = await svc.callTool("claim_task", { task_id: id("read"), agent_alias: "rev" });
    expect(claim.lease_id).toBeDefined();
  });

  it("exempts read/verify personas in monorepo layout while write personas still need a worktree", async () => {
    const { svc, id } = await setup("monorepo");
    await expect(
      svc.callTool("claim_task", { task_id: id("write"), agent_alias: "dev" }),
    ).rejects.toMatchObject({ code: "worktree_required" });
    const claim = await svc.callTool("claim_task", { task_id: id("read"), agent_alias: "rev" });
    expect(claim.lease_id).toBeDefined();
  });

  it("keeps repo_busy between two claims without worktree", async () => {
    const { svc, id } = await setup();
    await svc.callTool("claim_task", { task_id: id("read"), agent_alias: "rev" });
    await expect(
      svc.callTool("claim_task", { task_id: id("read2"), agent_alias: "rev2" }),
    ).rejects.toMatchObject({ code: "repo_busy" });
  });

  it("lets a reviewer claim without worktree while a writer holds a live worktree lease", async () => {
    const { svc, id } = await setup();
    await svc.callTool("claim_task", {
      task_id: id("write"),
      agent_alias: "dev",
      worktree: { session_id: randomUUID(), branch: "feat/write" },
    });
    const claim = await svc.callTool("claim_task", { task_id: id("read"), agent_alias: "rev" });
    expect(claim.lease_id).toBeDefined();
    await expect(
      svc.callTool("claim_task", { task_id: id("read2"), agent_alias: "rev2" }),
    ).rejects.toMatchObject({ code: "repo_busy" });
  });

  it("still blocks a write persona without worktree while a worktree lease is live", async () => {
    const { svc, id } = await setup();
    await svc.callTool("claim_task", {
      task_id: id("write"),
      agent_alias: "dev",
      worktree: { session_id: randomUUID(), branch: "feat/write" },
    });
    await expect(
      svc.callTool("claim_task", { task_id: id("write2"), agent_alias: "dev" }),
    ).rejects.toMatchObject({ code: "repo_busy" });
  });
});
