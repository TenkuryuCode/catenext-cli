import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpToolOutput } from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { slow } from "../test-helpers/slow.js";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

const h = createStdioHarness("catenext-approve-stdio-");

beforeAll(() => h.setupAll({ withGitTemplate: true }));
beforeEach(() => h.setupEach());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

describe("CLI dan MCP stdio lokal — approval & state sharing", () => {
  it(
    "conditionally approves exactly the presented plan and handoff, with no MCP writer",
    async () => {
      const manual = await h.initWorktreeProject();
      const manualId = await manual("Manual baseline");
      const { epic } = h.cliJson("create_epic", ["epic", "create", "Chat approval"]);
      const {
        created: [task],
      } = h.cliJson("create_tasks", [
        "task",
        "create",
        "--epic",
        epic.id,
        "--title",
        "Chat task",
        "--prompt",
        "First plan",
      ]);
      if (!task) throw new Error("Missing chat task");
      const id = task.task_id;
      const status = () =>
        h.cliJson("get_project_board", ["board", "--task", id]).tasks.map((row) => ({
          id: row.id,
          status: row.status,
        }));
      const snapshot = (brief: McpToolOutput<"session_brief">) => {
        const card = brief.pending_approvals.find((row) => row.task_id === id);
        if (!card?.approval_snapshot) throw new Error("Missing approval card snapshot");
        return card.approval_snapshot;
      };
      const approve = (kind: "task" | "review", digest: string) => [
        kind,
        "approve",
        id,
        "--if-snapshot",
        digest,
      ];
      const denied = (kind: "task" | "review", digest: string, code: string) => {
        const res = h.runCli(approve(kind, digest));
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(`[${code}]`);
      };
      const approved = async (kind: "task" | "review", digest: string) => {
        const { prompts, result } = await h.approveWithTty(
          kind === "task" ? "approve_plan" : "approve",
          id,
          digest,
        );
        expect(prompts).toEqual([]);
        return result;
      };
      const audit = (taskId: string) =>
        z
          .object({
            events: z.array(
              z.object({
                event: z.string(),
                actor: z.string(),
                detail: z.record(z.string(), z.unknown()),
              }),
            ),
          })
          .parse(JSON.parse(h.cli(["log", taskId, "--actor", "human", "--json"]))).events;
      const brief = () => h.cliJson("session_brief", ["brief"]);
      let first = "";
      await h.withMcp(["--role", "orchestrator", "--allow-crud"], async (client) => {
        first = snapshot(await h.mcp(client, "session_brief"));
        await expect(
          h.mcp(client, "manage_task", {
            task_id: id,
            action: "approve_plan",
            caller: "human",
            confirmed: true,
            approval_snapshot: first,
          }),
        ).rejects.toThrow(/catenext task approve/);
        await h.mcp(client, "update_task", { task_id: id, prompt_instruction: "Changed plan" });
      });
      denied("task", first, "snapshot_changed");
      denied("task", "bogus", "invalid_input");
      expect(audit(id)).toEqual([]);
      expect(status()).toEqual([{ id, status: "DRAFT" }]);
      const plan = snapshot(brief());
      denied("review", plan, "snapshot_changed");
      const noSnapshot = h.runCli(["task", "approve", id, "--json"]);
      expect(noSnapshot.status).toBe(1);
      expect(noSnapshot.stderr).toContain("--if-snapshot");
      const forceFlag = h.runCli([...approve("task", plan), "--force"]);
      expect(forceFlag.status).toBe(1);
      expect(forceFlag.stderr).toContain("--force");
      expect(status()).toEqual([{ id, status: "DRAFT" }]);
      // With --if-snapshot, orchestrator/agent-host CLI succeeds directly in non-TTY without --yes or prompt.
      const agentDirect = h.runCli([...approve("task", plan), "--json"], undefined, {
        env: { CLAUDECODE: "1" },
      });
      expect(agentDirect.status).toBe(0);
      expect(JSON.parse(agentDirect.stdout)).toMatchObject({ status: "TODO" });
      expect(status()).toEqual([{ id, status: "TODO" }]);
      // Replaying the same snapshot in non-TTY is refused.
      denied("task", plan, "snapshot_changed");
      await h.withMcp(["--role", "orchestrator"], async (client) => {
        await h.mcp(client, "manage_task", { task_id: id, action: "return_to_draft" });
      });
      denied("task", plan, "snapshot_changed");
      expect(status()).toEqual([{ id, status: "DRAFT" }]);
      expect((await approved("task", snapshot(brief()))).status).toBe("TODO");
      const submit = (taskId: string) => {
        const { lease_id } = h.cliJson("claim_task", ["claim", taskId, "--isolation", "task"]);
        const noVerify = h.runCli(["done", taskId, "--lease", lease_id, "--notes", "No verify"]);
        expect(noVerify.status).toBe(1);
        expect(noVerify.stderr).toContain("--verify");
        const cmdOnlyVerify = h.runCli([
          "done",
          taskId,
          "--lease",
          lease_id,
          "--notes",
          "Cmd only",
          "--verify",
          "pnpm test",
        ]);
        expect(cmdOnlyVerify.status).toBe(1);
        expect(cmdOnlyVerify.stderr).toContain("ringkasan hasil test nyata");
        expect(
          h.cliJson("complete_handoff", [
            "done",
            taskId,
            "--lease",
            lease_id,
            "--notes",
            "Fixture handoff",
            "--verify",
            "pnpm test: 3 passed, 0 failed",
          ]).status,
        ).toBe("NEEDS_REVIEW");
      };
      submit(id);
      const reviewCard = brief().pending_approvals.find((row) => row.task_id === id);
      expect(reviewCard).toMatchObject({
        branch: "main",
        commit: expect.any(String),
        verify_command: "pnpm test: 3 passed, 0 failed",
      });
      const review = snapshot(brief());
      await h.withMcp(["--role", "worker", "--allow-crud"], async (client) => {
        expect((await client.listTools()).tools.map(({ name }) => name)).not.toContain(
          "manage_task",
        );
        for (const action of ["approve_plan", "approve"]) {
          await expect(
            h.mcp(client, "manage_task", {
              action,
              task_id: id,
              caller: "human",
              role: "orchestrator",
              confirmed: true,
              approval_snapshot: review,
            }),
          ).rejects.toThrow(/Tool manage_task not found/);
        }
      });
      h.cli(["revise", id, "--feedback", "Review replacement handoff"]);
      submit(id);
      denied("review", review, "snapshot_changed");
      denied("review", "bogus", "invalid_input");
      expect(audit(id).filter(({ event }) => event === "approve")).toEqual([]);
      expect(status()).toEqual([{ id, status: "NEEDS_REVIEW" }]);
      const fresh = snapshot(brief());
      const scopedCard = h.cli([
        "review",
        "test-scoped",
        id,
        "--no-setup",
        "--cmd",
        `${JSON.stringify(process.execPath)} -e "console.log('Tests  2 passed (2)')"`,
      ]);
      expect(scopedCard).toContain("APPROVAL NEEDED");
      expect(scopedCard).toContain(`SHA:        ${reviewCard?.commit ?? ""}`);
      expect(scopedCard).toContain("Diff:");
      expect(scopedCard).toContain("test_scoped: OK · lulus: 2 passed, 0 failed, 0 skipped");
      expect(scopedCard).toContain(`approval_snapshot: ${fresh}`);
      expect(
        h
          .cliJson("session_brief", ["brief", "--verbose"])
          .pending_approvals.find((row) => row.task_id === id)?.options?.[0],
      ).toMatchObject({
        command_hint: `catenext review approve ${id} --if-snapshot ${fresh}`,
      });
      const reviewDirect = h.runCli([...approve("review", fresh), "--json"], undefined, {
        env: { CLAUDECODE: "1" },
      });
      expect(reviewDirect.status).toBe(0);
      expect(JSON.parse(reviewDirect.stdout)).toMatchObject({ status: "DONE" });
      denied("review", fresh, "snapshot_changed");
      expect(status()).toEqual([{ id, status: "DONE" }]);
      expect(audit(id).filter(({ detail }) => detail.dispatch === "conditional_cli")).toMatchObject(
        [
          { event: "approve", actor: "human", detail: { from: "NEEDS_REVIEW", to: "DONE" } },
          { event: "approve_plan", actor: "human", detail: { from: "DRAFT", to: "TODO" } },
          { event: "approve_plan", actor: "human", detail: { from: "DRAFT", to: "TODO" } },
        ],
      );
      submit(manualId);
      expect((await h.approveInProcess("approve", manualId)).status).toBe("DONE");
      expect(audit(manualId).every(({ detail }) => !("dispatch" in detail))).toBe(true);
    },
    slow(60_000),
  );

  it("catenext approve is an unknown command: exits non-zero and changes no task state", async () => {
    await h.initWorktreeProject();
    const { epic } = h.cliJson("create_epic", ["epic", "create", "Removed queue"]);
    const {
      created: [task],
    } = h.cliJson("create_tasks", [
      "task",
      "create",
      "--epic",
      epic.id,
      "--title",
      "Queue task",
      "--prompt",
      "Plan",
    ]);
    if (!task) throw new Error("Missing task");
    const id = task.task_id;
    const board = () =>
      h.cliJson("get_project_board", ["board", "--task", id]).tasks.map((t) => t.status);
    expect(board()).toEqual(["DRAFT"]);
    for (const env of [{}, { CLAUDECODE: "1" }] as Record<string, string>[]) {
      for (const args of [["approve"], ["approve", id], ["approve", "--watch"]]) {
        const res = h.runCli(args, "a\na\n", { env });
        expect(res.status).not.toBe(0);
        expect(`${res.stdout}${res.stderr}`).toMatch(
          /unknown command|too many arguments|unknown option/i,
        );
      }
    }
    expect(board()).toEqual(["DRAFT"]);
  });

  it(
    "berbagi state antar proses tanpa kredensial, remote Git, atau PR",
    async () => {
      h.git("init", "-b", "work");
      h.cli(["init", "--yes", "--platform", "claude-code"]);
      const launch = await h.readClaudeLaunch();
      expect(launch.command).not.toMatch(/npx/);
      // macOS tmpdir is /var -> /private/var; the CLI records the resolved module path.
      expect(launch.args).toEqual([
        await realpath(h.entry),
        "mcp",
        "--role",
        "orchestrator",
        "--platform",
        "claude-code",
        "--root",
        h.root,
      ]);
      h.cli(["verify", "--platform", "claude-code"]);
      await writeFile(join(h.root, "feature.ts"), "export const localWorkflowMarker = true;\n");
      h.git("add", "feature.ts");
      h.git(
        "-c",
        "user.name=Catenext Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "Local work",
      );
      expect(h.git("remote")).toBe("");

      // Same launch the IDE would use (absolute --root), from a different cwd.
      const launchArgs = launch.args;
      const client = new Client({ name: "test-stdio", version: "1.0.0" });
      const transport = new StdioClientTransport({
        command: launch.command,
        args: launchArgs,
        cwd: h.env.HOME,
        env: h.env,
        stderr: "pipe",
      });
      const workerClient = new Client({ name: "test-stdio-worker", version: "1.0.0" });
      const workerTransport = new StdioClientTransport({
        command: launch.command,
        args: launchArgs.map((arg, i) => (launchArgs[i - 1] === "--role" ? "worker" : arg)),
        cwd: h.env.HOME,
        env: h.env,
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      try {
        await client.connect(transport);
        await workerClient.connect(workerTransport);
        const { epic } = await h.mcp(client, "create_epic", { title: "Orkestrasi offline" });
        const plan = JSON.stringify([
          { ref: "first", title: "Kerja lokal", prompt_instruction: "Buat perubahan lokal" },
          {
            ref: "second",
            title: "Task dependen",
            prompt_instruction: "Baca handoff sebelumnya",
            depends_on: ["first"],
          },
        ]);
        const { created } = h.cliJson(
          "create_tasks",
          ["task", "create", "--epic", epic.id, "--file", "-"],
          plan,
        );
        const [first, second] = created;
        if (!first || !second) throw new Error("Expected two tasks");
        expect((await h.mcp(workerClient, "get_ready_tasks")).tasks).toEqual([]);
        const planDenied = await client.callTool({
          name: "manage_task",
          arguments: { action: "approve_plan", task_id: first.task_id },
        });
        expect(planDenied.isError).toBe(true);
        expect(planDenied.content).toContainEqual({
          type: "text",
          text: expect.stringContaining(`catenext task approve ${first.task_id}`),
        });
        expect((await h.approveInProcess("approve_plan", first.task_id)).status).toBe("TODO");
        expect((await h.approveInProcess("approve_plan", second.task_id)).status).toBe("TODO");
        const firstClaim = h.cliJson("claim_task", ["claim", first.task_id, "--isolation", "task"]);
        expect(firstClaim.task.status).toBe("IN_PROGRESS");
        expect(
          (
            await h.mcp(workerClient, "report_blocker", {
              lease_id: firstClaim.lease_id,
              task_id: first.task_id,
              category: "other",
              reason: "Menunggu keputusan lokal",
            })
          ).status,
        ).toBe("BLOCKED");
        expect(h.cliJson("manage_task", ["unblock", first.task_id]).status).toBe("TODO");
        const secondClaim = await h.mcp(workerClient, "claim_task", {
          task_id: first.task_id,
          isolation: "task",
        });
        const secret = "sk_live_abcdefghijklmnop";
        expect(
          h.cliJson("complete_handoff", [
            "done",
            first.task_id,
            "--lease",
            secondClaim.lease_id,
            "--notes",
            `STRIPE_SECRET=${secret}`,
            "--verify",
            "pnpm test: 3 passed, 0 failed",
          ]).status,
        ).toBe("NEEDS_REVIEW");
        expect((await h.mcp(workerClient, "get_ready_tasks")).tasks).toEqual([]);
        const reviewDenied = await client.callTool({
          name: "manage_task",
          arguments: { action: "approve", task_id: first.task_id },
        });
        expect(reviewDenied.isError).toBe(true);
        expect(reviewDenied.content).toContainEqual({
          type: "text",
          text: expect.stringContaining(`catenext review approve ${first.task_id}`),
        });
        expect((await h.mcp(workerClient, "get_ready_tasks")).tasks).toEqual([]);
        expect((await h.approveInProcess("approve", first.task_id)).status).toBe("DONE");
        const next = await h.mcp(workerClient, "claim_task", {
          task_id: second.task_id,
          isolation: "task",
          compact: false,
        });
        expect(next.dependencies[0]?.handoff_summary).toMatchObject({
          notes_for_next_agent: expect.stringContaining("[REDACTED:"),
        });
        expect(next.dependencies[0]?.handoff_summary).not.toHaveProperty("pull_request");
        expect(await readFile(join(h.root, ".catenext/catenext.sqlite"))).not.toContain(secret);

        await h.mcp(client, "save_repo_skill", {
          name: "workflow",
          when_to_use: "Saat bekerja lokal",
          content: "Tinjau board sebelum mengambil task.",
        });
        expect(h.cli(["skill", "load", "workflow"])).toContain("Tinjau board");
        expect(h.cli(["search", "localWorkflowMarker", "--source", "code", "--json"])).toContain(
          "feature.ts",
        );
        const logOut = JSON.parse(h.cli(["log", first.task_id, "--limit", "10", "--json"])) as {
          events: Array<{ event: string }>;
        };
        expect(logOut.events.map((e) => e.event)).toEqual([
          "approve",
          "handoff",
          "claim",
          "unblock",
          "blocker",
          "claim",
          "approve_plan",
        ]);
        const logFilters = [
          "log",
          first.task_id,
          "--event",
          "approve",
          "--actor",
          "human",
          "--since",
          "24h",
        ];
        const filtered = JSON.parse(h.cli([...logFilters, "--format", "json"])) as typeof logOut;
        expect(filtered.events.map((e) => e.event)).toEqual(["approve"]);
        expect(JSON.parse(h.cli([...logFilters, "--json"]))).toEqual(filtered);
        const [header, row, end] = h.cli([...logFilters, "--format", "csv"]).split("\r\n");
        expect(header).toContain("event,actor");
        expect(row).toContain(",approve,human,");
        expect(end).toBe("");
        expect(stderr).toContain("[catenext]");
      } finally {
        await workerClient.close();
        await workerTransport.close();
        await client.close();
        await transport.close();
      }
    },
    slow(30_000),
  );
});

it("keeps committed CLI approval successful when epic cleanup verification fails", async () => {
  const create = await h.initWorktreeProject();
  const id = await create("Epic cleanup warning");
  const config = join(h.root, ".catenext/config.yaml");
  await writeFile(
    config,
    `${(await readFile(config, "utf8")).replace("mode: inplace", "mode: epic").trimEnd()}\ncleanup: { after: integrate }\nverify:\n  integrate: ${JSON.stringify([process.execPath, "-e", "process.exit(1)"])}\n`,
  );
  const claim = h.cliJson("claim_task", ["claim", id]);
  if (!claim.worktree?.integration_branch) throw new Error("Missing epic checkout");
  h.git("-C", claim.worktree.path, "commit", "--allow-empty", "-m", "Task changes");
  h.cliJson(
    "complete_handoff",
    [
      "done",
      id,
      "--lease",
      claim.lease_id,
      "--notes",
      "Fixture handoff",
      "--verify",
      "pnpm test: 3 passed, 0 failed",
    ],
    claim.worktree.path,
  );
  const snap = h
    .cliJson("session_brief", ["brief"])
    .pending_approvals.find((card) => card.task_id === id)?.approval_snapshot;
  if (!snap) throw new Error("Missing handoff snapshot");
  const { result } = await h.approveWithTty("approve", id, snap);
  expect(result).toMatchObject({
    status: "DONE",
    cleanup_warning: expect.stringContaining("Approval recorded"),
  });
  expect(h.git("worktree", "list", "--porcelain").replaceAll("\\", "/")).toContain(
    claim.worktree.path.replaceAll("\\", "/"),
  );
});
