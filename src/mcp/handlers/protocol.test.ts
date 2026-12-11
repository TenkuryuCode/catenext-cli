import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CatenextConfigSchema, MCP_CRUD_TOOLS, type McpToolName } from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { stateFilePath } from "../../core/config.js";
import { LocalStore } from "../../db/store.js";
import { LocalService } from "../../service/index.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import {
  createCatenextMcpServer,
  inferPlatformFromClientName,
  resolveRuntimeContext,
  type ServerContext,
} from "../server.js";
import type { McpTransport } from "../stdio.js";
import {
  hasRootsCapability,
  hasRootsListChangedCapability,
  parseRootsListResult,
} from "./protocol.js";
import { createMcpTestHarness, jsonOf, TASK, textOf } from "./test-helpers.js";

/** Follow MCP `tools/list` cursors until absent so role catalogs are read in full. */
async function listAllTools(client: {
  listTools: (params?: { cursor?: string }) => Promise<{ tools: Tool[]; nextCursor?: string }>;
}): Promise<{ tools: Tool[] }> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...res.tools);
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return { tools };
}

const h = createMcpTestHarness();
const setup = h.setup.bind(h);
afterEach(() => h.teardown());

describe("MCP server — protocol versions, logging, CRUD & runtime", () => {
  it("returns structuredContent and outputSchema for MCP >= 2025-06-18 clients", async () => {
    const { client } = await setup((call) => {
      if (call.name === "session_brief") {
        return { ready: 2, blocked: 0, draft: 1, next: ["claim_task"] };
      }
      return { ok: 1 };
    });

    const { tools } = await listAllTools(client);
    const briefTool = tools.find((t) => t.name === "session_brief");
    expect(briefTool?.outputSchema).toEqual({ type: "object" });

    const okRes = await client.callTool({ name: "session_brief", arguments: {} });
    expect(okRes.structuredContent).toEqual({
      ready: 2,
      blocked: 0,
      draft: 1,
      next: ["claim_task"],
    });
    expect(okRes.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({ ready: 2, blocked: 0, draft: 1, next: ["claim_task"] }),
      },
    ]);

    const verboseRes = await client.callTool({
      name: "session_brief",
      arguments: { verbose: true },
    });
    expect(verboseRes.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({ ready: 2, blocked: 0, draft: 1, next: ["claim_task"] }),
      },
    ]);

    const errRes = await client.callTool({
      name: "claim_task",
      arguments: { task_id: "not-a-uuid" },
    });
    expect(errRes.isError).toBe(true);
    expect(errRes.structuredContent).toBeUndefined();
  });

  it("omits structuredContent and outputSchema for older protocol clients (< 2025-06-18)", async () => {
    const sent: unknown[] = [];
    const server = createCatenextMcpServer({
      version: "test",
      context: async () => ({
        ok: true,
        root: "/tmp",
        service: {
          async callTool() {
            return { ready: 1, blocked: 0, draft: 0 };
          },
        } as Extract<ServerContext, { ok: true }>["service"],
      }),
    });
    const transport: McpTransport = {
      async start() {},
      async close() {},
      async send(msg) {
        sent.push(msg);
      },
    };
    await server.connect(transport);
    // Wait deterministically for the response with a given JSON-RPC id (no fixed sleeps).
    const replyFor = async (id: number): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!sent.some((m) => (m as { id?: unknown }).id === id)) {
        if (Date.now() > deadline) throw new Error(`no response for id ${id}`);
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    await replyFor(1);
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    await replyFor(2);
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "session_brief", arguments: {} },
    });
    await replyFor(3);
    await server.close();

    const byId = (id: number) => sent.find((m) => (m as { id?: unknown }).id === id);
    const listReply = byId(2) as {
      result: { tools: Array<{ name: string; outputSchema?: unknown }> };
    };
    expect(listReply.result.tools.length).toBeGreaterThan(0);
    for (const tool of listReply.result.tools) {
      expect(tool.outputSchema).toBeUndefined();
    }

    const callReply = byId(3) as {
      result: {
        content: Array<{ type: string; text?: string }>;
        structuredContent?: unknown;
      };
    };
    expect(callReply.result.structuredContent).toBeUndefined();
    expect(callReply.result.content).toEqual([
      { type: "text", text: JSON.stringify({ ready: 1, blocked: 0, draft: 0 }) },
    ]);
  });

  it("supports logging/setLevel and emits structured notifications/message filtered by severity", async () => {
    const messages: Array<{ level: string; logger?: string; data: unknown }> = [];
    const { client } = await setup();

    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      messages.push({
        level: notification.params.level,
        logger: notification.params.logger,
        data: notification.params.data,
      });
    });

    await expect(
      client.setLoggingLevel("verbose" as Parameters<typeof client.setLoggingLevel>[0]),
    ).rejects.toMatchObject({ code: -32602 });

    await client.setLoggingLevel("warning");
    await client.callTool({ name: "session_brief", arguments: {} });
    await client.callTool({ name: "claim_task", arguments: { task_id: "not-a-uuid" } });

    await new Promise((r) => setTimeout(r, 15));
    expect(messages).toEqual([
      {
        level: "warning",
        logger: "catenext.mcp",
        data: { event: "tools/call", tool: "claim_task", ok: false },
      },
    ]);

    messages.length = 0;
    await client.setLoggingLevel("debug");
    await client.subscribeResource({ uri: "catenext://documents/sync-board" });
    await client.callTool({ name: "session_brief", arguments: {} });

    await new Promise((r) => setTimeout(r, 15));
    expect(messages).toEqual([
      {
        level: "info",
        logger: "catenext.mcp",
        data: { event: "logging/setLevel", level: "debug" },
      },
      {
        level: "debug",
        logger: "catenext.mcp",
        data: { event: "resources/subscribe", uri: "catenext://documents/sync-board" },
      },
      {
        level: "info",
        logger: "catenext.mcp",
        data: { event: "tools/call", tool: "session_brief", ok: true },
      },
    ]);
  });

  it("enables CRUD only on opted-in non-worker/non-reviewer launches and keeps approvals human-only", async () => {
    const blockedProfiles: Array<{
      role?: "orchestrator" | "worker" | "reviewer";
      allowCrud?: boolean;
    }> = [
      { role: undefined, allowCrud: false },
      { role: "orchestrator", allowCrud: false },
      { role: "worker", allowCrud: true },
      { role: "reviewer", allowCrud: true },
    ];
    for (const profile of blockedProfiles) {
      const { client } = await setup(undefined, undefined, profile.role, profile.allowCrud);
      const { tools } = await listAllTools(client);
      for (const name of MCP_CRUD_TOOLS) {
        expect(tools.some((tool) => tool.name === name)).toBe(false);
        await expect(
          client.callTool({
            name,
            arguments: {
              task_id: TASK,
              epic_id: TASK,
              title: "Denied edit",
              depends_on: [],
              allowCrud: true,
              caller: "human",
              role: "orchestrator",
            },
          }),
        ).rejects.toThrow(`Tool ${name} not found`);
      }
      await h.close?.();
      h.close = undefined;
      if (h.root) {
        await rmTemp(h.root);
        h.root = undefined;
      }
    }

    const defaultCrud = await setup(undefined, undefined, undefined, true);
    expect((await listAllTools(defaultCrud.client)).tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining([...MCP_CRUD_TOOLS]),
    );
    await h.close?.();
    h.close = undefined;
    if (h.root) {
      await rmTemp(h.root);
      h.root = undefined;
    }

    const repoDir = await mkdtemp(join(tmpdir(), "catenext-mcp-crud-"));
    try {
      await mkdir(join(repoDir, ".catenext"), { recursive: true });
      const config = CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: randomUUID(),
        repo_name: "app",
        state_file: ".catenext/catenext.sqlite",
      });
      await writeFile(
        join(repoDir, ".catenext/config.yaml"),
        `schema_version: 1\nproject_id: ${config.project_id}\nrepo_name: app\nstate_file: .catenext/catenext.sqlite\n`,
        "utf8",
      );
      const human = new LocalService(repoDir, config, "human");
      await human.ensureSeed();
      const service = new LocalService(repoDir, config, "agent", { allowCrud: true });

      const server = createCatenextMcpServer({
        version: "test",
        context: async () => ({ ok: true, service, root: repoDir }),
        role: "orchestrator",
        allowCrud: true,
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "claude-code", version: "1.0.0" });
      const transport: McpTransport = {
        async start() {
          a.onmessage = transport.onmessage;
          a.onclose = transport.onclose;
          await a.start();
        },
        close: () => a.close(),
        send: (msg) => a.send("error" in msg ? { ...msg, id: msg.id ?? undefined } : msg),
      };
      await Promise.all([server.connect(transport), client.connect(b)]);
      const callJson = async <T>(name: McpToolName, args: Record<string, unknown>): Promise<T> => {
        const res = await client.callTool({ name, arguments: args });
        if (res.isError) throw new Error(textOf(res));
        return JSON.parse(textOf(res)) as T;
      };
      try {
        expect((await listAllTools(client)).tools.map(({ name }) => name)).toEqual(
          expect.arrayContaining([...MCP_CRUD_TOOLS]),
        );

        const { epic } = await callJson<{ epic: { id: string } }>("create_epic", {
          title: "Fixture epic",
        });
        const { created } = await callJson<{ created: Array<{ task_id: string }> }>(
          "create_tasks",
          {
            epic_id: epic.id,
            tasks: [
              { ref: "a", title: "Fixture A", prompt_instruction: "Build fixture A" },
              { ref: "b", title: "Fixture B", prompt_instruction: "Build fixture B" },
            ],
          },
        );
        const [taskA, taskB] = created;
        if (!taskA || !taskB) throw new Error("Fixture tasks missing");

        const updatedEpic = await callJson<{ epic: { title: string } }>("update_epic", {
          epic_id: epic.id,
          title: "Updated epic",
        });
        expect(updatedEpic.epic.title).toBe("Updated epic");

        expect(
          await callJson("update_task", {
            task_id: taskA.task_id,
            title: "Updated task",
            requires_approval: false,
            status: "DONE",
          }),
        ).toMatchObject({ task_id: taskA.task_id, title: "Updated task", status: "DRAFT" });

        expect(
          await callJson("set_dependencies", {
            task_id: taskB.task_id,
            depends_on: [taskA.task_id],
          }),
        ).toEqual({
          task_id: taskB.task_id,
          depends_on: [taskA.task_id],
        });

        const cycleRes = await client.callTool({
          name: "set_dependencies",
          arguments: { task_id: taskA.task_id, depends_on: [taskB.task_id] },
        });
        expect(cycleRes.isError).toBe(true);
        expect(textOf(cycleRes)).toMatch(/melingkar/);

        const blockedCancel = await client.callTool({
          name: "cancel_task",
          arguments: { task_id: taskA.task_id },
        });
        expect(blockedCancel.isError).toBe(true);
        expect(textOf(blockedCancel)).toMatch(/dependensi/);

        for (const action of ["approve_plan", "approve"]) {
          const denied = await client.callTool({
            name: "manage_task",
            arguments: { task_id: taskA.task_id, action, caller: "human" },
          });
          expect(denied.isError).toBe(true);
          expect(textOf(denied)).toMatch(/catenext (task|review) approve/);
        }

        expect(await callJson("cancel_task", { task_id: taskB.task_id })).toMatchObject({
          task_id: taskB.task_id,
          cancelled: true,
        });

        const store = new LocalStore(stateFilePath(repoDir, config));
        const events = await store.readTaskEvents(config.project_id, { actor: "agent" });
        expect(events.map((e) => ({ event: e.event, actor: e.actor }))).toEqual(
          expect.arrayContaining(
            ["update", "set_dependencies", "cancel"].map((event) => ({ event, actor: "agent" })),
          ),
        );
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      await rmTemp(repoDir);
    }
  });

  it("infers host platform from MCP clientInfo.name and resolves runtime context", () => {
    expect(inferPlatformFromClientName("antigravity")).toBe("antigravity");
    expect(inferPlatformFromClientName("OpenCode CLI")).toBe("opencode");
    expect(inferPlatformFromClientName("claude-code")).toBe("claude-code");
    expect(inferPlatformFromClientName("cursor-vscode")).toBe("cursor");
    expect(inferPlatformFromClientName("openai-codex")).toBe("codex");
    expect(inferPlatformFromClientName("Visual Studio Code")).toBe("vscode");
    expect(inferPlatformFromClientName("windsurf")).toBe("windsurf");
    expect(inferPlatformFromClientName("custom-unknown-client")).toBeUndefined();
    expect(inferPlatformFromClientName(undefined)).toBeUndefined();

    expect(resolveRuntimeContext(undefined, { name: "antigravity", version: "0.4.2" })).toEqual({
      platform: "antigravity",
      client_name: "antigravity",
      client_version: "0.4.2",
      subagent_dir: join(".agents", "agents"),
    });
    expect(resolveRuntimeContext("cursor", { name: "claude-code", version: "1.2.3" })).toEqual({
      platform: "cursor",
      client_name: "claude-code",
      client_version: "1.2.3",
      subagent_dir: join(".cursor", "agents"),
    });
    expect(resolveRuntimeContext(undefined, { name: "custom-harness", version: "9.0.0" })).toEqual({
      client_name: "custom-harness",
      client_version: "9.0.0",
    });
    expect(
      resolveRuntimeContext(undefined, {
        name: "antigravity\u0000\u001b\n\t",
        version: "1.0.0\u0007\u007f",
      }),
    ).toEqual({
      platform: "antigravity",
      client_name: "antigravity",
      client_version: "1.0.0",
      subagent_dir: join(".agents", "agents"),
    });
    expect(
      resolveRuntimeContext(undefined, {
        name: "\u0000\u001f\u007f",
        version: "\n\r\t",
      }),
    ).toBeUndefined();
    expect(resolveRuntimeContext(undefined, undefined)).toBeUndefined();
  });

  it("exposes runtime in session_brief and get_project_context from --platform or clientInfo", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "catenext-mcp-runtime-"));
    try {
      const config = CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: randomUUID(),
        repo_name: "runtime-repo",
        stack: ["typescript"],
      });
      const service = new LocalService(repoDir, config, "agent");

      // Case 1: --platform omitted -> inferred from initialize.params.clientInfo
      const inferredServer = createCatenextMcpServer({
        version: "test",
        role: "orchestrator",
        context: async () => ({ ok: true, service, root: repoDir }),
      });
      const [a1, b1] = InMemoryTransport.createLinkedPair();
      const client1 = new Client({ name: "antigravity", version: "0.4.2" });
      const t1: McpTransport = {
        async start() {
          a1.onmessage = t1.onmessage;
          a1.onclose = t1.onclose;
          await a1.start();
        },
        close: () => a1.close(),
        send: (msg) => a1.send("error" in msg ? { ...msg, id: msg.id ?? undefined } : msg),
      };
      await Promise.all([inferredServer.connect(t1), client1.connect(b1)]);
      try {
        const briefRes = await client1.callTool({ name: "session_brief", arguments: {} });
        const briefJson = jsonOf<{
          runtime?: unknown;
          repo_root?: string;
          repo_name?: string;
        }>(briefRes);
        expect(briefJson.runtime).toEqual({
          platform: "antigravity",
          client_name: "antigravity",
          client_version: "0.4.2",
          subagent_dir: join(".agents", "agents"),
        });
        expect(briefJson.repo_root).toBe(repoDir);
        expect(briefJson.repo_name).toBe("runtime-repo");

        const ctxRes = await client1.callTool({ name: "get_project_context", arguments: {} });
        const ctxJson = jsonOf<{
          runtime?: unknown;
          repo_root?: string;
          repo_name?: string;
        }>(ctxRes);
        expect(ctxJson.runtime).toEqual({
          platform: "antigravity",
          client_name: "antigravity",
          client_version: "0.4.2",
          subagent_dir: join(".agents", "agents"),
        });
        expect(ctxJson.repo_root).toBe(repoDir);
        expect(ctxJson.repo_name).toBe("runtime-repo");
      } finally {
        await client1.close();
        await inferredServer.close();
      }

      // Case 2: explicit --platform overrides clientInfo.name
      const explicitServer = createCatenextMcpServer({
        version: "test",
        role: "orchestrator",
        platform: "cursor",
        context: async () => ({ ok: true, service, root: repoDir }),
      });
      const [a2, b2] = InMemoryTransport.createLinkedPair();
      const client2 = new Client({ name: "claude-code", version: "1.2.3" });
      const t2: McpTransport = {
        async start() {
          a2.onmessage = t2.onmessage;
          a2.onclose = t2.onclose;
          await a2.start();
        },
        close: () => a2.close(),
        send: (msg) => a2.send("error" in msg ? { ...msg, id: msg.id ?? undefined } : msg),
      };
      await Promise.all([explicitServer.connect(t2), client2.connect(b2)]);
      try {
        const briefRes = await client2.callTool({ name: "session_brief", arguments: {} });
        const briefJson = jsonOf<{ runtime?: unknown }>(briefRes);
        expect(briefJson.runtime).toEqual({
          platform: "cursor",
          client_name: "claude-code",
          client_version: "1.2.3",
          subagent_dir: join(".cursor", "agents"),
        });
      } finally {
        await client2.close();
        await explicitServer.close();
      }

      // Case 3: control characters in initialize.params.clientInfo are stripped end-to-end
      const sanitizedServer = createCatenextMcpServer({
        version: "test",
        role: "orchestrator",
        context: async () => ({ ok: true, service, root: repoDir }),
      });
      const [a3, b3] = InMemoryTransport.createLinkedPair();
      const client3 = new Client({
        name: "antigravity\u0000\u001b\n\r\t",
        version: "0.4.2\u0007\u007f",
      });
      const t3: McpTransport = {
        async start() {
          a3.onmessage = t3.onmessage;
          a3.onclose = t3.onclose;
          await a3.start();
        },
        close: () => a3.close(),
        send: (msg) => a3.send("error" in msg ? { ...msg, id: msg.id ?? undefined } : msg),
      };
      await Promise.all([sanitizedServer.connect(t3), client3.connect(b3)]);
      try {
        const briefRes = await client3.callTool({ name: "session_brief", arguments: {} });
        const briefJson = jsonOf<{ runtime?: unknown }>(briefRes);
        expect(briefJson.runtime).toEqual({
          platform: "antigravity",
          client_name: "antigravity",
          client_version: "0.4.2",
          subagent_dir: join(".agents", "agents"),
        });
      } finally {
        await client3.close();
        await sanitizedServer.close();
      }
    } finally {
      await rmTemp(repoDir);
    }
  });

  it("detects MCP client roots capabilities and parses roots/list file URIs safely", async () => {
    expect(hasRootsCapability(undefined)).toBe(false);
    expect(hasRootsCapability({})).toBe(false);
    expect(hasRootsCapability({ roots: true as unknown as Record<string, unknown> })).toBe(false);
    expect(hasRootsCapability({ roots: {} })).toBe(true);
    expect(hasRootsCapability({ roots: { listChanged: false } })).toBe(true);
    expect(hasRootsCapability({ roots: { listChanged: true } })).toBe(true);

    expect(hasRootsListChangedCapability(undefined)).toBe(false);
    expect(hasRootsListChangedCapability({})).toBe(false);
    expect(hasRootsListChangedCapability({ roots: {} })).toBe(false);
    expect(hasRootsListChangedCapability({ roots: { listChanged: false } })).toBe(false);
    expect(hasRootsListChangedCapability({ roots: { listChanged: true } })).toBe(true);

    const sandbox = await mkdtemp(join(tmpdir(), "catenext-roots-parse-"));
    try {
      const dirA = resolve(sandbox, "catenext roots a");
      const dirB = resolve(sandbox, "catenext-roots-b");
      const dirALink = resolve(sandbox, "catenext-roots-a-link");
      const regularFile = resolve(sandbox, "not-a-dir.txt");
      const missingDir = resolve(sandbox, "does-not-exist");
      await mkdir(dirA, { recursive: true });
      await mkdir(dirB, { recursive: true });
      await writeFile(regularFile, "hello", "utf8");
      await symlink(dirA, dirALink);

      const localhostUrl = new URL(pathToFileURL(dirB).href);
      localhostUrl.hostname = "localhost";

      expect(
        parseRootsListResult({
          roots: [
            { uri: pathToFileURL(dirA).href, name: "A" },
            { uri: pathToFileURL(dirA).href, name: "A-dup" },
            { uri: pathToFileURL(dirALink).href, name: "A-symlink-dup" },
            { uri: "https://example.com/not-local" },
            { uri: "not-a-valid-uri" },
            { uri: "file:///bad\0path" },
            { uri: "file://attacker/share" },
            { uri: "file://10.0.0.1/share" },
            { uri: "file://evil.example.com/tmp" },
            { uri: `file://user@localhost${dirB}` },
            { uri: "file:////attacker/share" },
            { uri: "file:///%5C%5Cattacker%5Cshare" },
            { uri: pathToFileURL(regularFile).href, name: "file-not-dir" },
            { uri: pathToFileURL(missingDir).href, name: "missing" },
            { uri: localhostUrl.href, name: "B-localhost" },
          ],
        }),
      ).toEqual([dirA, dirB]);
      expect(parseRootsListResult(null)).toEqual([]);
      expect(parseRootsListResult({ roots: "invalid" })).toEqual([]);
    } finally {
      await rmTemp(sandbox);
    }
  });

  it("queries roots/list after initialize and refreshes on notifications/roots/list_changed", async () => {
    const repoA = await mkdtemp(join(tmpdir(), "catenext-roots-a-"));
    const repoB = await mkdtemp(join(tmpdir(), "catenext-roots-b-"));
    try {
      const configA = CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: randomUUID(),
        repo_name: "repo-alpha",
        stack: ["typescript"],
      });
      const configB = CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: randomUUID(),
        repo_name: "repo-beta",
        stack: ["typescript"],
      });
      const serviceA = new LocalService(repoA, configA, "agent");
      const serviceB = new LocalService(repoB, configB, "agent");

      let activeRoots = [{ uri: pathToFileURL(repoA).href, name: "alpha" }];
      const rootsSeen: Array<readonly string[]> = [];

      const server = createCatenextMcpServer({
        version: "test",
        role: "orchestrator",
        onRootsChanged: (roots) => {
          rootsSeen.push(roots);
        },
        context: async (clientRoots) => {
          const first = clientRoots?.[0];
          if (first === resolve(repoA)) return { ok: true, service: serviceA, root: repoA };
          if (first === resolve(repoB)) return { ok: true, service: serviceB, root: repoB };
          return { ok: false, error: `unexpected roots: ${JSON.stringify(clientRoots)}` };
        },
      });

      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "antigravity", version: "1.0.0" },
        { capabilities: { roots: { listChanged: true } } },
      );
      client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: activeRoots }));
      const transport: McpTransport = {
        async start() {
          a.onmessage = transport.onmessage;
          a.onclose = transport.onclose;
          await a.start();
        },
        close: () => a.close(),
        send: (msg) => a.send("error" in msg ? { ...msg, id: msg.id ?? undefined } : msg),
      };

      await Promise.all([server.connect(transport), client.connect(b)]);
      try {
        const briefA = jsonOf<{ repo_root?: string; repo_name?: string }>(
          await client.callTool({ name: "session_brief", arguments: {} }),
        );
        expect(briefA.repo_root).toBe(repoA);
        expect(briefA.repo_name).toBe("repo-alpha");

        const ctxA = jsonOf<{ repo_root?: string; repo_name?: string }>(
          await client.callTool({ name: "get_project_context", arguments: {} }),
        );
        expect(ctxA.repo_root).toBe(repoA);
        expect(ctxA.repo_name).toBe("repo-alpha");

        // Switch client workspace root and notify server.
        activeRoots = [{ uri: pathToFileURL(repoB).href, name: "beta" }];
        await client.sendRootsListChanged();

        // Wait briefly for the notification to trigger roots/list before calling the tool.
        const deadline = Date.now() + 2000;
        while (rootsSeen.length < 2 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }

        const briefB = jsonOf<{ repo_root?: string; repo_name?: string }>(
          await client.callTool({ name: "session_brief", arguments: {} }),
        );
        expect(briefB.repo_root).toBe(repoB);
        expect(briefB.repo_name).toBe("repo-beta");

        const ctxB = jsonOf<{ repo_root?: string; repo_name?: string }>(
          await client.callTool({ name: "get_project_context", arguments: {} }),
        );
        expect(ctxB.repo_root).toBe(repoB);
        expect(ctxB.repo_name).toBe("repo-beta");
        expect(rootsSeen).toEqual([[resolve(repoA)], [resolve(repoB)]]);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      await rmTemp(repoA);
      await rmTemp(repoB);
    }
  });

  it("does not query roots/list when client lacks roots capability and handles roots/list errors gracefully", async () => {
    const logs: string[] = [];
    let observedRoots: readonly string[] | undefined = ["sentinel"];
    const sent: unknown[] = [];

    const server = createCatenextMcpServer({
      version: "test",
      log: (m) => logs.push(m),
      rootsTimeoutMs: 50,
      context: async (clientRoots) => {
        observedRoots = clientRoots;
        return {
          ok: true,
          root: "/tmp",
          service: {
            async callTool() {
              return { ready: 0 };
            },
          } as Extract<ServerContext, { ok: true }>["service"],
        };
      },
    });
    const transport: McpTransport = {
      async start() {},
      async close() {},
      async send(msg) {
        sent.push(msg);
      },
    };
    await server.connect(transport);
    const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 2000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    const replyFor = (id: number) =>
      waitFor(() => sent.some((m) => (m as { id?: unknown }).id === id), `id ${id}`);

    // Case 1: initialize without roots capability -> no roots/list request sent
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {} },
    });
    await replyFor(1);
    await new Promise((r) => setTimeout(r, 5));
    expect(sent.some((m) => (m as { method?: string }).method === "roots/list")).toBe(false);

    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "session_brief", arguments: {} },
    });
    await replyFor(2);
    expect(observedRoots).toBeUndefined();

    // Case 2: initialize with roots capability, but client never answers -> times out gracefully
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } },
    });
    await replyFor(3);
    await waitFor(
      () => sent.some((m) => (m as { method?: string }).method === "roots/list"),
      "roots/list request",
    );

    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "session_brief", arguments: {} },
    });
    await replyFor(4);
    expect(observedRoots).toBeUndefined();
    expect(logs.some((line) => line.includes("roots/list failed"))).toBe(true);

    await server.close();
  });
});
