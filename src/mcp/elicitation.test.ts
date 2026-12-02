import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatenextConfig, CatenextConfigSchema } from "@catenext/shared";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_PATH } from "../core/config.js";
import { CLAUDE_ASK_RULES, MCP_DENY } from "../platforms/claude-code/rules.js";
import { LocalService } from "../service/index.js";
import { ROLE_TOOLS } from "./catalog.js";
import {
  ELICITATION_REQUESTED_SCHEMA,
  FAST_RESPONSE_MESSAGE,
  FAST_RESPONSE_THRESHOLD_MS,
  handleRequestApproval,
} from "./handlers/approval.js";
import { createCatenextMcpServer } from "./server.js";
import type { JsonRpcMessage, JsonRpcRequest, McpTransport } from "./stdio.js";

const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const tempDirs: string[] = [];

function makeConfig(mode: "terminal" | "chat" = "chat"): CatenextConfig {
  return CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: PROJECT_ID,
    repo_name: "demo",
    approval: { mode },
  });
}

function writeConfigFile(root: string, mode: "terminal" | "chat" | "invalid"): void {
  mkdirSync(join(root, ".catenext"), { recursive: true });
  if (mode === "invalid") {
    writeFileSync(join(root, CONFIG_PATH), "schema_version: [broken\n", "utf8");
    return;
  }
  writeFileSync(
    join(root, CONFIG_PATH),
    [
      "schema_version: 1",
      `project_id: ${PROJECT_ID}`,
      "repo_name: demo",
      "approval:",
      `  mode: ${mode}`,
      "",
    ].join("\n"),
    "utf8",
  );
}

class MockTransport implements McpTransport {
  sent: JsonRpcMessage[] = [];
  onclose?: () => void;
  onerror?: (err: Error) => void;
  onparseerror?: () => void;
  onframeerror?: (err: Error) => void;
  onmessage?: (msg: unknown) => void;
  private responder?: (msg: JsonRpcRequest) => void;

  setServerRequestHandler(fn: (msg: JsonRpcRequest) => void): void {
    this.responder = fn;
  }

  async start(): Promise<void> {}
  async send(message: JsonRpcMessage): Promise<void> {
    this.sent.push(message);
    if ("method" in message && "id" in message) {
      this.responder?.(message);
    }
  }
  async close(): Promise<void> {
    this.onclose?.();
  }
  receive(msg: unknown): void {
    this.onmessage?.(msg);
  }
}

async function setupProject(mode: "terminal" | "chat" = "chat") {
  const root = mkdtempSync(join(tmpdir(), "catenext-elicit-"));
  tempDirs.push(root);
  writeConfigFile(root, mode);
  const config = makeConfig(mode);
  const human = new LocalService(root, config, "human");
  const agent = new LocalService(root, config, "agent");
  const epic = (await human.callTool("create_epic", { title: "Epic 1" })) as {
    epic: { id: string };
  };
  const created = (await human.callTool("create_tasks", {
    epic_id: epic.epic.id,
    tasks: [
      {
        ref: "plan-1",
        title: "Plan task ghp_123456789012345678901234567890123456\u0007\u202e",
        prompt_instruction:
          "Implement feature with token sk-ant-api03-secretvalue12345678901234567890",
        role: "backend",
        target_repo: "demo",
      },
      {
        ref: "review-1",
        title: "Review task",
        prompt_instruction: "Ready for review",
        role: "backend",
        target_repo: "demo",
      },
    ],
  })) as { created: Array<{ task_id: string }> };

  const draftId = created.created[0]?.task_id ?? "";
  const reviewId = created.created[1]?.task_id ?? "";

  // Move second task to NEEDS_REVIEW via human approve_plan + claim + complete_handoff
  await human.callTool("manage_task", { action: "approve_plan", task_id: reviewId });
  const claimed = (await agent.callTool("claim_task", { task_id: reviewId })) as {
    lease_id: string;
  };
  await agent.callTool("complete_handoff", {
    task_id: reviewId,
    lease_id: claimed.lease_id,
    handoff_summary: {
      git_branch: "feat/demo",
      last_commit_hash: "1234567",
      key_decisions: ["Done"],
      verification_command: "pnpm test: 10 passed, 0 failed",
      notes_for_next_agent: "Done",
      files_modified: ["src/a.ts"],
    },
  });

  return { root, config, human, agent, draftId, reviewId };
}

