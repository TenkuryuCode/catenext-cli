import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MCP_TOOLS, type McpToolOutput } from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type ElicitRequest, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { z } from "zod";
import { CONFIG_PATH } from "../core/config.js";
import { slow } from "../test-helpers/slow.js";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

const h = createStdioHarness("catenext-chat-approval-stdio-");

beforeAll(() => h.setupAll({ withGitTemplate: true }));
beforeEach(() => h.setupEach({ cloneGitTemplate: true }));
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

type ElicitReply =
  | { action: "accept"; content: { decision: "approve" | "revise" | "skip"; feedback?: string } }
  | { action: "decline" }
  | { action: "cancel" };

async function setApprovalModeInConfig(root: string, mode: "terminal" | "chat"): Promise<void> {
  const path = join(root, CONFIG_PATH);
  const config = parseDocument(await readFile(path, "utf8"));
  config.setIn(["approval", "mode"], mode);
  await writeFile(path, config.toString(), "utf8");
}

async function withElicitationMcp(
  opts: {
    role?: "orchestrator" | "worker" | "reviewer";
    elicitation?: boolean;
    onElicit?: (req: ElicitRequest) => Promise<ElicitReply> | ElicitReply;
  },
  run: (client: Client) => Promise<void>,
): Promise<void> {
  const client = new Client(
    { name: "claude-code-e2e", version: "2.1.331" },
    opts.elicitation === false ? {} : { capabilities: { elicitation: { form: {} } } },
  );
  if (opts.elicitation !== false && opts.onElicit) {
    const handler = opts.onElicit;
    client.setRequestHandler(ElicitRequestSchema, async (req) => handler(req));
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [h.entry, "mcp", "--root", h.root, "--role", opts.role ?? "orchestrator"],
    cwd: h.env.HOME,
    env: h.env,
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    await run(client);
  } finally {
    await client.close();
    await transport.close();
  }
}

async function callRequestApprovalRaw(client: Client, args: Record<string, unknown>) {
  const res = await client.callTool({ name: "request_approval", arguments: args });
  const first = z
    .object({ type: z.literal("text"), text: z.string() })
    .safeParse(Array.isArray(res.content) ? res.content[0] : undefined);
  return {
    isError: res.isError === true,
    text: first.success ? first.data.text : "",
    structured: res.structuredContent,
  };
}

function parseApprovalOutput(raw: {
  isError: boolean;
  text: string;
  structured: unknown;
}): McpToolOutput<"request_approval"> {
  expect(raw.isError).toBe(false);
  const payload = raw.structured ?? JSON.parse(raw.text);
  return MCP_TOOLS.request_approval.output.parse(payload);
}

function readHumanAudit(taskId: string) {
  return z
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
}

function getTaskStatus(taskId: string): string | undefined {
  return h
    .cliJson("get_project_board", ["board", "--task", taskId])
    .tasks.find((t) => t.id === taskId)?.status;
}

async function seedDraftAndReviewTasks(): Promise<{ draftId: string; reviewId: string }> {
  await h.seedProject(["claude-code"]);
  const { epic } = h.cliJson("create_epic", ["epic", "create", "Chat Approval E2E"]);
  const {
    created: [draftTask],
  } = h.cliJson("create_tasks", [
    "task",
    "create",
    "--epic",
    epic.id,
    "--title",
    "Draft plan task",
    "--prompt",
    "Implement plan A",
  ]);
  const {
    created: [reviewTask],
  } = h.cliJson("create_tasks", [
    "task",
    "create",
    "--epic",
    epic.id,
    "--title",
    "Review handoff task",
    "--prompt",
    "Implement feature B",
  ]);
  if (!draftTask || !reviewTask) throw new Error("Failed to seed tasks");

  // Move reviewTask through TODO -> IN_PROGRESS -> NEEDS_REVIEW via human gate + CLI claim/done.
  const reviewDraftSnap = h
    .cliJson("session_brief", ["brief"])
    .pending_approvals.find((c) => c.task_id === reviewTask.task_id)?.approval_snapshot;
  if (!reviewDraftSnap) throw new Error("Missing snapshot for reviewTask");
  await h.approveWithTty("approve_plan", reviewTask.task_id, reviewDraftSnap);
  const claimed = h.cliJson("claim_task", ["claim", reviewTask.task_id, "--isolation", "task"]);
  h.cliJson("complete_handoff", [
    "done",
    reviewTask.task_id,
    "--lease",
    claimed.lease_id,
    "--notes",
    "Implemented feature B",
    "--verify",
    "pnpm test: 3 passed, 0 failed",
  ]);

  return { draftId: draftTask.task_id, reviewId: reviewTask.task_id };
}

