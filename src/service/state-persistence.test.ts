import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CatenextConfigSchema, LOCK_LEASE_MS } from "@catenext/shared";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { LocalService } from "./index.js";
import { createServiceContext, exec, handoff, plan, start } from "./test-helpers.js";

const ctx = createServiceContext();
let workerDir = "";
let workerBundle = "";

beforeAll(async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const sharedEntry = [
    resolve(here, "../../../../packages/shared/src/index.ts"),
    resolve(here, "../../shared/src/index.ts"),
  ].find((p) => existsSync(p));
  if (!sharedEntry) throw new Error("Source @catenext/shared tidak ditemukan.");

  workerDir = await mkdtemp(join(tmpdir(), "catenext-state-worker-"));
  workerBundle = join(workerDir, "worker.mjs");
  await build({
    stdin: {
      contents: `
        import { LocalService } from "./index.ts";
        const [root, configJson, name, inputJson] = process.argv.slice(2);
        const local = new LocalService(root, JSON.parse(configJson));
        try {
          const out = await local.callTool(name, JSON.parse(inputJson));
          console.log(JSON.stringify({ ok: true, out }));
        } catch (err) {
          console.log(JSON.stringify({ ok: false, code: err.code }));
        }
      `,
      resolveDir: here,
      loader: "ts",
    },
    outfile: workerBundle,
    bundle: true,
    format: "esm",
    mainFields: ["module", "main"],
    platform: "node",
    target: "node22",
    alias: {
      "@catenext/shared": sharedEntry,
    },
    banner: {
      js: 'import { createRequire as __catenextCreateRequire } from "node:module"; const require = __catenextCreateRequire(import.meta.url);',
    },
  });
});

