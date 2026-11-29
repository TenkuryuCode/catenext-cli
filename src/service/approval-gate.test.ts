import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ApprovalTty, approveWithHumanGate, injectApprovalTty } from "../commands/shared.js";
import { LocalService } from "./index.js";
import { createServiceContext, handoff, plan } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService approval gate", () => {
  it("menolak approve dan approve_plan dari agen MCP, sedangkan CLI manusia tetap bisa", async () => {
    const agent = new LocalService(ctx.root, ctx.config, "agent");
    const { id } = await ctx.draft([plan("gated")]);
    await expect(ctx.manage("approve_plan", id("gated"), {}, agent)).rejects.toMatchObject({
      code: "human_approval_required",
      message: expect.stringContaining(`catenext task approve ${id("gated")}`),
    });
    expect(await ctx.service.readTaskEvents({ taskId: id("gated") })).toEqual([]);
    await ctx.manage("approve_plan", id("gated"));
    const { lease_id } = await ctx.service.callTool("claim_task", { task_id: id("gated") });
    await ctx.service.callTool("complete_handoff", {
      lease_id,
      task_id: id("gated"),
      handoff_summary: handoff(),
    });
    await expect(ctx.manage("approve", id("gated"), {}, agent)).rejects.toMatchObject({
      code: "human_approval_required",
      message: expect.stringContaining(`catenext review approve ${id("gated")}`),
    });
    expect(await ctx.service.readTaskEvents({ taskId: id("gated"), event: "approve" })).toEqual([]);
    expect(await ctx.service.callTool("get_project_board", {})).toMatchObject({
      tasks: [{ id: id("gated"), status: "NEEDS_REVIEW" }],
    });
    await expect(ctx.manage("approve", id("gated"))).resolves.toMatchObject({ status: "DONE" });
  });

  it("tidak bisa dibypass lewat field input (agent_alias palsu tetap ditolak)", async () => {
    const agent = new LocalService(ctx.root, ctx.config, "agent");
    const { id } = await ctx.draft([plan("spoof")]);
    await expect(
      agent.callTool("manage_task", {
        action: "approve_plan",
        task_id: id("spoof"),
        agent_alias: "manusia",
      }),
    ).rejects.toMatchObject({ code: "human_approval_required" });
  });

  it("menegakkan matriks izin untuk upsert_persona dan manage_roots pada pemanggil agent", async () => {
    const agent = new LocalService(ctx.root, ctx.config, "agent");
    // Belum di-seed: permissions kosong -> agent ditolak.
    await expect(
      agent.callTool("upsert_persona", { alias: "sec", role: "security" }),
    ).rejects.toMatchObject({ code: "permission_denied" });
    await expect(agent.callTool("remove_persona", { alias: "sec" })).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(
      agent.callTool("manage_roots", { action: "add", path: ctx.root }),
    ).rejects.toMatchObject({ code: "permission_denied" });

    await ctx.service.ensureSeed({ personaSeed: "minimal" });
    await expect(
      agent.callTool("upsert_persona", { alias: "sec", role: "security" }),
    ).resolves.toMatchObject({ created: true });

    // Cabut izin orchestrator (sisakan human saja) -> agent harus ditolak meski human masih ada.
    await ctx.service.revokePermission("upsert_persona", "orchestrator");
    await expect(
      agent.callTool("upsert_persona", { alias: "sec2", role: "security" }),
    ).rejects.toMatchObject({ code: "permission_denied" });
    await expect(agent.callTool("remove_persona", { alias: "sec" })).rejects.toMatchObject({
      code: "permission_denied",
    });

    await ctx.service.setPermissions("manage_roots", ["human"]);
    const extDir = await mkdtemp(join(tmpdir(), "catenext-perm-root-"));
    try {
      await expect(
        agent.callTool("manage_roots", { action: "add", path: extDir }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      // Human CLI tetap boleh menambah ctx.root valid.
      await expect(
        ctx.service.callTool("manage_roots", { action: "add", path: extDir }),
      ).resolves.toMatchObject({ roots: [{ path: extDir }] });
    } finally {
      await rm(extDir, { recursive: true, force: true });
    }
  });

  it("remove_persona menolak lease aktif, workspace ctx.root, dan menghapus bila aman", async () => {
    await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      repos: ["be"],
      rules: ["Tests"],
    });
    const { id } = await ctx.draft([plan("rm", { persona: "be" })]);
    await ctx.manage("approve_plan", id("rm"));

    const claim = await ctx.service.callTool("claim_task", {
      task_id: id("rm"),
      agent_alias: "be",
    });
    await expect(ctx.service.callTool("remove_persona", { alias: "be" })).rejects.toMatchObject({
      code: "persona_in_use",
    });
    await ctx.service.callTool("release_task", { task_id: id("rm"), lease_id: claim.lease_id });

    await expect(ctx.service.callTool("remove_persona", { alias: "be" })).resolves.toMatchObject({
      alias: "be",
      removed: true,
    });
    expect(
      (await ctx.service.callTool("list_personas", {})).personas.map((p) => p.alias),
    ).not.toContain("be");

    await ctx.service.callTool("upsert_persona", { alias: "fe", role: "frontend", repos: ["fe"] });
    const extDir = await mkdtemp(join(tmpdir(), "catenext-rm-root-"));
    try {
      await ctx.service.callTool("manage_roots", {
        action: "add",
        path: extDir,
        persona: "fe",
      });
      await expect(ctx.service.callTool("remove_persona", { alias: "fe" })).rejects.toMatchObject({
        code: "persona_owns_roots",
      });
      const listed = await ctx.service.callTool("manage_roots", { action: "list" });
      const owned = listed.roots.find((r) => r.path === extDir);
      if (!owned) throw new Error("Expected workspace ctx.root for fe fixture");
      await ctx.service.callTool("manage_roots", {
        action: "remove",
        root_id: owned.id,
      });
      await expect(ctx.service.callTool("remove_persona", { alias: "fe" })).resolves.toMatchObject({
        removed: true,
      });
    } finally {
      await rm(extDir, { recursive: true, force: true });
    }
  });

  it("denies agent attempts to reseed project state or change permissions", async () => {
    const agent = new LocalService(ctx.root, ctx.config, "agent");
    await expect(agent.ensureSeed()).rejects.toMatchObject({ code: "permission_denied" });
    await expect(agent.setPermissions("manage_roots", ["orchestrator"])).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(agent.grantPermission("approve_plan", "human")).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(agent.revokePermission("approve_plan", "human")).rejects.toMatchObject({
      code: "permission_denied",
    });
  });

  it("manage_roots menolak path hilang, file biasa, dan symlink", async () => {
    const missing = join(ctx.root, "does-not-exist");
    await expect(
      ctx.service.callTool("manage_roots", { action: "add", path: missing }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const regularFile = join(ctx.root, "plain.txt");
    await writeFile(regularFile, "not a directory\n");
    await expect(
      ctx.service.callTool("manage_roots", { action: "add", path: regularFile }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const realDir = join(ctx.root, "real-dir");
    const linkDir = join(ctx.root, "link-dir");
    await mkdir(realDir);
    await symlink(realDir, linkDir, "junction");
    await expect(
      ctx.service.callTool("manage_roots", { action: "add", path: linkDir }),
    ).rejects.toMatchObject({ code: "permission_denied" });
  });
});

describe("CLI approve gate (catenext task approve / review approve)", () => {
  const prompts: string[] = [];
  const tty = (answer: string | ((question: string) => Promise<string>)): ApprovalTty => ({
    isTTY: true,
    async ask(question) {
      prompts.push(question);
      return typeof answer === "string" ? answer : answer(question);
    },
  });
  let stdout: string[];

  beforeEach(() => {
    prompts.length = 0;
    stdout = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      stdout.push(String(line));
    });
  });
  afterEach(() => injectApprovalTty(undefined));

  const card = async (taskId: string) => {
    const brief = await ctx.service.callTool("session_brief", { verbose: true });
    const found = brief.pending_approvals.find((row) => row.task_id === taskId);
    if (!found?.approval_snapshot) throw new Error("Missing approval card");
    return found;
  };
  const status = async (taskId: string) =>
    (await ctx.service.callTool("get_project_board", { task_id: taskId })).tasks[0]?.status;
  const approvals = async (taskId: string) =>
    (await ctx.service.readTaskEvents({ taskId })).filter(({ event }) =>
      ["approve_plan", "approve"].includes(event),
    );

  it("prints the exact --if-snapshot command in the card and the MCP refusal", async () => {
    const { id } = await ctx.draft([plan("hint")]);
    const { approval_snapshot, options } = await card(id("hint"));
    expect(options?.[0]?.command_hint).toBe(
      `catenext task approve ${id("hint")} --if-snapshot ${approval_snapshot}`,
    );
    const agent = new LocalService(ctx.root, ctx.config, "agent");
    await expect(ctx.manage("approve_plan", id("hint"), {}, agent)).rejects.toMatchObject({
      code: "human_approval_required",
      message: expect.stringContaining(
        `catenext task approve ${id("hint")} --if-snapshot <approval_snapshot>`,
      ),
    });
    await expect(agent.approvalPreview(id("hint"), "approve_plan")).rejects.toMatchObject({
      code: "human_approval_required",
    });
  });

  it("rejects a missing or malformed snapshot or task id before any prompt", async () => {
    const { id } = await ctx.draft([plan("input")]);
    injectApprovalTty(tty("y"));
    for (const [taskId, ifSnapshot] of [
      [id("input"), undefined],
      [id("input"), "bogus"],
      [id("input"), "A".repeat(64)],
      ["not-a-uuid", "a".repeat(64)],
    ] as const) {
      await expect(
        approveWithHumanGate(ctx.service, "approve_plan", taskId, { ifSnapshot }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(prompts).toEqual([]);
    expect(await status(id("input"))).toBe("DRAFT");
  });

  it("fails with snapshot_changed without prompting when the task changed since the card", async () => {
    const { id } = await ctx.draft([plan("moved")]);
    const { approval_snapshot } = await card(id("moved"));
    await ctx.service.callTool("update_task", {
      task_id: id("moved"),
      prompt_instruction: "Changed",
    });
    injectApprovalTty(tty("y"));
    await expect(
      approveWithHumanGate(ctx.service, "approve_plan", id("moved"), {
        ifSnapshot: approval_snapshot,
      }),
    ).rejects.toMatchObject({ code: "snapshot_changed" });
    // A plan snapshot never authorizes the handoff action.
    const fresh = (await card(id("moved"))).approval_snapshot;
    await expect(
      approveWithHumanGate(ctx.service, "approve", id("moved"), { ifSnapshot: fresh }),
    ).rejects.toMatchObject({ code: "snapshot_changed" });
    expect(prompts).toEqual([]);
    expect(await approvals(id("moved"))).toEqual([]);
  });

  it("skips [y/N] prompt on non-TTY when --if-snapshot is valid (ADR v3)", async () => {
    const { id } = await ctx.draft([plan("tty")]);
    const { approval_snapshot } = await card(id("tty"));
    const opts = { ifSnapshot: approval_snapshot };
    injectApprovalTty({ isTTY: false, ask: async () => "n" });
    await approveWithHumanGate(ctx.service, "approve_plan", id("tty"), { ...opts, json: true });
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({
      task_id: id("tty"),
      status: "TODO",
    });
    expect(await status(id("tty"))).toBe("TODO");
    expect(await approvals(id("tty"))).toMatchObject([
      { event: "approve_plan", actor: "human", detail: { dispatch: "conditional_cli" } },
    ]);
    // Replaying the same snapshot in non-TTY fails with snapshot_changed.
    await expect(
      approveWithHumanGate(ctx.service, "approve_plan", id("tty"), opts),
    ).rejects.toMatchObject({ code: "snapshot_changed" });
  });

  it("records approval_declined unless the human types y/ya/yes", async () => {
    const { id } = await ctx.draft([plan("declined")]);
    const { approval_snapshot } = await card(id("declined"));
    for (const answer of ["", "n", "no", "yess", "y es", "approve"]) {
      injectApprovalTty(tty(answer));
      await expect(
        approveWithHumanGate(ctx.service, "approve_plan", id("declined"), {
          ifSnapshot: approval_snapshot,
        }),
      ).rejects.toMatchObject({ code: "approval_declined" });
    }
    expect(prompts).toHaveLength(6);
    expect(await status(id("declined"))).toBe("DRAFT");
    expect(await approvals(id("declined"))).toEqual([]);
  });

  it("approves plan and handoff after an injected TTY yes, prompting with the exact card", async () => {
    const { id } = await ctx.draft([
      plan("ok", { title: 'Ship "it"\n\u202eevil\u001b[2J' }),
      plan("other"),
    ]);
    const taskId = id("ok");
    const planCard = await card(taskId);
    injectApprovalTty(tty(" Ya "));
    await approveWithHumanGate(ctx.service, "approve_plan", taskId, {
      ifSnapshot: planCard.approval_snapshot,
      json: true,
    });
    expect(prompts).toEqual([
      `Approve plan ${taskId.slice(0, 8)} "Ship \\"it\\"\\nevil[2J" (DRAFT->TODO), snapshot ${planCard.approval_snapshot?.slice(0, 12)}? [y/N] `,
    ]);
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({ task_id: taskId, status: "TODO" });
    // The same snapshot cannot be replayed.
    await expect(
      approveWithHumanGate(ctx.service, "approve_plan", taskId, {
        ifSnapshot: planCard.approval_snapshot,
      }),
    ).rejects.toMatchObject({ code: "snapshot_changed" });

    const { lease_id } = await ctx.service.callTool("claim_task", { task_id: taskId });
    await ctx.service.callTool("complete_handoff", {
      lease_id,
      task_id: taskId,
      handoff_summary: handoff(),
    });
    const reviewCard = await card(taskId);
    expect(reviewCard.options?.[0]?.command_hint).toBe(
      `catenext review approve ${taskId} --if-snapshot ${reviewCard.approval_snapshot}`,
    );
    injectApprovalTty(tty("yes"));
    await approveWithHumanGate(ctx.service, "approve", taskId, {
      ifSnapshot: reviewCard.approval_snapshot,
    });
    expect(prompts.at(-1)).toMatch(/^Approve handoff [0-9a-f]{8} ".*" \(NEEDS_REVIEW->DONE\), /);
    expect(await status(taskId)).toBe("DONE");
    expect(await approvals(taskId)).toMatchObject([
      { event: "approve", actor: "human", detail: { dispatch: "conditional_cli" } },
      { event: "approve_plan", actor: "human", detail: { dispatch: "conditional_cli" } },
    ]);
    expect(await status(id("other"))).toBe("DRAFT");
  });

  it("re-checks the snapshot inside the write when the task changes during the prompt", async () => {
    const { id } = await ctx.draft([plan("race")]);
    const { approval_snapshot } = await card(id("race"));
    injectApprovalTty(
      tty(async () => {
        await ctx.service.callTool("update_task", { task_id: id("race"), title: "Swapped" });
        return "y";
      }),
    );
    await expect(
      approveWithHumanGate(ctx.service, "approve_plan", id("race"), {
        ifSnapshot: approval_snapshot,
      }),
    ).rejects.toMatchObject({ code: "snapshot_changed" });
    expect(prompts).toHaveLength(1);
    expect(await status(id("race"))).toBe("DRAFT");
    expect(await approvals(id("race"))).toEqual([]);
  });

  it("refuses a wrong-state task before prompting", async () => {
    const { id } = await ctx.draft([plan("early")]);
    await ctx.manage("approve_plan", id("early"));
    const preview = await ctx.service.approvalPreview(id("early"), "approve");
    injectApprovalTty(tty("y"));
    await expect(
      approveWithHumanGate(ctx.service, "approve", id("early"), { ifSnapshot: preview.snapshot }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    expect(prompts).toEqual([]);
  });
});