describe("CLI & MCP stdio E2E — chat approval via elicitation", () => {
  it(
    "accept+approve transitions DRAFT->TODO and NEEDS_REVIEW->DONE with elicitation audit over real stdio",
    async () => {
      const { draftId, reviewId } = await seedDraftAndReviewTasks();
      await setApprovalModeInConfig(h.root, "chat");

      const capturedRequests: ElicitRequest[] = [];
      await withElicitationMcp(
        {
          onElicit: (req) => {
            capturedRequests.push(req);
            return { action: "accept", content: { decision: "approve" } };
          },
        },
        async (client) => {
          const draftOut = parseApprovalOutput(
            await callRequestApprovalRaw(client, { task_id: draftId }),
          );
          expect(draftOut).toMatchObject({
            status: "approved",
            task_id: draftId,
            new_status: "TODO",
            approved: 1,
          });

          const reviewOut = parseApprovalOutput(
            await callRequestApprovalRaw(client, { task_id: reviewId }),
          );
          expect(reviewOut).toMatchObject({
            status: "approved",
            task_id: reviewId,
            new_status: "DONE",
            approved: 1,
          });
        },
      );

      expect(capturedRequests).toHaveLength(2);
      expect(capturedRequests[0]?.params.message).toContain(draftId.slice(0, 8));
      expect(capturedRequests[1]?.params.message).toContain(reviewId.slice(0, 8));

      expect(getTaskStatus(draftId)).toBe("TODO");
      expect(getTaskStatus(reviewId)).toBe("DONE");

      const draftEvents = readHumanAudit(draftId);
      expect(draftEvents.find((e) => e.event === "approve_plan")).toMatchObject({
        actor: "human",
        detail: {
          from: "DRAFT",
          to: "TODO",
          via: "elicitation",
          client_name: "claude-code-e2e",
          client_version: "2.1.331",
        },
      });

      const reviewEvents = readHumanAudit(reviewId);
      expect(reviewEvents.find((e) => e.event === "approve")).toMatchObject({
        actor: "human",
        detail: {
          from: "NEEDS_REVIEW",
          to: "DONE",
          via: "elicitation",
          client_name: "claude-code-e2e",
          client_version: "2.1.331",
        },
      });
    },
    slow(30_000),
  );

  it(
    "accept+revise validates feedback & NEEDS_REVIEW only, and records elicitation audit",
    async () => {
      const { draftId, reviewId } = await seedDraftAndReviewTasks();
      await setApprovalModeInConfig(h.root, "chat");

      let nextReply: ElicitReply = {
        action: "accept",
        content: { decision: "revise", feedback: "Cannot revise draft" },
      };

      await withElicitationMcp({ onElicit: () => nextReply }, async (client) => {
        // 1. Revise on DRAFT -> rejected
        const draftErr = await callRequestApprovalRaw(client, { task_id: draftId });
        expect(draftErr.isError).toBe(true);
        expect(getTaskStatus(draftId)).toBe("DRAFT");

        // 2. Revise with <5 chars feedback -> rejected
        nextReply = { action: "accept", content: { decision: "revise", feedback: "abc" } };
        const shortErr = await callRequestApprovalRaw(client, { task_id: reviewId });
        expect(shortErr.isError).toBe(true);
        expect(getTaskStatus(reviewId)).toBe("NEEDS_REVIEW");

        // 3. Valid revise on NEEDS_REVIEW -> REVISION_REQUESTED
        nextReply = {
          action: "accept",
          content: { decision: "revise", feedback: "Add regression tests for stdio" },
        };
        const okOut = parseApprovalOutput(
          await callRequestApprovalRaw(client, { task_id: reviewId }),
        );
        expect(okOut).toMatchObject({
          status: "revised",
          task_id: reviewId,
          new_status: "REVISION_REQUESTED",
          revised: 1,
        });
      });

      expect(getTaskStatus(reviewId)).toBe("REVISION_REQUESTED");
      const revEvent = readHumanAudit(reviewId).find((e) => e.event === "revision");
      expect(revEvent).toMatchObject({
        actor: "human",
        detail: {
          from: "NEEDS_REVIEW",
          to: "REVISION_REQUESTED",
          via: "elicitation",
          client_name: "claude-code-e2e",
          client_version: "2.1.331",
        },
      });
    },
    slow(30_000),
  );

  it(
    "decline, cancel, and skip return non-mutating outcomes with fallback hint",
    async () => {
      const { draftId } = await seedDraftAndReviewTasks();
      await setApprovalModeInConfig(h.root, "chat");

      let nextReply: ElicitReply = { action: "decline" };

      await withElicitationMcp({ onElicit: () => nextReply }, async (client) => {
        const declined = parseApprovalOutput(
          await callRequestApprovalRaw(client, { task_id: draftId }),
        );
        expect(declined).toMatchObject({
          status: "declined",
          task_id: draftId,
          fallback_hint: expect.stringContaining("1/2/3"),
        });

        nextReply = { action: "cancel" };
        const cancelled = parseApprovalOutput(
          await callRequestApprovalRaw(client, { task_id: draftId }),
        );
        expect(cancelled).toMatchObject({
          status: "cancelled",
          task_id: draftId,
          fallback_hint: expect.stringContaining("1/2/3"),
        });

        nextReply = { action: "accept", content: { decision: "skip" } };
        const skipped = parseApprovalOutput(
          await callRequestApprovalRaw(client, { task_id: draftId }),
        );
        expect(skipped).toMatchObject({
          status: "skipped",
          task_id: draftId,
          skipped: 1,
        });
      });

      expect(getTaskStatus(draftId)).toBe("DRAFT");
      expect(readHumanAudit(draftId).filter((e) => e.event !== "update")).toEqual([]);
    },
    slow(30_000),
  );

  it(
    "rejects with snapshot_changed when task mutates between elicitation render and accept",
    async () => {
      const { draftId } = await seedDraftAndReviewTasks();
      await setApprovalModeInConfig(h.root, "chat");

      await withElicitationMcp(
        {
          onElicit: () => {
            // Mutate task via separate CLI process while elicitation dialog is open.
            h.cli(["task", "update", draftId, "--title", "Mutated concurrently", "--json"]);
            return { action: "accept", content: { decision: "approve" } };
          },
        },
        async (client) => {
          const res = await callRequestApprovalRaw(client, { task_id: draftId });
          expect(res.isError).toBe(true);
          expect(res.text).toContain("Task berubah");
        },
      );

      expect(getTaskStatus(draftId)).toBe("DRAFT");
      expect(readHumanAudit(draftId).filter((e) => e.event !== "update")).toEqual([]);
    },
    slow(30_000),
  );

  it(
    "refuses with hint when approval.mode is terminal or client lacks elicitation capability, and hides tool from worker/reviewer",
    async () => {
      const { draftId } = await seedDraftAndReviewTasks();
      let elicitCount = 0;

      // 1. mode=terminal (default) -> refuses without eliciting
      await withElicitationMcp(
        {
          onElicit: () => {
            elicitCount++;
            return { action: "accept", content: { decision: "approve" } };
          },
        },
        async (client) => {
          const res = await callRequestApprovalRaw(client, { task_id: draftId });
          expect(res.isError).toBe(true);
          expect(res.text).toContain("Chat approval is disabled");
          expect(res.text).toContain("catenext approval mode chat");
        },
      );
      expect(elicitCount).toBe(0);

      // 2. mode=chat, client without elicitation capability -> fallback hint
      await setApprovalModeInConfig(h.root, "chat");
      await withElicitationMcp({ elicitation: false }, async (client) => {
        const res = await callRequestApprovalRaw(client, { task_id: draftId });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("does not advertise elicitation capability");
        expect(res.text).toContain("1/2/3");
        expect(res.text).not.toContain("catenext approve");
      });

      // 3. worker and reviewer roles cannot see or call request_approval
      for (const role of ["worker", "reviewer"] as const) {
        await withElicitationMcp({ role }, async (client) => {
          const { tools } = await client.listTools();
          expect(tools.map((t) => t.name)).not.toContain("request_approval");
          await expect(
            client.callTool({ name: "request_approval", arguments: { task_id: draftId } }),
          ).rejects.toThrow(/not found|unknown/i);
        });
      }

      expect(getTaskStatus(draftId)).toBe("DRAFT");
    },
    slow(30_000),
  );
});