async function initServer(
  agent: LocalService,
  root: string,
  opts: {
    role?: "orchestrator" | "worker" | "reviewer";
    capabilities?: Record<string, unknown>;
    clientInfo?: { name?: string; version?: string };
    elicitationTimeoutMs?: number;
  } = {},
) {
  const transport = new MockTransport();
  const server = createCatenextMcpServer({
    version: "1.0.0",
    role: opts.role ?? "orchestrator",
    elicitationTimeoutMs: opts.elicitationTimeoutMs,
    context: async () => ({ ok: true, service: agent, root }),
  });
  await server.connect(transport);
  transport.receive({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: opts.capabilities ?? { elicitation: { form: {} } },
      clientInfo: opts.clientInfo ?? {
        name: "claude-code\u009b\u202e",
        version: "2.1.331\u0085",
      },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  return { server, transport };
}

async function callToolRpc(
  transport: MockTransport,
  id: number,
  name: string,
  args: Record<string, unknown>,
) {
  transport.receive({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  for (let i = 0; i < 40; i++) {
    const reply = transport.sent.find((m) => "id" in m && m.id === id);
    if (reply) return reply;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for reply ${id}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("request_approval via MCP elicitation", () => {
  it("exposes request_approval only to orchestrator and places it in permissions.ask & MCP_DENY", () => {
    expect(ROLE_TOOLS.orchestrator).toContain("request_approval");
    expect(ROLE_TOOLS.worker).not.toContain("request_approval");
    expect(ROLE_TOOLS.reviewer).not.toContain("request_approval");
    expect(MCP_DENY).toContain("mcp__catenext__request_approval");
    expect(CLAUDE_ASK_RULES).toContain("mcp__catenext__request_approval");
  });

  it("refuses worker role calling request_approval and keeps manage_task locked against agent", async () => {
    const { root, agent, draftId } = await setupProject("chat");
    const { server, transport } = await initServer(agent, root, { role: "worker" });

    const workerReply = await callToolRpc(transport, 2, "request_approval", { task_id: draftId });
    expect("error" in workerReply && workerReply.error.message).toContain("not found");

    await expect(
      agent.callTool("manage_task", { action: "approve_plan", task_id: draftId }),
    ).rejects.toMatchObject({ code: "human_approval_required" });

    await server.close();
  });

  it("re-reads config on every call and refuses when approval.mode is terminal or config is invalid", async () => {
    const { root, agent, draftId } = await setupProject("terminal");
    const { server, transport } = await initServer(agent, root);

    const termReply = await callToolRpc(transport, 2, "request_approval", { task_id: draftId });
    expect("result" in termReply && termReply.result.isError).toBe(true);
    expect("result" in termReply && JSON.stringify(termReply.result)).toContain(
      "Chat approval is disabled",
    );

    // Flip config on disk to invalid -> fail closed without restarting server.
    writeConfigFile(root, "invalid");
    const invalidReply = await callToolRpc(transport, 3, "request_approval", { task_id: draftId });
    expect("result" in invalidReply && invalidReply.result.isError).toBe(true);

    await server.close();
  });

  it("refuses with elicitation_unsupported when client lacks elicitation capability", async () => {
    const { root, agent, draftId } = await setupProject("chat");
    const { server, transport } = await initServer(agent, root, { capabilities: {} });

    const reply = await callToolRpc(transport, 2, "request_approval", { task_id: draftId });
    expect("result" in reply && reply.result.isError).toBe(true);
    expect("result" in reply && JSON.stringify(reply.result)).toContain(
      "does not advertise elicitation capability",
    );

    await server.close();
  });

  it("accept+approve transitions DRAFT->TODO and NEEDS_REVIEW->DONE with scrubbed message and sanitized audit", async () => {
    const { root, human, agent, draftId, reviewId } = await setupProject("chat");
    const { server, transport } = await initServer(agent, root);

    let capturedParams: Record<string, unknown> | undefined;
    transport.setServerRequestHandler((req) => {
      if ("method" in req && req.method === "elicitation/create") {
        capturedParams = req.params;
        transport.receive({
          jsonrpc: "2.0",
          id: req.id,
          result: { action: "accept", content: { decision: "approve" } },
        });
        // Duplicate/replay response for same ID must be ignored (single-use).
        transport.receive({
          jsonrpc: "2.0",
          id: req.id,
          result: { action: "accept", content: { decision: "approve" } },
        });
      }
    });

    const draftReply = await callToolRpc(transport, 2, "request_approval", { task_id: draftId });
    expect("result" in draftReply && draftReply.result.isError).toBeUndefined();
    const draftMsg = String(capturedParams?.message ?? "");
    expect(draftMsg).not.toContain("ghp_123456789012345678901234567890123456");
    expect(draftMsg).not.toContain("sk-ant-api03-secretvalue12345678901234567890");
    expect(draftMsg).not.toContain("\u0007");
    expect(draftMsg).not.toContain("\u202e");
    expect(capturedParams?.requestedSchema).toEqual(ELICITATION_REQUESTED_SCHEMA);

    const reviewReply = await callToolRpc(transport, 3, "request_approval", { task_id: reviewId });
    expect("result" in reviewReply && reviewReply.result.isError).toBeUndefined();

    const events = await human.readTaskEvents({ taskId: reviewId });
    const approveEvent = events.find((e) => e.event === "approve");
    expect(approveEvent?.actor).toBe("human");
    expect(approveEvent?.detail).toMatchObject({
      from: "NEEDS_REVIEW",
      to: "DONE",
      via: "elicitation",
      client_name: "claude-code",
      client_version: "2.1.331",
    });

    await server.close();
  });

  it("accept+revise validates feedback >=5 chars & NEEDS_REVIEW only, and records elicitation audit", async () => {
    const { root, human, agent, draftId, reviewId } = await setupProject("chat");
    const { server, transport } = await initServer(agent, root);

    // 1. Revise on DRAFT -> rejected
    transport.setServerRequestHandler((req) => {
      if ("method" in req && req.method === "elicitation/create") {
        transport.receive({
          jsonrpc: "2.0",
          id: req.id,
          result: { action: "accept", content: { decision: "revise", feedback: "Too short" } },
        });
      }
    });
    const draftRevise = await callToolRpc(transport, 2, "request_approval", { task_id: draftId });
    expect("result" in draftRevise && draftRevise.result.isError).toBe(true);

    // 2. Revise with <5 chars -> rejected
    transport.setServerRequestHandler((req) => {
      if ("method" in req && req.method === "elicitation/create") {
        transport.receive({
          jsonrpc: "2.0",
          id: req.id,
          result: { action: "accept", content: { decision: "revise", feedback: "abc" } },
        });
      }
    });
    const shortRevise = await callToolRpc(transport, 3, "request_approval", { task_id: reviewId });
    expect("result" in shortRevise && shortRevise.result.isError).toBe(true);

    // 3. Valid revise on NEEDS_REVIEW -> REVISION_REQUESTED
    transport.setServerRequestHandler((req) => {
      if ("method" in req && req.method === "elicitation/create") {
        transport.receive({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            action: "accept",
            content: { decision: "revise", feedback: "Add unit test for edge case" },
          },
        });
      }
    });
    const okRevise = await callToolRpc(transport, 4, "request_approval", { task_id: reviewId });
    expect("result" in okRevise && okRevise.result.isError).toBeUndefined();

    const events = await human.readTaskEvents({ taskId: reviewId });
    const revEvent = events.find((e) => e.event === "revision");
    expect(revEvent?.actor).toBe("human");
    expect(revEvent?.detail).toMatchObject({
      from: "NEEDS_REVIEW",
      to: "REVISION_REQUESTED",
      via: "elicitation",
      client_name: "claude-code",
      client_version: "2.1.331",
    });

    await server.close();
  });

  it("decline, cancel, skip, and timeout never mutate state", async () => {
    const { root, human, agent, draftId } = await setupProject("chat");
    const { server, transport } = await initServer(agent, root, { elicitationTimeoutMs: 40 });

    for (const [idx, res] of [
      [2, { action: "decline" }],
      [3, { action: "cancel" }],
      [4, { action: "accept", content: { decision: "skip" } }],
    ] as const) {
      transport.setServerRequestHandler((req) => {
        if ("method" in req && req.method === "elicitation/create") {
          transport.receive({ jsonrpc: "2.0", id: req.id, result: res });
        }
      });
      const reply = await callToolRpc(transport, idx, "request_approval", { task_id: draftId });
      expect("result" in reply && reply.result.isError).toBeUndefined();
    }

    // Timeout (no response)
    transport.setServerRequestHandler(() => {});
    const timeoutReply = await callToolRpc(transport, 5, "request_approval", {
      task_id: draftId,
    });
    expect("result" in timeoutReply && JSON.stringify(timeoutReply.result)).toContain(
      "elicitation_timeout",
    );

    const board = (await human.callTool("get_project_board", {})) as {
      tasks: Array<{ id: string; status: string }>;
    };
    expect(board.tasks.find((t) => t.id === draftId)?.status).toBe("DRAFT");

    await server.close();
  });

  it("detects snapshot_changed when task mutates while elicitation dialog is open", async () => {
    const { root, human, agent, draftId } = await setupProject("chat");
    const { server, transport } = await initServer(agent, root);

    transport.setServerRequestHandler((req) => {
      if ("method" in req && req.method === "elicitation/create") {
        // Mutate the task concurrently before the user accepts.
        void human
          .callTool("update_task", { task_id: draftId, title: "Mutated concurrently" })
          .then(() => {
            transport.receive({
              jsonrpc: "2.0",
              id: req.id,
              result: { action: "accept", content: { decision: "approve" } },
            });
          });
      }
    });

    const reply = await callToolRpc(transport, 2, "request_approval", { task_id: draftId });
    expect("result" in reply && reply.result.isError).toBe(true);
    expect("result" in reply && JSON.stringify(reply.result)).toContain("Task berubah");

    await server.close();
  });
});

describe("request_approval near-instant decline/cancel hint", () => {
  /** Fake clock advanced by the elicit stub, so no real delay is involved. */
  function timedElicit(elapsed: number[], responses: Array<{ action: string }>) {
    let t = 5000;
    let calls = 0;
    const elicit = async () => {
      const i = calls++;
      t += elapsed[i] ?? 0;
      return responses[i] ?? { action: "decline" };
    };
    return { elicit, now: () => t, calls: () => calls };
  }

  const cases: Array<[string, "declined" | "cancelled", number, boolean]> = [];
  for (const [action, status] of [
    ["decline", "declined"],
    ["cancel", "cancelled"],
  ] as const) {
    for (const [ms, flagged] of [
      [0, true],
      [FAST_RESPONSE_THRESHOLD_MS - 1, true],
      [FAST_RESPONSE_THRESHOLD_MS, false],
      [FAST_RESPONSE_THRESHOLD_MS + 1, false],
    ] as const) {
      cases.push([action, status, ms, flagged]);
    }
  }

  it.each(cases)("%s after %i ms -> %s, message=%s", async (action, status, ms, flagged) => {
    const { agent, human, draftId } = await setupProject("chat");
    const t = timedElicit([ms], [{ action }]);
    const out = await handleRequestApproval({
      service: agent,
      input: { task_id: draftId, all: false },
      hasElicitationCapability: true,
      elicit: t.elicit,
      now: t.now,
    });
    const r = out.results[0];
    expect(out.status).toBe(status);
    expect(r?.status).toBe(status);
    expect(r?.response_ms).toBe(ms);
    expect(r?.fallback_hint).toBeDefined();
    if (flagged) expect(r?.message).toBe(FAST_RESPONSE_MESSAGE);
    else expect(r?.message).toBeUndefined();
    expect(t.calls()).toBe(1);
    const board = (await human.callTool("get_project_board", {})) as {
      tasks: Array<{ id: string; status: string }>;
    };
    expect(board.tasks.find((x) => x.id === draftId)?.status).toBe("DRAFT");
  });

  it("fast message is static and contains no task text", async () => {
    const { agent, draftId } = await setupProject("chat");
    const t = timedElicit([1], [{ action: "decline" }]);
    const out = await handleRequestApproval({
      service: agent,
      input: { task_id: draftId, all: false },
      hasElicitationCapability: true,
      elicit: t.elicit,
      now: t.now,
    });
    const msg = out.results[0]?.message ?? "";
    expect(msg).toBe(FAST_RESPONSE_MESSAGE);
    expect(msg).not.toContain(draftId);
    expect(msg).not.toContain("Plan task");
  });

  it("over a real MCP round trip a fast decline stays DRAFT with exactly one elicitation", async () => {
    const { root, human, agent, draftId } = await setupProject("chat");
    const { server, transport } = await initServer(agent, root);
    let elicitations = 0;
    transport.setServerRequestHandler((req) => {
      if ("method" in req && req.method === "elicitation/create") {
        elicitations++;
        transport.receive({ jsonrpc: "2.0", id: req.id, result: { action: "decline" } });
      }
    });
    const reply = await callToolRpc(transport, 2, "request_approval", { task_id: draftId });
    expect("result" in reply && reply.result.isError).toBeUndefined();
    const text = "result" in reply ? JSON.stringify(reply.result) : "";
    expect(text).toContain("declined");
    expect(text).toContain("response_ms");
    expect(elicitations).toBe(1);
    const board = (await human.callTool("get_project_board", {})) as {
      tasks: Array<{ id: string; status: string }>;
    };
    expect(board.tasks.find((x) => x.id === draftId)?.status).toBe("DRAFT");
    await server.close();
  });

  it("batch: fast decline continues to the next card", async () => {
    const { agent } = await setupProject("chat");
    const t = timedElicit([1, 1], [{ action: "decline" }, { action: "decline" }]);
    const out = await handleRequestApproval({
      service: agent,
      input: { all: true },
      hasElicitationCapability: true,
      elicit: t.elicit,
      now: t.now,
    });
    expect(t.calls()).toBe(2);
    expect(out.results.map((r) => r.status)).toEqual(["declined", "declined"]);
    expect(out.results.every((r) => r.message === FAST_RESPONSE_MESSAGE)).toBe(true);
  });

  it("batch: fast cancel stops the batch", async () => {
    const { agent } = await setupProject("chat");
    const t = timedElicit([1, 1], [{ action: "cancel" }, { action: "decline" }]);
    const out = await handleRequestApproval({
      service: agent,
      input: { all: true },
      hasElicitationCapability: true,
      elicit: t.elicit,
      now: t.now,
    });
    expect(t.calls()).toBe(1);
    expect(out.results.map((r) => r.status)).toEqual(["cancelled"]);
    expect(out.results[0]?.message).toBe(FAST_RESPONSE_MESSAGE);
  });
});
