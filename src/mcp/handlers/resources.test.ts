import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { LocalService } from "../../service/index.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import { createCatenextMcpServer, type ServerContext } from "../server.js";
import type { McpTransport } from "../stdio.js";
import { createMcpTestHarness, HANDOFF, jsonOf, TASK } from "./test-helpers.js";

const h = createMcpTestHarness();
const setup = h.setup.bind(h);
afterEach(() => h.teardown());

describe("MCP server — resources, templates & subscriptions", () => {
  it("exposes resources/list and resources/read for project documents and handoffs", async () => {
    const handoffPayload = {
      task_id: TASK,
      title: "Implement auth",
      handoff_summary: HANDOFF,
    };
    const { client } = await setup((call) => {
      if (call.name === "get_project_context") {
        return {
          documents: [{ slug: "sync-board", title: "Sync Board", kind: "decision", version: 3 }],
          recent_handoffs: [handoffPayload],
        };
      }
      if (call.name === "get_document") {
        const { slug } = call.body as { slug: string };
        if (slug === "sync-board") {
          return {
            slug: "sync-board",
            title: "Sync Board",
            kind: "decision",
            version: 3,
            content: "# Sync Board\n\n- Use resource_link",
          };
        }
        throw new Error(`Dokumen "${slug}" tidak ditemukan`);
      }
      return { ok: 1 };
    });

    expect(client.getServerCapabilities()).toMatchObject({
      tools: {},
      resources: { subscribe: true },
      prompts: {},
      logging: {},
    });

    const listed = await client.listResources();
    expect(listed.resources).toEqual([
      {
        uri: "catenext://documents/sync-board",
        name: "sync-board",
        title: "Sync Board",
        description: "decision document (v3)",
        mimeType: "text/markdown",
      },
      {
        uri: `catenext://handoffs/${TASK}`,
        name: `handoff-${TASK}`,
        title: "Handoff: Implement auth",
        description: "Task handoff for Implement auth",
        mimeType: "application/json",
      },
    ]);

    const readDoc = await client.readResource({ uri: "catenext://documents/sync-board" });
    expect(readDoc.contents).toEqual([
      {
        uri: "catenext://documents/sync-board",
        mimeType: "text/markdown",
        text: "# Sync Board\n\n- Use resource_link",
      },
    ]);

    const readHandoff = await client.readResource({ uri: `catenext://handoffs/${TASK}` });
    expect(readHandoff.contents).toEqual([
      {
        uri: `catenext://handoffs/${TASK}`,
        mimeType: "application/json",
        text: JSON.stringify(handoffPayload),
      },
    ]);

    await expect(
      client.readResource({ uri: "catenext://documents/missing" }),
    ).rejects.toMatchObject({
      code: -32002,
    });
    await expect(client.readResource({ uri: "catenext://unknown/foo" })).rejects.toMatchObject({
      code: -32002,
    });
  });

  it("emits resource_link items and compacts large handoffs when client supports >= 2025-06-18", async () => {
    const largeNotes = "x".repeat(4500);
    const largeHandoff = {
      task_id: TASK,
      title: "Large handoff",
      handoff_summary: { ...HANDOFF, notes_for_next_agent: largeNotes },
    };
    const { client } = await setup((call) => {
      if (call.name === "get_project_context") {
        return {
          documents: [{ slug: "blueprint", title: "Blueprint", kind: "architecture", version: 1 }],
          recent_handoffs: [largeHandoff],
        };
      }
      if (call.name === "get_document") {
        return {
          slug: "blueprint",
          title: "Blueprint",
          kind: "architecture",
          version: 1,
          content: "",
          truncated: true,
        };
      }
      return { ok: 1 };
    });

    const ctxRes = await client.callTool({ name: "get_project_context", arguments: {} });
    const ctxContent = ctxRes.content as Array<{ type: string; text?: string; uri?: string }>;
    expect(jsonOf<{ recent_handoffs?: unknown[] }>(ctxRes).recent_handoffs).toEqual([
      {
        task_id: TASK,
        title: "Large handoff",
        resource_uri: `catenext://handoffs/${TASK}`,
      },
    ]);
    expect(ctxContent).toEqual([
      expect.objectContaining({ type: "text" }),
      expect.objectContaining({ type: "resource_link", uri: "catenext://documents/blueprint" }),
      expect.objectContaining({ type: "resource_link", uri: `catenext://handoffs/${TASK}` }),
    ]);

    const docRes = await client.callTool({
      name: "get_document",
      arguments: { slug: "blueprint", outline_only: true },
    });
    const docContent = docRes.content as Array<{ type: string; uri?: string }>;
    expect(docContent[1]).toMatchObject({
      type: "resource_link",
      uri: "catenext://documents/blueprint",
    });
  });

  it("omits resource_link items for older protocol clients (< 2025-06-18)", async () => {
    const sent: unknown[] = [];
    const server = createCatenextMcpServer({
      version: "test",
      context: async () => ({
        ok: true,
        root: "/tmp",
        service: {
          async callTool() {
            return {
              documents: [
                { slug: "blueprint", title: "Blueprint", kind: "architecture", version: 1 },
              ],
              recent_handoffs: [
                {
                  task_id: TASK,
                  title: "Large handoff",
                  handoff_summary: { ...HANDOFF, notes_for_next_agent: "y".repeat(4500) },
                },
              ],
            };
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
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    await new Promise((r) => setTimeout(r, 10));
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_project_context", arguments: {} },
    });
    await new Promise((r) => setTimeout(r, 10));
    await server.close();

    const callReply = sent[1] as {
      result: { content: Array<{ type: string; text?: string }> };
    };
    expect(callReply.result.content).toHaveLength(1);
    expect(callReply.result.content[0]?.type).toBe("text");
    expect(
      JSON.parse(callReply.result.content[0]?.text ?? "{}").recent_handoffs[0].handoff_summary,
    ).toBeDefined();
  });

  it("lists resource templates for documents and handoffs", async () => {
    const { client } = await setup(() => ({ ok: 1 }));
    const result = await client.listResourceTemplates();
    expect(result.resourceTemplates).toEqual([
      {
        uriTemplate: "catenext://documents/{slug}",
        name: "project-document",
        title: "Project Document",
        description: "Read a Catenext project document by slug (e.g. blueprint, sync-board).",
        mimeType: "text/markdown",
      },
      {
        uriTemplate: "catenext://handoffs/{task_id}",
        name: "task-handoff",
        title: "Task Handoff",
        description: "Read a Catenext task handoff summary by task UUID.",
        mimeType: "application/json",
      },
    ]);
  });

  it("supports resources/subscribe, resources/unsubscribe, and emits notifications/resources/updated on mutations", async () => {
    const updatedUris: string[] = [];
    const { client } = await setup((call) => {
      if (call.name === "save_document") {
        const { slug } = call.body as { slug: string };
        if (slug === "fail-doc") throw new Error("Simulated failure");
        return { slug, version: 2 };
      }
      if (call.name === "archive_document" || call.name === "restore_document") {
        return { ok: true };
      }
      if (call.name === "manage_task") {
        return {
          task_id: TASK,
          status: "NEEDS_REVIEW",
          persona: null,
          role: null,
          revision_count: 0,
          stale_task_ids: [],
        };
      }
      return { ok: 1 };
    });

    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (notification) => {
      updatedUris.push(notification.params.uri);
    });

    const docUri = "catenext://documents/sync-board";
    const handoffUri = `catenext://handoffs/${TASK}`;

    await client.subscribeResource({ uri: docUri });
    await client.subscribeResource({ uri: handoffUri });

    await expect(client.subscribeResource({ uri: "catenext://unknown/foo" })).rejects.toMatchObject(
      {
        code: -32002,
      },
    );
    await expect(client.subscribeResource({ uri: "" })).rejects.toMatchObject({
      code: -32602,
    });

    await client.callTool({
      name: "save_document",
      arguments: {
        slug: "sync-board",
        title: "Sync Board",
        kind: "decision",
        content: "# Updated",
        expected_version: 1,
      },
    });
    await client.callTool({
      name: "archive_document",
      arguments: { slug: "sync-board" },
    });
    await client.callTool({
      name: "restore_document",
      arguments: { slug: "sync-board" },
    });
    await client.callTool({
      name: "save_document",
      arguments: {
        slug: "other-doc",
        title: "Other",
        kind: "decision",
        content: "# Other",
        expected_version: 0,
      },
    });
    await client.callTool({
      name: "manage_task",
      arguments: { action: "record", task_id: TASK, handoff_summary: HANDOFF },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(updatedUris).toEqual([docUri, docUri, docUri, handoffUri]);

    // Unsubscribe and verify no further notifications for docUri
    await client.unsubscribeResource({ uri: docUri });
    await client.callTool({
      name: "save_document",
      arguments: {
        slug: "sync-board",
        title: "Sync Board",
        kind: "decision",
        content: "# Updated again",
        expected_version: 2,
      },
    });
    // Failed mutation should not notify even if subscribed
    await client.subscribeResource({ uri: "catenext://documents/fail-doc" });
    const failed = await client.callTool({
      name: "save_document",
      arguments: {
        slug: "fail-doc",
        title: "Fail",
        kind: "decision",
        content: "# Fail",
        expected_version: 0,
      },
    });
    expect(failed.isError).toBe(true);

    await new Promise((r) => setTimeout(r, 15));
    expect(updatedUris).toEqual([docUri, docUri, docUri, handoffUri]);
  });

  it("reads catenext://handoffs/{task_id} via direct store lookup even when outside recent_handoffs", async () => {
    const fakeKey = ["sk-ant-api03", "testfixture0123456789abcdef"].join("-");
    const repoDir = await mkdtemp(join(tmpdir(), "catenext-mcp-handoff-store-"));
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
      const agent = new LocalService(repoDir, config, "agent");

      const { epic } = (await human.callTool("create_epic", {
        title: "Handoff Store Epic",
      })) as { epic: { id: string } };
      const { created } = (await human.callTool("create_tasks", {
        epic_id: epic.id,
        tasks: [
          {
            ref: "old-task",
            title: "Older completed task",
            prompt_instruction: "Do work",
            role: "backend",
          },
        ],
      })) as { created: Array<{ task_id: string }> };
      const oldTaskId = created[0]?.task_id ?? "";
      expect(oldTaskId).not.toBe("");
      await human.callTool("manage_task", { action: "approve_plan", task_id: oldTaskId });
      await agent.callTool("manage_task", {
        action: "start",
        task_id: oldTaskId,
        agent_alias: "be",
      });
      await agent.callTool("manage_task", {
        action: "record",
        task_id: oldTaskId,
        handoff_summary: {
          ...HANDOFF,
          notes_for_next_agent: `Older handoff with secret ${fakeKey}`,
        },
      });
      await human.callTool("manage_task", { action: "approve", task_id: oldTaskId });

      // Verify get_project_context does not include this DONE task in recent_handoffs
      const ctxRes = await agent.callTool("get_project_context", {});
      expect((ctxRes.recent_handoffs ?? []).some((h) => h.task_id === oldTaskId)).toBe(false);

      const server = createCatenextMcpServer({
        version: "test",
        context: async () => ({ ok: true, service: agent, root: repoDir }),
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
      try {
        const readRes = await client.readResource({ uri: `catenext://handoffs/${oldTaskId}` });
        const parsed = JSON.parse((readRes.contents[0] as { text: string }).text) as {
          task_id: string;
          title: string;
          handoff_summary: { notes_for_next_agent: string };
        };
        expect(parsed.task_id).toBe(oldTaskId);
        expect(parsed.title).toBe("Older completed task");
        expect(parsed.handoff_summary.notes_for_next_agent).not.toContain(fakeKey);
        expect(parsed.handoff_summary.notes_for_next_agent).toContain("[REDACTED:llm_api_key]");
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      await rmTemp(repoDir);
    }
  });

  it("enforces catalog.allowedTools on resources/list, resources/read, and completion/complete", async () => {
    const calls: string[] = [];
    const server = createCatenextMcpServer({
      version: "test",
      mcpConfig: {
        exclude_tools: [
          "get_project_context",
          "get_document",
          "list_epics",
          "get_project_board",
          "list_personas",
        ],
      },
      context: async () => ({
        ok: true,
        root: "/tmp/nonexistent-catenext-root",
        service: {
          async callTool(name: string) {
            calls.push(name);
            return {};
          },
        } as Extract<ServerContext, { ok: true }>["service"],
      }),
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
    try {
      const listed = await client.listResources();
      expect(listed.resources).toEqual([]);

      await expect(
        client.readResource({ uri: "catenext://documents/sync-board" }),
      ).rejects.toMatchObject({ code: -32002 });

      await expect(
        client.readResource({ uri: `catenext://handoffs/${TASK}` }),
      ).rejects.toMatchObject({ code: -32002 });

      for (const argName of ["epic_id", "task_id", "personas", "slug"]) {
        const res = await client.complete({
          ref: { type: "ref/prompt", name: "rc-plan" },
          argument: { name: argName, value: "" },
        });
        expect(res.completion.values).toEqual([]);
      }

      expect(calls).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("scrubs secrets from document and handoff resource titles in resources/list", async () => {
    const fakeStripe = ["sk_live", "testfixture0123456789"].join("_");
    const fakeGh = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const { client } = await setup((call) => {
      if (call.name === "get_project_context") {
        return {
          documents: [
            { slug: "notes", title: `Deploy with ${fakeStripe}`, kind: "decision", version: 1 },
          ],
          recent_handoffs: [{ task_id: TASK, title: `Rotate ${fakeGh}`, handoff_summary: HANDOFF }],
        };
      }
      return {};
    });

    const listed = await client.listResources();
    expect(listed.resources[0]?.title).toBe("Deploy with [REDACTED:stripe_key]");
    expect(listed.resources[1]?.title).toBe("Handoff: Rotate [REDACTED:github_token]");
    expect(listed.resources[1]?.description).toBe(
      "Task handoff for Rotate [REDACTED:github_token]",
    );
    expect(JSON.stringify(listed.resources)).not.toContain(fakeStripe);
    expect(JSON.stringify(listed.resources)).not.toContain(fakeGh);
  });
});