it("reports cleanup verification failure as a warning on successful chat approval", async () => {
  const service = await h.seedProject(["claude-code"]);
  const { epic } = await service.callTool("create_epic", { title: "Epic chat" });
  const {
    created: [task],
  } = await service.callTool("create_tasks", {
    epic_id: epic.id,
    tasks: [{ ref: "chat", title: "Epic cleanup warning", prompt_instruction: "Fixture task" }],
  });
  if (!task) throw new Error("Missing task");
  const id = task.task_id;
  await service.callTool("manage_task", { action: "approve_plan", task_id: id });
  const path = join(h.root, CONFIG_PATH);
  await setApprovalModeInConfig(h.root, "chat");
  await writeFile(
    path,
    `${(await readFile(path, "utf8")).replace("mode: inplace", "mode: epic").trimEnd()}\ncleanup: { after: integrate }\nverify:\n  integrate: ${JSON.stringify([process.execPath, "-e", "process.exit(1)"])}\n`,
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
  await withElicitationMcp(
    { onElicit: () => ({ action: "accept", content: { decision: "approve" } }) },
    async (client) => {
      const out = parseApprovalOutput(await callRequestApprovalRaw(client, { task_id: id }));
      expect(out.results[0]).toMatchObject({
        status: "approved",
        new_status: "DONE",
        message: expect.stringContaining("Approval recorded"),
      });
    },
  );
  expect(getTaskStatus(id)).toBe("DONE");
  expect(h.git("worktree", "list", "--porcelain").replaceAll("\\", "/")).toContain(
    claim.worktree.path.replaceAll("\\", "/"),
  );
});
