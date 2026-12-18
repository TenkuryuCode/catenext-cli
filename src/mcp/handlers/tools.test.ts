import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { ROLE_TOOLS } from "../catalog.js";
import { createCatenextMcpServer, LOCAL_TOOLS } from "../server.js";
import type { McpTransport } from "../stdio.js";
import { createMcpTestHarness, HANDOFF, TASK, textOf } from "./test-helpers.js";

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

describe("MCP server — tools & role RBAC", () => {
  it("mengekspos tool lokal tanpa input project_id/repo_name", async () => {
    const { client } = await setup();
    const { tools } = await listAllTools(client);
    expect(tools.map((t) => t.name).sort()).toEqual([...LOCAL_TOOLS].sort());
    for (const t of tools) {
      const props = Object.keys(t.inputSchema.properties ?? {});
      expect(props).not.toContain("project_id");
      expect(props).not.toContain("repo_name");
    }
  });

  it("meneruskan nama tool dan input tervalidasi ke layanan lokal", async () => {
    const { client, calls } = await setup();
    await client.callTool({ name: "find_files", arguments: {} });
    expect(calls).toEqual([{ name: "find_files", body: { limit: 50 } }]);
  });

  it.each([
    ["approve_plan", "catenext task approve"],
    ["approve", "catenext review approve"],
  ])("rejects %s over JSON-RPC without forwarding to the service", async (action, command) => {
    const { client, calls } = await setup(undefined, undefined, "orchestrator");
    const result = await client.callTool({
      name: "manage_task",
      arguments: { action, task_id: TASK, caller: "human", agent_alias: "human" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`${command} ${TASK}`);
    expect(calls).toEqual([]);

    const revision = await client.callTool({
      name: "manage_task",
      arguments: { action: "request_revision", task_id: TASK, feedback: "Add test coverage" },
    });
    expect(revision.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
  });

  it("tidak meneruskan project_id dari agen", async () => {
    const { client, calls } = await setup();
    await client.callTool({
      name: "get_project_context",
      arguments: { task_id: TASK, project_id: "00000000-0000-4000-8000-000000000000" },
    });
    expect(calls).toEqual([{ name: "get_project_context", body: { task_id: TASK } }]);
  });

  it("menyensor secret di handoff sebelum disimpan dan memberi tahu agen", async () => {
    const { client, calls, logs } = await setup();
    const res = await client.callTool({
      name: "manage_task",
      arguments: {
        action: "record",
        task_id: TASK,
        handoff_summary: {
          ...HANDOFF,
          notes_for_next_agent: "Isi STRIPE_SECRET=sk_live_abcdefghijklmnop di .env",
        },
      },
    });
    const sent = JSON.stringify(calls[0]?.body);
    expect(sent).not.toContain("sk_live_abcdefghijklmnop");
    expect(sent).toContain("[REDACTED:");
    expect(textOf(res)).toMatch(/secret scrubber menyensor/i);
    expect(logs).toHaveLength(1);
  });

  it("menolak handoff yang melebihi batas ukuran tanpa memanggil layanan lokal", async () => {
    const { client, calls } = await setup();
    const res = await client.callTool({
      name: "manage_task",
      arguments: {
        action: "record",
        task_id: TASK,
        handoff_summary: {
          ...HANDOFF,
          files_modified: Array.from({ length: 16 }, (_, i) => `f${i}.ts`),
        },
      },
    });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("menampilkan pesan error layanan lokal", async () => {
    const { client } = await setup(() => {
      throw new Error("Repo backend sedang mengerjakan task lain.");
    });
    const res = await client.callTool({
      name: "get_project_context",
      arguments: { task_id: TASK },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Repo backend sedang mengerjakan task lain.");
  });

  it("menyensor secret pada pesan error yang dilempar layanan lokal", async () => {
    const fakeKey = ["sk-ant-api03", "testfixture0123456789abcdef"].join("-");
    const { client } = await setup(() => {
      throw new Error(`Auth failed for key ${fakeKey}`);
    });
    const res = await client.callTool({
      name: "get_project_context",
      arguments: { task_id: TASK },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain(fakeKey);
    expect(textOf(res)).toContain("[REDACTED:llm_api_key]");
  });

  it("memberi langkah perbaikan bila belum init", async () => {
    const { client, calls } = await setup(undefined, {
      ok: false,
      error: "Jalankan `catenext init`.",
    });
    const res = await client.callTool({ name: "get_project_context", arguments: {} });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("catenext init");
    expect(calls).toHaveLength(0);
  });

  it("create_epic dan list_epics memakai layanan lokal", async () => {
    const { client, calls } = await setup();
    await client.callTool({ name: "create_epic", arguments: { title: "Perbaiki build" } });
    await client.callTool({ name: "list_epics", arguments: {} });
    expect(calls).toEqual([
      { name: "create_epic", body: { title: "Perbaiki build" } },
      { name: "list_epics", body: {} },
    ]);
  });

  it("create_tasks menyensor secret di instruksi tapi tidak menyentuh ref/epic_id", async () => {
    const { client, calls } = await setup();
    const res = await client.callTool({
      name: "create_tasks",
      arguments: {
        epic_id: TASK,
        tasks: [
          {
            ref: "db",
            title: "Skema user",
            prompt_instruction: "Koneksi pakai DATABASE_PASSWORD=supersecretvalue123 lalu migrasi",
          },
          { ref: "api", title: "Endpoint", prompt_instruction: "Buat API", depends_on: ["db"] },
        ],
      },
    });
    expect(res.isError).toBeFalsy();
    expect(calls[0]?.name).toBe("create_tasks");
    const sent = JSON.stringify(calls[0]?.body);
    expect(sent).not.toContain("supersecretvalue123");
    expect(calls[0]?.body).toMatchObject({
      epic_id: TASK,
      tasks: [{ ref: "db" }, { ref: "api", depends_on: ["db"] }],
    });
  });

  it("create_tasks menolak dependensi melingkar tanpa memanggil layanan lokal", async () => {
    const { client, calls } = await setup();
    const res = await client.callTool({
      name: "create_tasks",
      arguments: {
        epic_id: TASK,
        tasks: [
          { ref: "a", title: "A", prompt_instruction: "x", depends_on: ["b"] },
          { ref: "b", title: "B", prompt_instruction: "y", depends_on: ["a"] },
        ],
      },
    });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("upsert_persona tidak meneruskan project_id dari agen", async () => {
    const { client, calls } = await setup();
    await client.callTool({
      name: "upsert_persona",
      arguments: {
        alias: "bambang",
        role: "backend",
        rules: ["Selalu tulis tes"],
        project_id: "00000000-0000-4000-8000-000000000000",
      },
    });
    expect(calls[0]?.name).toBe("upsert_persona");
    expect(calls[0]?.body).toEqual({
      alias: "bambang",
      role: "backend",
      rules: ["Selalu tulis tes"],
    });
  });

  it("save_repo_skill menulis file lokal dan menyensor secret tanpa memanggil layanan", async () => {
    const { client, calls, root: dir } = await setup();
    const res = await client.callTool({
      name: "save_repo_skill",
      arguments: {
        name: "db-migrations",
        when_to_use: "Saat mengubah skema database",
        content:
          "Jalankan `pnpm db:generate`. Jangan pakai API_KEY=sk_live_abcdefghijklmnop1234 di tes.",
      },
    });
    expect(res.isError).toBeFalsy();
    const first = (res as { content: { text: string }[] }).content[0]?.text ?? "{}";
    expect(JSON.parse(first)).toEqual({
      path: join(".catenext", "skills", "db-migrations.md"),
      created: true,
    });
    expect(textOf(res)).toMatch(/disensor|REDACTED|secret/i);
    const file = await readFile(join(dir, ".catenext/skills/db-migrations.md"), "utf8");
    expect(file).toContain("name: db-migrations");
    expect(file).not.toContain("sk_live_abcdefghijklmnop1234");
    expect(calls).toHaveLength(0);

    const loaded = await client.callTool({
      name: "load_skill",
      arguments: { name: "db-migrations" },
    });
    expect(loaded.isError).toBeFalsy();
    expect(JSON.parse(textOf(loaded))).toMatchObject({
      name: "db-migrations",
      when_to_use: "Saat mengubah skema database",
    });
  });

  it("save_repo_skill menolak code dump", async () => {
    const { client, calls } = await setup();
    const code = Array.from({ length: 30 }, (_, i) => `line${i}();`).join("\n");
    const res = await client.callTool({
      name: "save_repo_skill",
      arguments: { name: "dump", when_to_use: "x", content: `\`\`\`ts\n${code}\n\`\`\`` },
    });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("loads native project skills and supports explicit source_id disambiguation via MCP load_skill", async () => {
    const { client, root: dir } = await setup();
    await client.callTool({
      name: "save_repo_skill",
      arguments: {
        name: "deploy-flow",
        when_to_use: "Repo deploy flow",
        content: "Repo deploy steps.",
      },
    });
    const claudeDir = join(dir, ".claude", "skills", "deploy-flow");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "SKILL.md"),
      "---\ndescription: Claude native deploy flow\n---\nClaude deploy steps.\n",
    );

    const repoLoaded = await client.callTool({
      name: "load_skill",
      arguments: { name: "deploy-flow" },
    });
    expect(repoLoaded.isError).toBeFalsy();
    expect(JSON.parse(textOf(repoLoaded))).toMatchObject({
      name: "deploy-flow",
      source_id: "repo:.catenext/skills",
      content: "Repo deploy steps.",
      collision: true,
    });

    const claudeLoaded = await client.callTool({
      name: "load_skill",
      arguments: {
        name: "deploy-flow",
        source_id: "claude-code:project:.claude/skills",
      },
    });
    expect(claudeLoaded.isError).toBeFalsy();
    expect(JSON.parse(textOf(claudeLoaded))).toMatchObject({
      name: "deploy-flow",
      source_id: "claude-code:project:.claude/skills",
      source_kind: "project",
      content: "Claude deploy steps.",
      collision: true,
    });
  });

  it("load_skill memberi daftar skill bila nama tidak ada", async () => {
    const { client } = await setup();
    const res = await client.callTool({ name: "load_skill", arguments: { name: "nope" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("tidak ada");
  });

  it("mempertahankan field path dan query dari SCRUB_TOOL_FIELDS tanpa menyensornya", async () => {
    const { client, calls } = await setup();
    const secretLikePath = "/tmp/token_sk_live_abcdefghijklmnop/repo";
    const secretLikeQuery = "auth_token=supersecretvalue123";
    await client.callTool({
      name: "manage_roots",
      arguments: { action: "add", path: secretLikePath, label: "token=supersecretvalue123" },
    });
    await client.callTool({
      name: "graph_neighbors",
      arguments: { path: secretLikePath },
    });
    await client.callTool({
      name: "symbol_search",
      arguments: { query: secretLikeQuery },
    });
    expect(calls[0]?.body).toMatchObject({
      action: "add",
      path: secretLikePath,
      label: "token=[REDACTED:assignment]",
    });
    expect(calls[1]?.body).toMatchObject({ path: secretLikePath });
    expect(calls[2]?.body).toMatchObject({ query: secretLikeQuery });
  });

  it("tools/list mengembalikan schema ringkas tanpa regex UUID panjang namun validasi runtime tetap ketat", async () => {
    const { client, calls } = await setup();
    const { tools } = await listAllTools(client);
    expect(tools).toHaveLength(LOCAL_TOOLS.length);
    for (const t of tools) {
      expect(t.description ?? "").not.toContain("\n");
      expect((t.description ?? "").trim().split(/\s+/).length).toBeLessThanOrEqual(12);
      expect(JSON.stringify(t.inputSchema)).not.toContain("[0-9a-fA-F]{8}");
    }
    const invalid = await client.callTool({
      name: "get_project_context",
      arguments: { task_id: "not-a-uuid" },
    });
    expect(invalid.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("tools/list menyertakan MCP annotations pada setiap tool", async () => {
    const { client } = await setup();
    const { tools } = await listAllTools(client);
    expect(tools).toHaveLength(LOCAL_TOOLS.length);
    for (const t of tools) {
      expect(t.annotations).toBeDefined();
      expect(typeof t.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof t.annotations?.destructiveHint).toBe("boolean");
      expect(typeof t.annotations?.idempotentHint).toBe("boolean");
      expect(typeof t.annotations?.openWorldHint).toBe("boolean");
    }

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("get_project_board")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("manage_task")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("archive_document")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("memfilter tool tools/list saat role orchestrator diset", async () => {
    for (const role of ["orchestrator"] as const) {
      const { client } = await setup(undefined, undefined, role);
      const list = await listAllTools(client);
      expect(list.tools.map((t) => t.name).sort()).toEqual([...ROLE_TOOLS[role]].sort());
      await h.close?.();
      h.close = undefined;
    }
  });

  it("hides the removed worker tools from the orchestrator role", async () => {
    const { client } = await setup(undefined, undefined, "orchestrator");
    for (const forbidden of ["claim_task", "complete_handoff", "report_blocker", "epic_run"]) {
      await expect(client.callTool({ name: forbidden, arguments: {} })).rejects.toThrow(
        `Tool ${forbidden} not found`,
      );
    }
    await h.close?.();
    h.close = undefined;
  });

  it("menangani onframeerror, onparseerror, dan kegagalan transport.send tanpa unhandled rejection", async () => {
    const logs: string[] = [];
    const sent: unknown[] = [];
    let failSend = false;
    const server = createCatenextMcpServer({
      version: "test",
      context: async () => ({ ok: false, error: "not init" }),
      log: (m) => logs.push(m),
    });
    const fakeTransport: McpTransport = {
      async start() {},
      async close() {},
      async send(msg) {
        if (failSend) throw new Error("EPIPE");
        sent.push(msg);
      },
    };
    await server.connect(fakeTransport);

    fakeTransport.onparseerror?.();
    fakeTransport.onframeerror?.(new Error("Frame too large"));
    await Promise.resolve();
    expect(sent).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Frame too large" } },
    ]);

    failSend = true;
    fakeTransport.onmessage?.({ jsonrpc: "2.0", id: 9, method: "ping" });
    await new Promise((r) => setTimeout(r, 10));
    expect(logs.some((l) => l.includes("EPIPE"))).toBe(true);
    await server.close();
  });

  it("melewati scrubbing scope_files/doc_refs/paths tetapi menyensor secret pada verify_command", async () => {
    const { client, calls } = await setup();
    const pathLike = "src/token_sk_live_abcdefghijklmnop.ts";
    const res = await client.callTool({
      name: "create_tasks",
      arguments: {
        epic_id: TASK,
        tasks: [
          {
            ref: "t1",
            title: "Scoped task",
            prompt_instruction: "Implement feature",
            scope_files: [pathLike],
            doc_refs: ["doc_sk_live_abcdefghijklmnop"],
            verify_command: "API_KEY=sk_live_abcdefghijklmnop pnpm test",
          },
        ],
      },
    });
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toMatch(/secret scrubber menyensor/i);
    expect(calls[0]?.body).toMatchObject({
      tasks: [
        {
          ref: "t1",
          scope_files: [pathLike],
          doc_refs: ["doc_sk_live_abcdefghijklmnop"],
          verify_command: "API_KEY=[REDACTED:stripe_key] pnpm test",
        },
      ],
    });

    await client.callTool({
      name: "graph_neighbors",
      arguments: { paths: [pathLike, "src/b.ts"], include_symbols: true },
    });
    expect(calls[1]?.body).toMatchObject({
      paths: [pathLike, "src/b.ts"],
      include_symbols: true,
    });
  });

  it("renders search_context as compact plain text by default and includes code in default sources", async () => {
    const { client, calls } = await setup((call) => {
      if (call.name !== "search_context") return { ok: 1 };
      const q = (call.body as { query: string }).query;
      if (q === "empty") return { hits: [] };
      return {
        hits: [
          {
            source: "code",
            ref: "src/auth.ts",
            title: "src/auth.ts",
            snippet: "export   function\n  login() {}",
            score: 0.87654,
          },
          {
            source: "document",
            ref: "sync-board",
            title: "Sync Board",
            snippet: "Decision summary",
            score: 0.5,
          },
        ],
      };
    });

    const res = await client.callTool({ name: "search_context", arguments: { query: "login" } });
    expect(res.isError).toBeFalsy();
    expect(calls[0]?.body).toEqual({
      query: "login",
      sources: ["code", "document", "skill", "task", "epic_summary"],
      limit: 8,
    });
    expect(textOf(res)).toBe(
      [
        "[code] src/auth.ts (0.877) | export function login() {}",
        "[document] sync-board (Sync Board) (0.5) | Decision summary",
      ].join("\n"),
    );

    const empty = await client.callTool({ name: "search_context", arguments: { query: "empty" } });
    expect(empty.isError).toBeFalsy();
    expect(textOf(empty)).toBe("No hits.");
  });
});
