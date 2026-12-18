import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectAgentHost, type ProcessRow } from "../commands/approval-host.js";
import {
  type ApprovalTty,
  approveWithHumanGate,
  assertHumanTty,
  injectApprovalTty,
} from "../commands/shared.js";
import { checkGraphFreshness, symbolSearch } from "../db/graph-index.js";
import { LocalStore } from "../db/store.js";
import { MICRO_REINDEX_MAX_FILES } from "../graph/freshness.js";
import { indexProjectGraph } from "../graph/indexer.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { assertAllowedWorkspaceRoot, assertRootPathPolicy } from "./context.js";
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
    await ctx.service.callTool("manage_task", {
      action: "start",
      task_id: id("gated"),
    });
    await ctx.service.callTool("manage_task", {
      action: "record",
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
    await mkdir(join(extDir, ".git"));
    try {
      await expect(
        agent.callTool("manage_roots", { action: "add", path: extDir }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      // Human CLI tetap boleh menambah ctx.root valid.
      await expect(
        ctx.service.callTool("manage_roots", { action: "add", path: extDir }),
      ).resolves.toMatchObject({ roots: [{ path: extDir }] });
    } finally {
      await rmTemp(extDir);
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

    await ctx.service.callTool("manage_task", {
      action: "start",
      task_id: id("rm"),
      agent_alias: "be",
    });
    await expect(ctx.service.callTool("remove_persona", { alias: "be" })).rejects.toMatchObject({
      code: "persona_in_use",
    });
    await ctx.service.callTool("manage_task", { action: "reset", task_id: id("rm") });

    await expect(ctx.service.callTool("remove_persona", { alias: "be" })).resolves.toMatchObject({
      alias: "be",
      removed: true,
    });
    expect(
      (await ctx.service.callTool("list_personas", {})).personas.map((p) => p.alias),
    ).not.toContain("be");

    await ctx.service.callTool("upsert_persona", { alias: "fe", role: "frontend", repos: ["fe"] });
    const extDir = await mkdtemp(join(tmpdir(), "catenext-rm-root-"));
    await mkdir(join(extDir, ".git"));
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
      await rmTemp(extDir);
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

  it("manage_roots menolak filesystem root, home, direktori sensitif, dan non-git", async () => {
    const add = (path: string) => ctx.service.callTool("manage_roots", { action: "add", path });
    await expect(add("/")).rejects.toMatchObject({ code: "permission_denied" });
    await expect(add(homedir())).rejects.toMatchObject({ code: "permission_denied" });
    await expect(add(dirname(homedir()))).rejects.toMatchObject({ code: "permission_denied" });
    if (existsSync(join(homedir(), ".ssh"))) {
      await expect(add(join(homedir(), ".ssh"))).rejects.toMatchObject({
        code: "permission_denied",
      });
    }
    // Sensitivity is evaluated before existence, so the code is stable on every host.
    const systemDir =
      process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows") : "/etc";
    await expect(add(systemDir)).rejects.toMatchObject({ code: "permission_denied" });
    await expect(add(join(homedir(), ".aws", "missing-repo"))).rejects.toMatchObject({
      code: "permission_denied",
    });
    const tmpRepo = await mkdtemp(join(tmpdir(), "catenext-tmp-root-"));
    try {
      await mkdir(join(tmpRepo, ".git"));
      expect(() => assertAllowedWorkspaceRoot(tmpRepo)).not.toThrow();
    } finally {
      await rmTemp(tmpRepo);
    }

    const fakeHome = await mkdtemp(join(tmpdir(), "catenext-fake-home-"));
    try {
      const sshRepo = join(fakeHome, ".ssh", "repo");
      await mkdir(join(sshRepo, ".git"), { recursive: true });
      expect(() => assertAllowedWorkspaceRoot(sshRepo, fakeHome)).toThrow(/sensitive/);
      expect(() => assertAllowedWorkspaceRoot(fakeHome, fakeHome)).toThrow(/home/);
      const configRepo = join(fakeHome, ".config", "tool");
      await mkdir(join(configRepo, ".git"), { recursive: true });
      expect(() => assertAllowedWorkspaceRoot(configRepo, fakeHome)).toThrow(/sensitive/);
      const okRepo = join(fakeHome, "code", "app");
      await mkdir(join(okRepo, ".git"), { recursive: true });
      expect(() => assertAllowedWorkspaceRoot(okRepo, fakeHome)).not.toThrow();
    } finally {
      await rmTemp(fakeHome);
    }

    const notGit = await mkdtemp(join(tmpdir(), "catenext-not-git-"));
    try {
      await expect(add(notGit)).rejects.toMatchObject({ code: "invalid_input" });
      // Git worktree checkout: `.git` is a file.
      await writeFile(join(notGit, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
      await expect(add(notGit)).resolves.toMatchObject({ roots: [{ path: notGit }] });
    } finally {
      await rmTemp(notGit);
    }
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
  afterEach(() => {
    injectApprovalTty(undefined);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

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

  it("reports pending_approvals_total and v0.20.0 1/2/3 approval hint and lines", async () => {
    const { id } = await ctx.draft([plan("total")]);
    const brief = await ctx.service.callTool("session_brief", {});
    expect(brief.pending_approvals_total).toBeGreaterThanOrEqual(1);
    expect(brief.approval_hint).toContain("1/2/3");
    expect(brief.approval_hint).toContain("approve/revise/next");
    expect(brief.approval_hint).toContain("on human 1/approve reply run");
    expect(brief.approval_hint?.length ?? 0).toBeLessThanOrEqual(120);
    expect(brief.approval_hint).toContain("catenext task|review approve <id>");
    expect(brief.approval_hint).not.toContain("catenext approve");
    expect(brief.approval_hint).toContain("--if-snapshot <hex> --json");
    expect(brief.approval_hint).not.toContain("--watch");
    expect(brief.approval_hint).not.toContain("--yes");
    expect(brief.lines.some((l) => l.kind === "decision" && l.text.includes("1/2/3"))).toBe(true);
    expect(brief.pending_approvals.some((row) => row.task_id === id("total"))).toBe(true);
  });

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

  it("approves directly in non-TTY without --yes and without prompting, and accepts --yes as no-op", async () => {
    const { id } = await ctx.draft([plan("tty"), plan("tty-yes")]);
    const snap1 = (await card(id("tty"))).approval_snapshot;
    const asked = vi.fn(async () => "y");
    injectApprovalTty({ isTTY: false, ask: asked });
    await approveWithHumanGate(ctx.service, "approve_plan", id("tty"), {
      ifSnapshot: snap1,
      json: true,
    });
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({
      task_id: id("tty"),
      status: "TODO",
    });
    expect(asked).not.toHaveBeenCalled();
    expect(await status(id("tty"))).toBe("TODO");

    const snap2 = (await card(id("tty-yes"))).approval_snapshot;
    await approveWithHumanGate(ctx.service, "approve_plan", id("tty-yes"), {
      ifSnapshot: snap2,
      yes: true,
      json: true,
    });
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({
      task_id: id("tty-yes"),
      status: "TODO",
    });
    expect(asked).not.toHaveBeenCalled();
    expect(await status(id("tty-yes"))).toBe("TODO");
  });

  it("allows task|review approve under an agent host without --yes or TTY", async () => {
    const { id } = await ctx.draft([plan("agent")]);
    const { approval_snapshot } = await card(id("agent"));
    const asked = vi.fn(async () => "y");
    injectApprovalTty({ isTTY: false, ask: asked, agentHost: () => "env:CLAUDECODE" });
    await approveWithHumanGate(ctx.service, "approve_plan", id("agent"), {
      ifSnapshot: approval_snapshot,
    });
    expect(asked).not.toHaveBeenCalled();
    expect(await status(id("agent"))).toBe("TODO");
  });

  it("approves plan and handoff directly without prompting, and rejects snapshot replay", async () => {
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
    expect(prompts).toEqual([]);
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({ task_id: taskId, status: "TODO" });
    // The same snapshot cannot be replayed.
    await expect(
      approveWithHumanGate(ctx.service, "approve_plan", taskId, {
        ifSnapshot: planCard.approval_snapshot,
      }),
    ).rejects.toMatchObject({ code: "snapshot_changed" });

    await ctx.service.callTool("manage_task", {
      action: "start",
      task_id: taskId,
    });
    await ctx.service.callTool("manage_task", {
      action: "record",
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
    expect(prompts).toEqual([]);
    expect(await status(taskId)).toBe("DONE");
    expect(await approvals(taskId)).toMatchObject([
      { event: "approve", actor: "human", detail: { dispatch: "conditional_cli" } },
      { event: "approve_plan", actor: "human", detail: { dispatch: "conditional_cli" } },
    ]);
    expect(await status(id("other"))).toBe("DRAFT");
  });

  it("re-checks the snapshot inside the write when the task changes before approval", async () => {
    const { id } = await ctx.draft([plan("race")]);
    const { approval_snapshot } = await card(id("race"));
    await ctx.service.callTool("update_task", { task_id: id("race"), title: "Swapped" });
    await expect(
      approveWithHumanGate(ctx.service, "approve_plan", id("race"), {
        ifSnapshot: approval_snapshot,
      }),
    ).rejects.toMatchObject({ code: "snapshot_changed" });
    expect(prompts).toEqual([]);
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

  it("emits epic_completed next_steps in JSON and human output, and never fails when auto-reindex errors", async () => {
    const { epic, id } = await ctx.draft([plan("only")]);
    const taskId = id("only");
    await ctx.manage("approve_plan", taskId);
    await ctx.service.callTool("manage_task", { action: "start", task_id: taskId });
    await ctx.service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: handoff(),
    });
    const reviewCard = await card(taskId);
    const inspectSpy = vi
      .spyOn(LocalStore.prototype, "inspect")
      .mockRejectedValueOnce(new Error("reindex boom"));

    await approveWithHumanGate(ctx.service, "approve", taskId, {
      ifSnapshot: reviewCard.approval_snapshot,
      json: true,
    });
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    expect(stdout).toHaveLength(1);
    const parsed = JSON.parse(stdout[0] ?? "{}") as Record<string, unknown>;
    expect(parsed).toMatchObject({
      task_id: taskId,
      status: "DONE",
      epic_completed: true,
      epic_id: epic.id,
      next_steps: [
        expect.stringContaining("sync-board"),
        expect.stringMatching(/CHANGELOG\.md.*@scribe/),
        expect.stringMatching(/fresh chat session/i),
      ],
    });
    expect(await status(taskId)).toBe("DONE");

    // Human output prints concise next_steps; CATENEXT_NO_AUTO_REINDEX=1 skips inspect on approve.
    vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
    stdout.length = 0;
    const { epic: epic2, id: id2 } = await ctx.draft([plan("solo")]);
    const taskId2 = id2("solo");
    await ctx.manage("approve_plan", taskId2);
    await ctx.service.callTool("manage_task", { action: "start", task_id: taskId2 });
    await ctx.service.callTool("manage_task", {
      action: "record",
      task_id: taskId2,
      handoff_summary: handoff(),
    });
    const reviewCard2 = await card(taskId2);
    inspectSpy.mockClear();
    await approveWithHumanGate(ctx.service, "approve", taskId2, {
      ifSnapshot: reviewCard2.approval_snapshot,
    });
    expect(inspectSpy).not.toHaveBeenCalled();
    const out = stdout.join("\n");
    expect(out).toContain(`Epic completed (${epic2.id})`);
    expect(out).toContain("sync-board");
    expect(out).toContain("CHANGELOG.md");
    expect(out).toContain("@scribe");
    expect(out).toMatch(/fresh chat session/i);
  });

  it("auto-reindexes a stale code graph after review approve unless disabled", async () => {
    vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
    const { id } = await ctx.draft([plan("g1")]);
    await ctx.manage("approve_plan", id("g1"));
    await ctx.service.callTool("manage_task", { action: "start", task_id: id("g1") });
    await ctx.service.callTool("manage_task", {
      action: "record",
      task_id: id("g1"),
      handoff_summary: handoff(),
    });
    const reviewCard = await card(id("g1"));

    const file = join(ctx.root, "sample.ts");
    await writeFile(file, "export const v = 1;\n");
    const store = new LocalStore(ctx.service.stateFile);
    await store.writeRaw((db) => indexProjectGraph(db, ctx.config.project_id, ctx.root));
    const isStale = () =>
      store.inspect(
        (db) =>
          checkGraphFreshness(db, ctx.config.project_id, [{ rootId: null, dir: ctx.root }]).stale,
      );
    expect(await isStale()).toBe(false);

    // Mutate file with a newer mtime so graph becomes stale; approve should refresh it.
    await writeFile(file, "export const v = 2;\nexport const extra = 3;\n");
    const future = new Date(Date.now() + 2000);
    await utimes(file, future, future);
    expect(await isStale()).toBe(true);
    vi.unstubAllEnvs();

    await approveWithHumanGate(ctx.service, "approve", id("g1"), {
      ifSnapshot: reviewCard.approval_snapshot,
      json: true,
    });
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0] ?? "{}")).toMatchObject({ task_id: id("g1"), status: "DONE" });
    expect(await isStale()).toBe(false);
  });

  it(
    "post-DONE auto-reindex picks up newly committed and older committed files in >100-file clean git repo and falls back above MICRO_REINDEX_MAX_FILES",
    async () => {
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
          { cwd: ctx.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ).trim();

      git("init", "-q", "-b", "main");
      await writeFile(join(ctx.root, ".gitignore"), ".catenext/\n");
      await mkdir(join(ctx.root, "src"), { recursive: true });
      const baseTime = Date.now() - 120_000;
      for (let i = 0; i < 105; i++) {
        const p = join(ctx.root, `src/f-${String(i).padStart(3, "0")}.ts`);
        await writeFile(p, `export const sym_${i} = ${i};\n`);
        const t = new Date(baseTime + i * 1000);
        await utimes(p, t, t);
      }
      git("add", ".");
      git("commit", "-q", "-m", "seed");

      vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
      const { id } = await ctx.draft([plan("t-small"), plan("t-large")]);
      const store = new LocalStore(ctx.service.stateFile);
      await store.writeRaw((db) => indexProjectGraph(db, ctx.config.project_id, ctx.root));

      // Warm freshness cache as clean.
      await store.inspect((db) =>
        checkGraphFreshness(db, ctx.config.project_id, [{ rootId: null, dir: ctx.root }]),
      );

      // Commit 1 brand-new file and 1 modification to the oldest file (index 0); git status stays clean.
      const brandNew = join(ctx.root, "src/brand-new.ts");
      await writeFile(brandNew, "export function brandNewSymbol() { return 99; }\n");
      const oldest = join(ctx.root, "src/f-000.ts");
      await writeFile(
        oldest,
        "export const sym_0 = 0;\nexport function oldestUpdated() { return 1; }\n",
      );
      const future = new Date(Date.now() + 5_000);
      await utimes(oldest, future, future);
      git("add", ".");
      git("commit", "-q", "-m", "small change");
      expect(git("status", "--porcelain")).toBe("");

      await ctx.manage("approve_plan", id("t-small"));
      await ctx.service.callTool("manage_task", { action: "start", task_id: id("t-small") });
      await ctx.service.callTool("manage_task", {
        action: "record",
        task_id: id("t-small"),
        handoff_summary: handoff({ files_modified: ["src/brand-new.ts", "src/f-000.ts"] }),
      });
      const smallCard = await card(id("t-small"));
      vi.unstubAllEnvs();

      await approveWithHumanGate(ctx.service, "approve", id("t-small"), {
        ifSnapshot: smallCard.approval_snapshot,
        json: true,
      });
      expect(
        symbolSearch(ctx.service.stateFile, ctx.config.project_id, "brandNewSymbol"),
      ).toHaveLength(1);
      expect(
        symbolSearch(ctx.service.stateFile, ctx.config.project_id, "oldestUpdated"),
      ).toHaveLength(1);

      // Now commit > MICRO_REINDEX_MAX_FILES new files; approve must fall back to full/incremental index.
      const batchCount = MICRO_REINDEX_MAX_FILES + 2;
      const batchPaths: string[] = [];
      for (let i = 0; i < batchCount; i++) {
        const rel = `src/batch-${i}.ts`;
        batchPaths.push(rel);
        await writeFile(join(ctx.root, rel), `export function batchFn_${i}() { return ${i}; }\n`);
      }
      git("add", ".");
      git("commit", "-q", "-m", "large batch");
      expect(git("status", "--porcelain")).toBe("");
      const batchSha = git("rev-parse", "HEAD");

      vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
      await ctx.manage("approve_plan", id("t-large"));
      await ctx.service.callTool("manage_task", { action: "start", task_id: id("t-large") });
      await ctx.service.callTool("manage_task", {
        action: "record",
        task_id: id("t-large"),
        handoff_summary: handoff({
          files_modified: batchPaths.slice(0, 15),
          last_commit_hash: batchSha,
        }),
      });
      const largeCard = await card(id("t-large"));
      vi.unstubAllEnvs();

      await approveWithHumanGate(ctx.service, "approve", id("t-large"), {
        ifSnapshot: largeCard.approval_snapshot,
        json: true,
      });
      expect(
        symbolSearch(ctx.service.stateFile, ctx.config.project_id, `batchFn_${batchCount - 1}`),
      ).toHaveLength(1);
    },
    slow(30_000),
  );

  it("post-DONE auto-reindex fails fast when lock is contended during writeRaw", async () => {
    vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
    const { id } = await ctx.draft([plan("lock-fast")]);
    await ctx.manage("approve_plan", id("lock-fast"));
    await ctx.service.callTool("manage_task", { action: "start", task_id: id("lock-fast") });
    await ctx.service.callTool("manage_task", {
      action: "record",
      task_id: id("lock-fast"),
      handoff_summary: handoff({ files_modified: ["src/lock-test.ts"] }),
    });
    const reviewCard = await card(id("lock-fast"));

    await mkdir(join(ctx.root, "src"), { recursive: true });
    const file = join(ctx.root, "src/lock-test.ts");
    await writeFile(file, "export const a = 1;\n");
    const store = new LocalStore(ctx.service.stateFile);
    await store.writeRaw((db) => indexProjectGraph(db, ctx.config.project_id, ctx.root));
    await writeFile(file, "export const a = 2;\n");
    const future = new Date(Date.now() + 5_000);
    await utimes(file, future, future);
    vi.unstubAllEnvs();

    const lockPath = `${ctx.service.stateFile}.lock`;
    const origWriteRaw = LocalStore.prototype.writeRaw;
    vi.spyOn(LocalStore.prototype, "writeRaw").mockImplementationOnce(async function (
      this: LocalStore,
      run,
    ) {
      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      );
      return await origWriteRaw.call(this, run);
    });
    try {
      const t0 = Date.now();
      await approveWithHumanGate(ctx.service, "approve", id("lock-fast"), {
        ifSnapshot: reviewCard.approval_snapshot,
        json: true,
      });
      expect(Date.now() - t0).toBeLessThan(2_000);
      expect(await status(id("lock-fast"))).toBe("DONE");
    } finally {
      await rm(lockPath, { force: true });
    }
  });

  it("omits epic_completed and next_steps when other tasks in the epic remain open", async () => {
    const { id } = await ctx.draft([plan("part-1"), plan("part-2")]);
    const taskId = id("part-1");
    await ctx.manage("approve_plan", taskId);
    await ctx.service.callTool("manage_task", { action: "start", task_id: taskId });
    await ctx.service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: handoff(),
    });
    const reviewCard = await card(taskId);
    await approveWithHumanGate(ctx.service, "approve", taskId, {
      ifSnapshot: reviewCard.approval_snapshot,
      json: true,
    });
    expect(stdout).toHaveLength(1);
    const parsed = JSON.parse(stdout[0] ?? "{}") as Record<string, unknown>;
    expect(parsed).toMatchObject({ task_id: taskId, status: "DONE" });
    expect("epic_completed" in parsed).toBe(false);
    expect("epic_id" in parsed).toBe(false);
    expect("next_steps" in parsed).toBe(false);
  });
});

describe("human gate matrix (assertHumanTty for `approval mode` and `unlock`; real detectAgentHost, injected env/process table)", () => {
  const row = (pid: number, ppid: number, comm: string): ProcessRow => ({ pid, ppid, comm });
  const SELF = 500;
  const cleanTree = [row(1, 0, "launchd"), row(400, 1, "/bin/zsh"), row(SELF, 400, "node")];
  const treeWith = (comm: string) => [
    row(1, 0, "launchd"),
    row(300, 1, comm),
    row(400, 300, "/bin/zsh"),
    row(SELF, 400, "node"),
  ];
  const host = (env: NodeJS.ProcessEnv, table: readonly ProcessRow[]) => () =>
    detectAgentHost(env, () => table, SELF);

  type Case = { name: string; isTTY: boolean; agentHost: () => string | undefined; reason: RegExp };
  const refused: Case[] = [
    {
      name: "non-TTY stdin",
      isTTY: false,
      agentHost: host({}, cleanTree),
      reason: /bukan terminal/,
    },
    {
      name: "agent env marker (CLAUDECODE)",
      isTTY: true,
      agentHost: host({ CLAUDECODE: "1" }, cleanTree),
      reason: /env:CLAUDECODE/,
    },
    {
      name: "agent ancestor with env stripped",
      isTTY: true,
      agentHost: host({}, treeWith("/Applications/Claude.app/Contents/MacOS/Claude")),
      reason: /process:/,
    },
    {
      name: "tmux env ($TMUX)",
      isTTY: true,
      agentHost: host({ TMUX: "/tmp/tmux-501/default,1,0" }, cleanTree),
      reason: /env:TMUX/,
    },
    {
      name: "screen env ($STY)",
      isTTY: true,
      agentHost: host({ STY: "123.pts-0.host" }, cleanTree),
      reason: /env:STY/,
    },
    {
      name: "tmux ancestor with env stripped",
      isTTY: true,
      agentHost: host({}, treeWith("tmux: server")),
      reason: /process:tmux/,
    },
  ];

  const ask = async () => "y";

  for (const c of refused) {
    it(`refuses ${c.name} with approval_requires_human`, () => {
      const tty: ApprovalTty = { isTTY: c.isTTY, ask, agentHost: c.agentHost };
      expect(() => assertHumanTty(tty)).toThrow(
        expect.objectContaining({
          code: "approval_requires_human",
          message: expect.stringMatching(c.reason),
        }),
      );
    });
  }

  it("control: a clean human terminal with a TTY is accepted", () => {
    expect(() =>
      assertHumanTty({ isTTY: true, ask, agentHost: host({}, cleanTree) }),
    ).not.toThrow();
  });
});

describe("workspace root path policy (injected platform)", () => {
  const denied = (fn: () => void, re: RegExp) =>
    expect(fn).toThrow(
      expect.objectContaining({ code: "permission_denied", message: expect.stringMatching(re) }),
    );

  describe("win32", () => {
    const home = "C:\\Users\\runneradmin";
    const env = {
      SystemRoot: "C:\\Windows",
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      ProgramData: "C:\\ProgramData",
      APPDATA: `${home}\\AppData\\Roaming`,
      LOCALAPPDATA: `${home}\\AppData\\Local`,
    };
    // Simulates realpathSync.native expanding 8.3 short names.
    const realpath = (p: string) => p.replace(/^C:\\Users\\RUNNER~1/i, home);
    const check = (p: string) =>
      assertRootPathPolicy(p, { platform: "win32", home, env, realpath });

    it("allows os.tmpdir() subdirectories (incl. 8.3 short names) and project folders", () => {
      expect(() => check("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\catenext-x")).not.toThrow();
      expect(() => check(`${home}\\AppData\\Local\\Temp\\catenext-y`)).not.toThrow();
      expect(() => check(`${home}\\source\\repos\\app`)).not.toThrow();
      expect(() => check("D:\\a\\catenext\\catenext")).not.toThrow();
      // Cross-drive comparisons must not count as "inside".
      expect(() => check("D:\\etc\\repo")).not.toThrow();
    });

    it("blocks drive roots, home, OS and credential directories case-insensitively", () => {
      denied(() => check("C:\\"), /filesystem root/);
      denied(() => check("d:\\"), /filesystem root/);
      denied(() => check(home), /home/);
      denied(() => check("C:\\Users"), /home/);
      denied(() => check("C:\\Users\\RUNNER~1"), /home/);
      denied(() => check("c:\\windows\\System32"), /system/);
      denied(() => check("C:\\PROGRAM FILES\\tool"), /system/);
      denied(() => check("C:\\Program Files (x86)\\tool"), /system/);
      denied(() => check("C:\\ProgramData\\x"), /system/);
      denied(() => check(`${home}\\.ssh\\repo`), /sensitive/);
      denied(() => check("C:\\Users\\RUNNER~1\\.aws"), /sensitive/);
      denied(() => check(`${home}\\AppData\\Roaming\\Microsoft\\Credentials`), /sensitive/);
      denied(() => check(`${home}\\appdata\\roaming\\microsoft\\protect\\S-1`), /sensitive/);
      denied(() => check("E:\\backup\\.ssh\\repo"), /sensitive/);
    });

    it("uses %SystemRoot% when Windows lives on another drive", () => {
      const opts = { platform: "win32" as const, home, env: { SystemRoot: "E:\\WINNT" }, realpath };
      denied(() => assertRootPathPolicy("E:\\WINNT\\x", opts), /system/);
      expect(() => assertRootPathPolicy("E:\\work\\repo", opts)).not.toThrow();
    });
  });

  describe("posix", () => {
    const home = "/home/dev";
    const check = (p: string, platform: NodeJS.Platform = "linux") =>
      assertRootPathPolicy(p, { platform, home, env: {}, realpath: (x) => x });

    it("keeps POSIX rules and case sensitivity on linux", () => {
      denied(() => check("/"), /filesystem root/);
      denied(() => check("/home"), /home/);
      denied(() => check("/etc/app"), /system/);
      denied(() => check("/home/dev/.ssh/repo"), /sensitive/);
      denied(() => check("/home/dev/.config/tool"), /sensitive/);
      expect(() => check("/tmp/catenext-x")).not.toThrow();
      expect(() => check("/home/dev/code/app")).not.toThrow();
      expect(() => check("/home/dev/code/ETC")).not.toThrow();
      expect(() => check("/ETC/app")).not.toThrow();
      denied(() => check("/ETC/app", "darwin"), /system/);
    });
  });
});

describe("elicitation / human decision approval parity (BE-3)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function enableChatApproval() {
    await mkdir(join(ctx.root, ".catenext"), { recursive: true });
    await writeFile(
      join(ctx.root, ".catenext", "config.yaml"),
      JSON.stringify({ ...ctx.config, approval: { mode: "chat" } }),
    );
  }

  async function moveToReview(taskId: string, filesModified: string[] = []) {
    await ctx.service.callTool("manage_task", { action: "start", task_id: taskId });
    await ctx.service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: handoff({ files_modified: filesModified }),
    });
    const brief = await ctx.service.callTool("session_brief", {});
    const pending = brief.pending_approvals.find((c) => c.task_id === taskId);
    expect(pending?.approval_snapshot).toBeTruthy();
    if (!pending?.approval_snapshot) throw new Error(`Missing pending approval for ${taskId}`);
    return pending.approval_snapshot;
  }

  it("returns unlocked_task_ids, epic_completed, epic_id, and next_steps from applyElicitationDecision", async () => {
    vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
    await enableChatApproval();
    const { epic, id } = await ctx.draft([
      plan("first"),
      plan("second", { depends_on: ["first"] }),
    ]);

    const brief0 = await ctx.service.callTool("session_brief", {});
    const planCard1 = brief0.pending_approvals.find((c) => c.task_id === id("first"));
    expect(planCard1?.approval_snapshot).toBeTruthy();
    if (!planCard1?.approval_snapshot) return;
    const planOutcome = await ctx.service.applyElicitationDecision({
      taskId: id("first"),
      action: "approve_plan",
      ifSnapshot: planCard1.approval_snapshot,
      decision: "approve",
    });
    expect(planOutcome).toMatchObject({
      task_id: id("first"),
      action: "approve_plan",
      status: "approved",
      new_status: "TODO",
    });
    expect("unlocked_task_ids" in planOutcome).toBe(false);
    expect("epic_completed" in planOutcome).toBe(false);

    await ctx.manage("approve_plan", id("second"));
    const reviewSnap1 = await moveToReview(id("first"));
    const firstOutcome = await ctx.service.applyElicitationDecision({
      taskId: id("first"),
      action: "approve",
      ifSnapshot: reviewSnap1,
      decision: "approve",
    });
    expect(firstOutcome).toMatchObject({
      task_id: id("first"),
      status: "approved",
      new_status: "DONE",
      unlocked_task_ids: [id("second")],
    });
    expect("epic_completed" in firstOutcome).toBe(false);
    expect("epic_id" in firstOutcome).toBe(false);
    expect("next_steps" in firstOutcome).toBe(false);

    const reviewSnap2 = await moveToReview(id("second"));
    const secondOutcome = await ctx.service.applyElicitationDecision({
      taskId: id("second"),
      action: "approve",
      ifSnapshot: reviewSnap2,
      decision: "approve",
    });
    expect(secondOutcome).toMatchObject({
      task_id: id("second"),
      status: "approved",
      new_status: "DONE",
      unlocked_task_ids: [],
      epic_completed: true,
      epic_id: epic.id,
      next_steps: [
        expect.stringContaining("sync-board"),
        expect.stringMatching(/CHANGELOG\.md.*@scribe/),
        expect.stringMatching(/fresh chat session/i),
      ],
    });
  });

  it("runs best-effort post-approve auto-reindex after applyElicitationDecision commits and skips on approve_plan or error", async () => {
    vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
    await enableChatApproval();
    const { id } = await ctx.draft([plan("r1"), plan("r2")]);

    const file = join(ctx.root, "elicit.ts");
    await writeFile(file, "export const v = 1;\n");
    const store = new LocalStore(ctx.service.stateFile);
    await store.writeRaw((db) => indexProjectGraph(db, ctx.config.project_id, ctx.root));

    await ctx.manage("approve_plan", id("r1"));
    const snap1 = await moveToReview(id("r1"), ["elicit.ts"]);
    const brief = await ctx.service.callTool("session_brief", {});
    const planCard2 = brief.pending_approvals.find((c) => c.task_id === id("r2"));
    expect(planCard2?.approval_snapshot).toBeTruthy();
    if (!planCard2?.approval_snapshot) return;

    await writeFile(file, "export const v = 2;\nexport const added = 3;\n");
    const future = new Date(Date.now() + 2000);
    await utimes(file, future, future);
    vi.unstubAllEnvs();

    // approve_plan does not invoke post-approve auto-reindex.
    const inspectSpy = vi.spyOn(LocalStore.prototype, "inspect");
    await ctx.service.applyElicitationDecision({
      taskId: id("r2"),
      action: "approve_plan",
      ifSnapshot: planCard2.approval_snapshot,
      decision: "approve",
    });
    expect(inspectSpy).not.toHaveBeenCalled();

    // approve triggers auto-reindex and refreshes the stale graph.
    await ctx.service.applyElicitationDecision({
      taskId: id("r1"),
      action: "approve",
      ifSnapshot: snap1,
      decision: "approve",
    });
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    const staleAfter = await store.inspect(
      (db) =>
        checkGraphFreshness(db, ctx.config.project_id, [{ rootId: null, dir: ctx.root }]).stale,
    );
    expect(staleAfter).toBe(false);

    // Best-effort: inspect failure must not fail an already-committed approval.
    vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
    const snap2 = await moveToReview(id("r2"));
    vi.unstubAllEnvs();
    inspectSpy.mockClear();
    inspectSpy.mockRejectedValueOnce(new Error("reindex exploded"));
    const outcome2 = await ctx.service.applyHumanDecision({
      taskId: id("r2"),
      action: "approve",
      ifSnapshot: snap2,
      decision: "approve",
    });
    expect(outcome2).toMatchObject({ status: "approved", new_status: "DONE" });
    expect(inspectSpy).toHaveBeenCalledTimes(1);
  });
});