afterAll(() => rmTemp(workerDir));
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService state persistence", () => {
  it(
    "serializes independent processes and persists winning task claim after restart",
    async () => {
      const { id } = await ctx.draft([plan("a"), plan("b")]);
      for (const ref of ["a", "b"]) await ctx.manage("approve_plan", id(ref));
      const configJson = JSON.stringify(ctx.config);
      const run = async (name: string, input: unknown) => {
        const { stdout } = await exec(
          process.execPath,
          [workerBundle, ctx.root, configJson, name, JSON.stringify(input)],
          { cwd: fileURLToPath(new URL("..", import.meta.url)) },
        );
        return JSON.parse(stdout);
      };
      const outcomes = await Promise.all([
        run("claim_task", { task_id: id("a") }),
        run("claim_task", { task_id: id("b") }),
        run("create_epic", { title: "Parallel epic A" }),
        run("create_epic", { title: "Parallel epic B" }),
      ]);
      expect(outcomes.slice(0, 2)).toContainEqual({ ok: false, code: "repo_busy" });
      expect(outcomes.slice(0, 2).filter((result) => result.ok)).toHaveLength(1);
      expect(outcomes.slice(2).every((result) => result.ok)).toBe(true);
      const { out } = await run("get_project_board", {});
      expect(
        out.tasks.filter((task: { status: string }) => task.status === "IN_PROGRESS"),
      ).toHaveLength(1);
      expect(out.epics.map((epic: { title: string }) => epic.title).sort()).toEqual([
        "Delivery",
        "Parallel epic A",
        "Parallel epic B",
      ]);
    },
    slow(20_000),
  );

  it(
    "persists parallel disjoint-scope inplace claims across independent processes up to max_parallel",
    async () => {
      const inplaceConfig = CatenextConfigSchema.parse({
        ...ctx.config,
        isolation: { mode: "inplace", max_parallel: 2, epic_branch: true },
      });
      const service = new LocalService(ctx.root, inplaceConfig);
      const { epic } = await service.callTool("create_epic", { title: "Parallel inplace" });
      const { created } = await service.callTool("create_tasks", {
        epic_id: epic.id,
        tasks: [
          plan("a", { scope_files: ["src/a.ts"] }),
          plan("b", { scope_files: ["src/b.ts"] }),
          plan("c", { scope_files: ["src/c.ts"] }),
        ],
      });
      const ids = new Map(created.map((row) => [row.ref, row.task_id]));
      for (const id of ids.values()) {
        await service.callTool("manage_task", { task_id: id, action: "approve_plan" });
      }
      const configJson = JSON.stringify(inplaceConfig);
      const run = async (name: string, input: unknown) => {
        const { stdout } = await exec(
          process.execPath,
          [workerBundle, ctx.root, configJson, name, JSON.stringify(input)],
          { cwd: fileURLToPath(new URL("..", import.meta.url)) },
        );
        return JSON.parse(stdout);
      };

      const outcomes = await Promise.all([
        run("claim_task", { task_id: ids.get("a") }),
        run("claim_task", { task_id: ids.get("b") }),
        run("claim_task", { task_id: ids.get("c") }),
      ]);
      expect(outcomes.filter((result) => result.ok)).toHaveLength(2);
      expect(outcomes.filter((result) => !result.ok)).toEqual([{ ok: false, code: "repo_busy" }]);

      const { out } = await run("get_project_board", {});
      expect(
        out.tasks.filter((task: { status: string }) => task.status === "IN_PROGRESS"),
      ).toHaveLength(2);
    },
    slow(20_000),
  );

  it.each([
    "{bad json",
    '{"version":42,"projects":{}}',
    '{"version":1,"projects":{"bad":{"tasks":[]}}}',
  ])("refuses corrupt/unknown state without changing bytes: %s", async (contents) => {
    await mkdir(dirname(ctx.service.stateFile), { recursive: true });
    await writeFile(ctx.service.stateFile, contents);
    await expect(
      ctx.service.callTool("create_epic", { title: "Must not overwrite" }),
    ).rejects.toMatchObject({ code: "corrupt_state" });
    expect(await readFile(ctx.service.stateFile, "utf8")).toBe(contents);
  });

  it("records task_events across task lifecycle transitions and rolls back on failure", async () => {
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 1000;
      return now;
    });

    await ctx.service.callTool("upsert_persona", { alias: "be", role: "backend" });
    const { id } = await ctx.draft([plan("alpha"), plan("beta")]);

    await ctx.manage("assign", id("alpha"), { agent_alias: "be" });
    await ctx.manage("approve_plan", id("alpha"));
    await ctx.manage("approve_plan", id("beta"));

    const firstClaim = await ctx.service.callTool("claim_task", {
      task_id: id("alpha"),
      agent_alias: "be",
      worktree: { session_id: randomUUID(), branch: "feat/alpha" },
    });
    await ctx.service.callTool("release_task", {
      task_id: id("alpha"),
      lease_id: firstClaim.lease_id,
    });

    const secondClaim = await ctx.service.callTool("claim_task", {
      task_id: id("alpha"),
      agent_alias: "be",
      worktree: { session_id: randomUUID(), branch: "feat/alpha" },
    });
    await ctx.service.callTool("report_blocker", {
      task_id: id("alpha"),
      lease_id: secondClaim.lease_id,
      category: "dependency_issue",
      reason: "Waiting for schema",
    });
    await ctx.manage("unblock", id("alpha"));

    const thirdClaim = await ctx.service.callTool("claim_task", {
      task_id: id("alpha"),
      agent_alias: "be",
      worktree: { session_id: randomUUID(), branch: "feat/alpha" },
    });
    // Failed handoff (branch_mismatch) must not emit a handoff event
    await expect(
      ctx.service.callTool("complete_handoff", {
        task_id: id("alpha"),
        lease_id: thirdClaim.lease_id,
        handoff_summary: handoff({ git_branch: "wrong/branch" }),
      }),
    ).rejects.toMatchObject({ code: "branch_mismatch" });

    await ctx.service.callTool("complete_handoff", {
      task_id: id("alpha"),
      lease_id: thirdClaim.lease_id,
      handoff_summary: handoff({ git_branch: "feat/alpha" }),
    });
    await ctx.manage("request_revision", id("alpha"), { feedback: "Add index test" });

    const fourthClaim = await ctx.service.callTool("claim_task", {
      task_id: id("alpha"),
      agent_alias: "be",
      worktree: { session_id: randomUUID(), branch: "feat/alpha" },
    });
    await ctx.service.callTool("complete_handoff", {
      task_id: id("alpha"),
      lease_id: fourthClaim.lease_id,
      handoff_summary: handoff({ git_branch: "feat/alpha" }),
    });
    await ctx.manage("approve", id("alpha"));

    // Claim beta and let lease expire so lease_expired is recorded when reclaimed
    await ctx.service.callTool("claim_task", { task_id: id("beta"), agent_alias: "be" });
    now += LOCK_LEASE_MS + 5_000;
    await ctx.service.callTool("claim_task", { task_id: id("beta"), agent_alias: "be" });

    const alphaEvents = await ctx.service.readTaskEvents({ taskId: id("alpha"), limit: 50 });
    expect(alphaEvents.map((e) => e.event)).toEqual([
      "approve",
      "handoff",
      "claim",
      "revision",
      "handoff",
      "claim",
      "unblock",
      "blocker",
      "claim",
      "release",
      "claim",
      "approve_plan",
      "assign",
    ]);
    expect(alphaEvents[0]).toMatchObject({
      task_id: id("alpha"),
      task_title: "Task alpha",
      actor: "human",
      detail: { from: "NEEDS_REVIEW", to: "DONE" },
    });
    expect(alphaEvents.find((e) => e.event === "blocker")).toMatchObject({
      actor: "be",
      note: "[dependency_issue] Waiting for schema",
    });

    const betaEvents = await ctx.service.readTaskEvents({ taskId: id("beta"), limit: 10 });
    expect(betaEvents.map((e) => e.event)).toEqual([
      "claim",
      "lease_expired",
      "claim",
      "approve_plan",
    ]);

    const limited = await new LocalService(ctx.root, ctx.config).readTaskEvents({ limit: 3 });
    expect(limited).toHaveLength(3);
  });

  it("exposes session_prefs.locale in session_brief and get_project_context when configured", async () => {
    const beforeBrief = await ctx.service.callTool("session_brief", {});
    const beforeCtx = await ctx.service.callTool("get_project_context", {});
    expect(beforeBrief.locale).toBeUndefined();
    expect(beforeCtx.locale).toBeUndefined();

    await ctx.service.ensureSeed({ locale: "id" });

    const afterBrief = await ctx.service.callTool("session_brief", {});
    const afterCtx = await ctx.service.callTool("get_project_context", {});
    expect(afterBrief.locale).toBe("id");
    expect(afterCtx.locale).toBe("id");
  });

  it("supports updateEpic, updateTask, setTaskDependencies, and cancelTask with DAG/safety/agent checks", async () => {
    await ctx.service.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["be"] });
    await ctx.service.callTool("upsert_persona", { alias: "fe", role: "frontend", repos: ["fe"] });
    const { epic, id } = await ctx.draft([plan("a"), plan("b", { depends_on: ["a"] }), plan("c")]);

    const updatedEpic = await ctx.service.updateEpic(epic.id, {
      title: "Delivery v2",
      description: "Updated scope",
    });
    expect(updatedEpic.title).toBe("Delivery v2");
    expect(updatedEpic.description).toBe("Updated scope");
    expect(updatedEpic.task_counts).toEqual({ DRAFT: 3 });

    // Trigger stale=true on b via complete -> approve -> request_revision on a
    await ctx.manage("approve_plan", id("a"));
    await ctx.manage("approve_plan", id("b"));
    const claimA = await ctx.service.callTool("claim_task", { task_id: id("a") });
    await ctx.service.callTool("complete_handoff", {
      task_id: id("a"),
      lease_id: claimA.lease_id,
      handoff_summary: handoff(),
    });
    await ctx.manage("approve", id("a"));
    const claimB = await ctx.service.callTool("claim_task", { task_id: id("b") });
    await ctx.service.callTool("complete_handoff", {
      task_id: id("b"),
      lease_id: claimB.lease_id,
      handoff_summary: handoff(),
    });
    await ctx.manage("request_revision", id("a"), { feedback: "Need extra test coverage" });

    const boardStale = await ctx.service.callTool("get_project_board", {});
    expect(boardStale.tasks.find((t) => t.id === id("b"))?.is_stale).toBe(true);

    // Update task b: clear stale, change title, prompt, persona, requires_approval
    const updatedB = await ctx.service.updateTask(id("b"), {
      title: "Task b updated",
      prompt_instruction: "Updated instructions",
      persona: "be",
      requires_approval: true,
      is_stale: false,
    });
    expect(updatedB.title).toBe("Task b updated");
    expect(updatedB.instruction).toBe("Updated instructions");
    expect(updatedB.persona).toBe("be");
    expect(updatedB.role).toBe("backend");
    expect(updatedB.requiresApproval).toBe(true);
    expect(updatedB.stale).toBe(false);

    // verify_command: set, then clear via MCP update_task null; persisted without the key
    const crud = new LocalService(ctx.root, ctx.config, "agent", { allowCrud: true });
    const withVerify = await ctx.service.updateTask(id("b"), { verify_command: "pnpm test" });
    expect(withVerify.verify_command).toBe("pnpm test");
    await crud.callTool("update_task", { task_id: id("b"), verify_command: null });
    const reopenedB = new LocalService(ctx.root, ctx.config);
    expect(await reopenedB.updateTask(id("b"), {})).not.toHaveProperty("verify_command");
    await expect(reopenedB.updateTask(id("b"), { verify_command: "" })).rejects.toBeDefined();

    // Reject persona/ctx.repo mismatch
    await expect(
      ctx.service.updateTask(id("c"), { target_repo: "be", persona: "fe" }),
    ).rejects.toMatchObject({ code: "persona_repo_mismatch" });

    // setTaskDependencies: reject missing dep and cycle, allow valid DAG change
    await expect(
      ctx.service.setTaskDependencies(id("c"), { depends_on: [randomUUID()] }),
    ).rejects.toMatchObject({ code: "dependency_not_found" });
    await expect(
      ctx.service.setTaskDependencies(id("a"), { depends_on: [id("b")] }),
    ).rejects.toMatchObject({ code: "dependency_cycle" });

    const depsC = await ctx.service.setTaskDependencies(id("c"), { depends_on: [id("a")] });
    expect(depsC.depends_on).toEqual([id("a")]);

    // cancelTask: block when other tasks depend on it, block when IN_PROGRESS
    await expect(ctx.service.cancelTask(id("a"))).rejects.toMatchObject({ code: "has_dependents" });

    await ctx.manage("approve_plan", id("c"));
    await ctx.service.setTaskDependencies(id("c"), { depends_on: [] });
    await ctx.service.callTool("claim_task", { task_id: id("c") });
    await expect(ctx.service.cancelTask(id("c"))).rejects.toMatchObject({ code: "task_locked" });

    // Cancel task b (NEEDS_REVIEW, no dependents)
    const cancelledB = await ctx.service.cancelTask(id("b"));
    expect(cancelledB).toEqual({
      task_id: id("b"),
      title: "Task b updated",
      previous_status: "NEEDS_REVIEW",
      cancelled: true,
    });

    const boardAfter = await ctx.service.callTool("get_project_board", {});
    expect(boardAfter.tasks.some((t) => t.id === id("b"))).toBe(false);

    // Audit events recorded for update, set_dependencies, cancel
    const bEvents = await ctx.service.readTaskEvents({ taskId: id("b"), limit: 10 });
    expect(bEvents.map((e) => e.event)).toContain("update");
    expect(bEvents.map((e) => e.event)).toContain("cancel");
    const cEvents = await ctx.service.readTaskEvents({ taskId: id("c"), limit: 10 });
    expect(cEvents.map((e) => e.event)).toContain("set_dependencies");

    // Agent caller is denied CRUD mutations
    const agent = new LocalService(ctx.root, ctx.config, "agent");
    for (const [name, args] of [
      ["update_epic", { epic_id: epic.id, title: "X" }],
      ["update_task", { task_id: id("a"), title: "X" }],
      ["cancel_task", { task_id: id("a") }],
      ["set_dependencies", { task_id: id("a"), depends_on: [] }],
    ] as const) {
      await expect(
        agent.callTool(name, { ...args, allowCrud: true, caller: "human" }),
      ).rejects.toMatchObject({ code: "permission_denied" });
    }
    await expect(agent.updateEpic(epic.id, { title: "X" })).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(agent.updateTask(id("a"), { title: "X" })).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(agent.cancelTask(id("a"))).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(agent.setTaskDependencies(id("a"), { depends_on: [] })).rejects.toMatchObject({
      code: "permission_denied",
    });
  });

  it("persists positions through reopening and uses insertion order for ties", async () => {
    const { epic, id } = await ctx.draft([plan("a"), plan("b"), plan("c")]);
    const agent = new LocalService(ctx.root, ctx.config, "agent", { allowCrud: true });
    expect(
      await agent.callTool("update_task", { task_id: id("c"), position: -0.25 }),
    ).toMatchObject({ position: -0.25 });
    expect(await ctx.service.updateTask(id("b"), { position: 0 })).toMatchObject({ position: 0 });
    const reopened = new LocalService(ctx.root, ctx.config);
    const board = await reopened.callTool("get_project_board", {});
    expect(board.tasks.map((task) => task.id)).toEqual([id("c"), id("a"), id("b")]);
    expect(await reopened.updateTask(id("c"), {})).toMatchObject({ position: -0.25 });
    const { created } = await reopened.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [plan("d")],
    });
    const appended = await reopened.callTool("get_project_board", {});
    expect(appended.tasks.map((task) => task.id)).toEqual([
      id("c"),
      id("a"),
      id("b"),
      created[0]?.task_id,
    ]);
    expect(await reopened.readTaskEvents({ taskId: id("c") })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "update",
          actor: "agent",
          detail: { fields: ["position"] },
        }),
      ]),
    );
  });

  it("resolves discoverable persona IDs only in their project and validates alias, ctx.repo and null", async () => {
    const be = { alias: "be", role: "backend", repos: ["be"] };
    await ctx.service.callTool("upsert_persona", be);
    await ctx.service.callTool("upsert_persona", { alias: "fe", role: "frontend", repos: ["fe"] });
    const other = await ctx.repo("be", randomUUID());
    await other.callTool("upsert_persona", be);
    const { personas } = await ctx.service.callTool("list_personas", {});
    const ownId = personas.find((persona) => persona.alias === "be")?.id;
    const feId = personas.find((persona) => persona.alias === "fe")?.id;
    const foreignId = (await other.callTool("list_personas", {})).personas.find(
      (persona) => persona.alias === "be",
    )?.id;
    if (!ownId || !feId || !foreignId) throw new Error("Persona IDs missing from test fixture");
    expect(ownId).not.toBe(foreignId);
    expect(ownId).toMatch(/^[0-9a-f-]{14}5[0-9a-f-]{21}$/);
    const { id } = await ctx.draft([plan("a", { target_repo: "be" })]);
    const task = id("a");
    const agent = new LocalService(ctx.root, ctx.config, "agent", { allowCrud: true });
    expect(
      await agent.callTool("update_task", { task_id: task, persona_id: ownId.toUpperCase() }),
    ).toMatchObject({ persona: "be", persona_id: ownId, role: "backend" });
    expect(
      await agent.callTool("update_task", { task_id: task, persona: "be", persona_id: ownId }),
    ).toMatchObject({ persona: "be" });
    for (const persona_id of [foreignId, randomUUID()]) {
      await expect(ctx.service.updateTask(task, { persona_id })).rejects.toMatchObject({
        code: "persona_not_found",
      });
    }
    await expect(
      ctx.service.updateTask(task, { persona: "fe", persona_id: ownId }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      ctx.service.updateTask(task, { persona: null, persona_id: ownId }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(ctx.service.updateTask(task, { persona_id: feId })).rejects.toMatchObject({
      code: "persona_repo_mismatch",
    });
    const reopened = new LocalService(ctx.root, ctx.config);
    expect((await reopened.callTool("list_personas", {})).personas).toEqual(personas);
    expect(await reopened.updateTask(task, {})).toMatchObject({ persona: "be" });
    expect(await agent.callTool("update_task", { task_id: task, persona_id: null })).toMatchObject({
      persona: null,
      persona_id: null,
      role: "backend",
    });
    await reopened.updateTask(task, { persona_id: ownId });
    expect(await reopened.updateTask(task, { persona: null })).toMatchObject({
      persona: null,
      role: "backend",
    });
    expect(await reopened.updateTask(task, { persona: null, persona_id: null })).toMatchObject({
      persona: null,
    });
  });

  it("preserves literal trailing hashes in outlines and exact section lookups", async () => {
    await ctx.service.callTool("save_document", {
      slug: "language-guide",
      title: "Language Guide",
      kind: "architecture",
      content: [
        "## C# setup",
        "Setup details.",
        "## C#",
        "Language details.",
        "## F# ###  ",
        "More details.",
        "## Usage ###",
        "## Notes##",
      ].join("\n"),
    });

    const outline = await ctx.service.callTool("get_document", {
      slug: "language-guide",
      outline_only: true,
    });
    expect(outline.outline).toEqual([
      { level: 2, title: "C# setup", line: 1 },
      { level: 2, title: "C#", line: 3 },
      { level: 2, title: "F#", line: 5 },
      { level: 2, title: "Usage", line: 7 },
      { level: 2, title: "Notes##", line: 8 },
    ]);

    await expect(
      ctx.service.callTool("get_document", { slug: "language-guide", section: "C#" }),
    ).resolves.toMatchObject({ section: "C#", content: "## C#\nLanguage details." });
    await expect(
      ctx.service.callTool("get_document", { slug: "language-guide", section: "F#" }),
    ).resolves.toMatchObject({ section: "F#", content: "## F# ###  \nMore details." });
  });

  it("supports outline_only and section extraction in get_document and compact delta handoffs in claim_task", async () => {
    const markdown = [
      "# Architecture",
      "",
      "High-level overview.",
      "",
      "```md",
      "# Not a real heading",
      "```",
      "",
      "## Auth Flow",
      "",
      "Uses JWT tokens.",
      "",
      "### Refresh Tokens",
      "",
      "Rotate every 7 days.",
      "",
      "## Database",
      "",
      "SQLite WAL mode.",
    ].join("\n");

    await ctx.service.callTool("save_document", {
      slug: "arch-doc",
      title: "Architecture",
      kind: "architecture",
      content: markdown,
    });

    const outlineDoc = await ctx.service.callTool("get_document", {
      slug: "arch-doc",
      outline_only: true,
    });
    expect(outlineDoc.content).toBe("");
    expect(outlineDoc.truncated).toBe(true);
    expect(outlineDoc.outline).toEqual([
      { level: 1, title: "Architecture", line: 1 },
      { level: 2, title: "Auth Flow", line: 9 },
      { level: 3, title: "Refresh Tokens", line: 13 },
      { level: 2, title: "Database", line: 17 },
    ]);

    const authSection = await ctx.service.callTool("get_document", {
      slug: "arch-doc",
      section: "auth flow",
    });
    expect(authSection.section).toBe("Auth Flow");
    expect(authSection.truncated).toBe(true);
    expect(authSection.content).toContain("## Auth Flow");
    expect(authSection.content).toContain("### Refresh Tokens");
    expect(authSection.content).not.toContain("## Database");
    expect(authSection.content.length).toBeLessThan(markdown.length);

    await expect(
      ctx.service.callTool("get_document", { slug: "arch-doc", section: "Missing" }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Compact delta handoffs in claim_task vs full default + on-demand lookup via get_project_context
    const { id } = await ctx.draft([plan("dep"), plan("main", { depends_on: ["dep"] })]);
    await ctx.manage("approve_plan", id("dep"));
    await ctx.manage("approve_plan", id("main"));
    const depClaim = await ctx.service.callTool("claim_task", { task_id: id("dep") });
    await ctx.service.callTool("complete_handoff", {
      task_id: id("dep"),
      lease_id: depClaim.lease_id,
      handoff_summary: handoff({
        files_modified: ["src/auth.ts"],
        key_decisions: ["Use JWT"],
        verification_command: "pnpm test: 5 passed, 0 failed",
        notes_for_next_agent: "Auth middleware ready.",
      }),
    });
    await ctx.manage("approve", id("dep"));

    const compactClaim = await ctx.service.callTool("claim_task", {
      task_id: id("main"),
      compact: true,
    });
    expect(compactClaim.dependencies).toHaveLength(1);
    expect(compactClaim.dependencies[0]?.handoff_summary).toBeUndefined();
    expect(compactClaim.dependencies[0]?.compact_handoff).toEqual({
      files_modified: ["src/auth.ts"],
      key_decisions: ["Use JWT"],
      notes_for_next_agent: "Auth middleware ready.",
    });

    // On-demand full lookup via get_project_context with compact: false and active lease_id
    const fullCtx = await ctx.service.callTool("get_project_context", {
      lease_id: compactClaim.lease_id,
      compact: false,
    });
    expect(fullCtx.recent_handoffs?.[0]?.handoff_summary).toMatchObject({
      git_branch: "feat/local",
      verification_command: "pnpm test: 5 passed, 0 failed",
    });

    // Explicit compact: false returns full handoff_summary
    await ctx.service.callTool("release_task", {
      task_id: id("main"),
      lease_id: compactClaim.lease_id,
    });
    const fullClaim = await ctx.service.callTool("claim_task", {
      task_id: id("main"),
      compact: false,
    });
    expect(fullClaim.dependencies[0]?.handoff_summary).toMatchObject({
      git_branch: "feat/local",
      verification_command: "pnpm test: 5 passed, 0 failed",
    });
    expect(fullClaim.dependencies[0]?.compact_handoff).toBeUndefined();
  });
});
