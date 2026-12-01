import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CatenextConfigSchema } from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { scrubText } from "../../core/scrubber.js";
import { indexProjectGraph } from "../../db/graph-index.js";
import { LocalService } from "../../service/index.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import { createCatenextMcpServer } from "../server.js";
import type { McpTransport } from "../stdio.js";
import { createMcpTestHarness, HANDOFF, jsonOf, TASK, textOf } from "./test-helpers.js";

const h = createMcpTestHarness();
const setup = h.setup.bind(h);
afterEach(() => h.teardown());

describe("MCP server — LocalService tools & scrubbing", () => {
  it("menjalankan tools/call v0.16 via LocalService (claim_task include_context, batched graph_neighbors, graph_summary prefix, session_brief hints)", async () => {
    h.root = await mkdtemp(join(tmpdir(), "catenext-mcp-e2e-"));
    const repoRoot = h.root;
    const projectId = randomUUID();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: projectId,
      project_name: "McpE2E",
      repo_name: "be",
    });
    const human = new LocalService(repoRoot, config, "human");
    const agent = new LocalService(repoRoot, config, "agent");

    await mkdir(join(repoRoot, "src/mod"), { recursive: true });
    await mkdir(join(repoRoot, "src/other"), { recursive: true });
    const modA = join(repoRoot, "src/mod/a.ts");
    const modB = join(repoRoot, "src/mod/b.ts");
    const otherC = join(repoRoot, "src/other/c.ts");
    await writeFile(
      modA,
      `import { bFn } from "./b.js";\nexport function aFn() { return bFn(); }\n`,
    );
    await writeFile(modB, `export function bFn() { return 1; }\n`);
    await writeFile(otherC, `export function cFn() { return 2; }\n`);

    await human.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["be"] });
    await human.callTool("save_document", {
      slug: "sync-board",
      title: "Sync Board",
      kind: "other",
      content: "## DECISIONS\n- Compact MCP responses\n## OTHER\n- Ignored",
    });
    const { epic } = await human.callTool("create_epic", {
      title: "MCP v0.16",
      description: "E2E verification",
    });
    const { created } = await human.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        {
          ref: "t1",
          title: "Wire MCP tools",
          prompt_instruction: "Check MCP tools.",
          persona: "be",
          scope_files: ["src/mod/a.ts"],
          verify_command: "pnpm test",
          doc_refs: ["sync-board"],
        },
      ],
    });
    const [first] = created;
    if (!first) throw new Error("Expected created task");
    const taskId = first.task_id;
    await human.callTool("manage_task", { action: "approve_plan", task_id: taskId });
    await indexProjectGraph(human.stateFile, projectId, repoRoot);

    const server = createCatenextMcpServer({
      version: "test",
      context: async () => ({ ok: true, service: agent, root: repoRoot }),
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
    h.close = async () => {
      await client.close();
      await server.close();
    };

    const briefClean = await client.callTool({ name: "session_brief", arguments: {} });
    expect(briefClean.isError).toBeFalsy();
    expect(jsonOf<{ hints?: unknown }>(briefClean).hints).toBeUndefined();

    const neighborsRes = await client.callTool({
      name: "graph_neighbors",
      arguments: { paths: ["src/mod/a.ts", "src/mod/b.ts"], include_symbols: true },
    });
    expect(neighborsRes.isError).toBeFalsy();
    const edge = {
      kind: "imports",
      from: "src/mod/a.ts",
      to: "src/mod/b.ts",
      label: "src/mod/b.ts",
    };
    expect(JSON.parse(textOf(neighborsRes))).toEqual({
      edges: [edge],
      files: [
        { path: "src/mod/a.ts", edges: [edge], symbols: ["aFn"] },
        { path: "src/mod/b.ts", edges: [edge], symbols: ["bFn"] },
      ],
    });

    const legacyNeighborsRes = await client.callTool({
      name: "graph_neighbors",
      arguments: { path: "src/mod/a.ts" },
    });
    expect(legacyNeighborsRes.isError).toBeFalsy();
    expect(JSON.parse(textOf(legacyNeighborsRes))).toEqual({
      path: "src/mod/a.ts",
      edges: [edge],
      files: [{ path: "src/mod/a.ts", edges: [edge] }],
    });

    const summaryRes = await client.callTool({
      name: "graph_summary",
      arguments: { prefix: "src/mod", depth: 5 },
    });
    expect(summaryRes.isError).toBeFalsy();
    expect(JSON.parse(textOf(summaryRes)).totals).toEqual({ files: 2, symbols: 2, edges: 1 });

    const claimRes = await client.callTool({
      name: "claim_task",
      arguments: { task_id: taskId, agent_alias: "be", include_context: true },
    });
    expect(claimRes.isError).toBeFalsy();
    expect(jsonOf(claimRes)).toMatchObject({
      task: {
        id: taskId,
        scope_files: ["src/mod/a.ts"],
        verify_command: "pnpm test",
        doc_refs: ["sync-board"],
      },
      context_pack: {
        epic_summary: "MCP v0.16: E2E verification",
        sync_board_excerpt: "## DECISIONS\n- Compact MCP responses",
        graph_slice: [
          {
            path: "src/mod/a.ts",
            edges: [edge],
            symbols: ["aFn"],
            symbol_locations: [{ name: "aFn", line: 2 }],
          },
        ],
      },
    });

    await writeFile(modA, `export function aFn() { return 99; }\n`);
    const shifted = new Date(Date.now() + 5_000);
    await utimes(modA, shifted, shifted);

    const briefStale = await client.callTool({ name: "session_brief", arguments: {} });
    expect(briefStale.isError).toBeFalsy();
    expect(jsonOf<{ hints?: unknown }>(briefStale).hints).toEqual([
      expect.stringContaining("Code graph index is stale (modified_files)"),
    ]);
  });

  it("rejects epic_run start over JSON-RPC without forwarding to the service", async () => {
    const { client, calls } = await setup(undefined, undefined, "orchestrator");
    const result = await client.callTool({
      name: "epic_run",
      arguments: {
        epic_id: TASK,
        action: "start",
        base: "main",
        check: "pnpm test",
        snapshot: "a".repeat(64),
      },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`catenext epic run start ${TASK}`);
    expect(calls).toEqual([]);
  });

  it("executes worktree_status, bounded epic_run, and compact/filtered get_project_board via LocalService", async () => {
    const execGit = promisify(execFile);
    const repoDir = await mkdtemp(join(tmpdir(), "catenext-mcp-tools-"));
    try {
      await execGit("git", ["init", "-b", "main"], { cwd: repoDir });
      await execGit("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      await execGit("git", ["config", "user.name", "Test"], { cwd: repoDir });
      await mkdir(join(repoDir, "src"), { recursive: true });
      await writeFile(join(repoDir, ".gitignore"), ".catenext/\n");
      await writeFile(join(repoDir, "src/index.ts"), "export const v = 1;\n");
      await execGit("git", ["add", "."], { cwd: repoDir });
      await execGit("git", ["commit", "-m", "init"], { cwd: repoDir });
      await writeFile(join(repoDir, "src/dirty.ts"), "export const dirty = true;\n");

      const config = CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: randomUUID(),
        repo_name: "api",
        state_file: ".catenext/catenext.sqlite",
      });
      const human = new LocalService(repoDir, config, "human");
      await human.ensureSeed();
      const agent = new LocalService(repoDir, config, "agent");

      const { epic } = (await human.callTool("create_epic", {
        title: "Bounded MCP Epic",
      })) as { epic: { id: string } };
      const longTitle = `Implement bounded epic run and compact board support with extra descriptive context ${"x".repeat(40)}`;
      const { created } = await human.callTool("create_tasks", {
        epic_id: epic.id,
        tasks: [
          {
            ref: "t1",
            title: longTitle,
            prompt_instruction: "Edit src/a.ts only",
            target_repo: "api",
            persona: "be",
            scope_files: ["src/a.ts"],
            verify_command: "pnpm test",
          },
          {
            ref: "t2",
            title: "Second bounded task",
            prompt_instruction: "Edit src/b.ts after t1",
            depends_on: ["t1"],
            target_repo: "api",
            persona: "be",
            scope_files: ["src/b.ts"],
            verify_command: "pnpm test",
          },
        ],
      });

      const server = createCatenextMcpServer({
        version: "test",
        role: "orchestrator",
        context: async () => ({ ok: true, service: agent, root: repoDir }),
        log: () => {},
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
        // 1. worktree_status
        const wtRes = await client.callTool({ name: "worktree_status", arguments: {} });
        expect(wtRes.isError).toBeUndefined();
        const wtData = JSON.parse(textOf(wtRes)) as {
          worktrees: Array<{
            branch: string | null;
            dirty_count: number;
            modified_files: string[];
          }>;
          overlaps: unknown[];
        };
        expect(wtData.worktrees).toHaveLength(1);
        expect(wtData.worktrees[0]).toMatchObject({
          branch: "main",
          dirty_count: 1,
          modified_files: ["src/dirty.ts"],
        });
        expect(wtData.overlaps).toEqual([]);

        // 2. get_project_board: full (compact: false) vs compact + filtering
        const fullRes = await client.callTool({
          name: "get_project_board",
          arguments: { epic_id: epic.id, compact: false },
        });
        const compactRes = await client.callTool({
          name: "get_project_board",
          arguments: { epic_id: epic.id, compact: true, status: ["DRAFT"], limit: 1 },
        });
        const fullBoard = jsonOf<{
          repos: unknown[];
          personas: unknown[];
          tasks: Array<{ title: string }>;
          truncated: boolean;
        }>(fullRes);
        const compactBoard = jsonOf<{
          repos: unknown[];
          personas: unknown[];
          tasks: Array<{ title: string }>;
          truncated: boolean;
        }>(compactRes);
        expect(fullBoard.personas.length).toBeGreaterThan(0);
        expect(fullBoard.repos.length).toBeGreaterThan(0);
        expect(fullBoard.tasks).toHaveLength(2);
        expect(fullBoard.truncated).toBe(false);
        expect(compactBoard.personas).toEqual([]);
        expect(compactBoard.repos).toEqual([]);
        expect(compactBoard.tasks).toHaveLength(1);
        expect(compactBoard.tasks[0]?.title.length).toBeLessThanOrEqual(60);
        expect(compactBoard.truncated).toBe(true);
        expect(textOf(compactRes).length).toBeLessThan(textOf(fullRes).length);

        // 3. epic_run: preview via MCP, start blocked for agent, start via human CLI boundary, then resume/pause/close via MCP
        const previewRes = await client.callTool({
          name: "epic_run",
          arguments: { epic_id: epic.id, action: "preview", base: "main", check: "pnpm test" },
        });
        expect(previewRes.isError).toBeUndefined();
        const preview = JSON.parse(textOf(previewRes)) as {
          snapshot: string;
          integration_branch: string;
          max_worktrees: number;
          max_revisions_per_task: number;
        };
        expect(preview.snapshot).toMatch(/^[a-f0-9]{64}$/);
        expect(preview.max_worktrees).toBe(2);
        expect(preview.max_revisions_per_task).toBe(2);

        await expect(
          agent.callTool("epic_run", {
            epic_id: epic.id,
            action: "start",
            base: "main",
            check: "pnpm test",
            snapshot: preview.snapshot,
          }),
        ).rejects.toMatchObject({ code: "human_approval_required" });

        await human.epicRun(epic.id, {
          action: "start",
          base: "main",
          check: "pnpm test",
          snapshot: preview.snapshot,
        });

        const resumeRes = await client.callTool({
          name: "epic_run",
          arguments: { epic_id: epic.id, action: "resume" },
        });
        const resumed = JSON.parse(textOf(resumeRes)) as {
          status: string;
          host_mode: string;
          unattended_supported: boolean;
          eligible: string[];
        };
        expect(resumed).toMatchObject({
          status: "RUNNING",
          host_mode: "stepped",
          unattended_supported: false,
          eligible: [created[0]?.task_id],
        });

        const pauseRes = await client.callTool({
          name: "epic_run",
          arguments: { epic_id: epic.id, action: "pause", reason: "Waiting for human check" },
        });
        expect(JSON.parse(textOf(pauseRes))).toMatchObject({
          status: "PAUSED",
          reason: "Waiting for human check",
          eligible: [],
        });

        const closeRes = await client.callTool({
          name: "epic_run",
          arguments: { epic_id: epic.id, action: "close" },
        });
        expect(JSON.parse(textOf(closeRes))).toMatchObject({
          status: "CLOSED",
          eligible: [],
        });
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      await rmTemp(repoDir);
    }
  });

  it("scrubs unlisted MCP tool inputs, MCP tool outputs, readResource, and quoted multi-word secrets", async () => {
    const fakeKey = ["sk-proj", "testfixture0123456789abcdef"].join("-");
    const fakeGh = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");

    // 1. Quoted multi-word secrets in scrubText
    expect(scrubText('PASSWORD="my secret pass 123"')).toBe('PASSWORD="[REDACTED:assignment]"');
    expect(scrubText("API_SECRET='correct horse battery staple'")).toBe(
      "API_SECRET='[REDACTED:assignment]'",
    );
    expect(scrubText('{"password": "my super secret 123", "note": "ok"}')).toBe(
      '{"password": "[REDACTED:assignment]", "note": "ok"}',
    );
    expect(scrubText('PASSWORD="short"')).toBe('PASSWORD="short"');

    // 2. Unlisted MCP tool input scrubbing (epic_run) + output scrubbing (get_document, search_context, claim_task)
    const {
      client,
      calls,
      logs,
      root: repoRoot,
    } = await setup((call) => {
      if (call.name === "get_document") {
        return {
          slug: "secret-doc",
          title: "Secret Doc",
          kind: "other",
          version: 1,
          content: `Use token ${fakeGh} and PASSWORD="my secret pass 123"`,
        };
      }
      if (call.name === "search_context") {
        return {
          results: [{ snippet: `api_key=${fakeKey}` }],
        };
      }
      if (call.name === "claim_task") {
        return {
          task: {
            id: TASK,
            title: "Task with secret",
            prompt_instruction: `Run with ${fakeKey}`,
          },
          lease_id: "22222222-3333-4444-8555-666666666666",
          dependency_handoffs: [
            {
              task_id: TASK,
              title: "Dep",
              handoff_summary: { ...HANDOFF, notes_for_next_agent: `Token: ${fakeGh}` },
            },
          ],
        };
      }
      return { ok: 1 };
    });

    const epicRes = await client.callTool({
      name: "epic_run",
      arguments: {
        epic_id: TASK,
        action: "pause",
        reason: `Paused due to ${fakeKey}`,
      },
    });
    expect(epicRes.isError).toBeFalsy();
    expect(calls[0]).toEqual({
      name: "epic_run",
      body: {
        epic_id: TASK,
        action: "pause",
        reason: "Paused due to [REDACTED:llm_api_key]",
      },
    });
    expect(logs.some((l) => l.includes("llm_api_key"))).toBe(true);

    const docRes = await client.callTool({
      name: "get_document",
      arguments: { slug: "secret-doc" },
    });
    const docText = (docRes.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(docText).not.toContain(fakeGh);
    expect(docText).not.toContain("my secret pass 123");
    expect(docText).toContain("[REDACTED:github_token]");
    expect(docText).toContain('PASSWORD=\\"[REDACTED:assignment]\\"');

    const searchRes = await client.callTool({
      name: "search_context",
      arguments: { query: "api_key" },
    });
    const searchText = JSON.stringify(jsonOf(searchRes));
    expect(searchText).not.toContain(fakeKey);
    expect(searchText).toContain("[REDACTED:llm_api_key]");

    const claimRes = await client.callTool({
      name: "claim_task",
      arguments: { task_id: TASK },
    });
    const claimJson = jsonOf<{
      task: { prompt_instruction: string };
      lease_id: string;
      dependency_handoffs: Array<{ handoff_summary: { notes_for_next_agent: string } }>;
    }>(claimRes);
    expect(claimJson.lease_id).toBe("22222222-3333-4444-8555-666666666666");
    expect(claimJson.task.prompt_instruction).toBe("Run with [REDACTED:llm_api_key]");
    expect(claimJson.dependency_handoffs[0]?.handoff_summary.notes_for_next_agent).toBe(
      "Token: [REDACTED:github_token]",
    );

    // 3. load_skill output scrubbing (native skill on disk containing a secret)
    const claudeSkillDir = join(repoRoot, ".claude", "skills", "secret-skill");
    await mkdir(claudeSkillDir, { recursive: true });
    await writeFile(
      join(claudeSkillDir, "SKILL.md"),
      `---\ndescription: Test skill\n---\nUse ${fakeKey}\n`,
      "utf8",
    );
    const skillRes = await client.callTool({
      name: "load_skill",
      arguments: { name: "secret-skill" },
    });
    const skillText = (skillRes.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(skillText).not.toContain(fakeKey);
    expect(skillText).toContain("[REDACTED:llm_api_key]");

    // 4. readResource scrubbing for documents
    const readDoc = await client.readResource({ uri: "catenext://documents/secret-doc" });
    const readDocText = (readDoc.contents[0] as { text: string }).text;
    expect(readDocText).not.toContain(fakeGh);
    expect(readDocText).toContain("[REDACTED:github_token]");
    expect(readDocText).toContain('PASSWORD="[REDACTED:assignment]"');
  });

  it("supports CATENEXT_MCP_COMPACT=0, session_brief verbose:true, reviewer role filtering, and versioned doc section ops over MCP", async () => {
    h.root = await mkdtemp(join(tmpdir(), "catenext-mcp-compact-docs-"));
    const repoRoot = h.root;
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: randomUUID(),
      project_name: "McpCompactDocs",
      repo_name: "be",
    });
    const human = new LocalService(repoRoot, config, "human");
    const agent = new LocalService(repoRoot, config, "agent");
    await human.ensureSeed();

    const { epic } = await human.callTool("create_epic", { title: "Compact & Docs" });
    await human.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        { ref: "t1", title: "Draft 1", prompt_instruction: "First", persona: "be" },
        { ref: "t2", title: "Draft 2", prompt_instruction: "Second", persona: "be" },
        { ref: "t3", title: "Draft 3", prompt_instruction: "Third", persona: "be" },
      ],
    });

    const connectRole = async (role: "orchestrator" | "reviewer") => {
      const server = createCatenextMcpServer({
        version: "test",
        role,
        context: async () => ({ ok: true, service: agent, root: repoRoot }),
        log: () => {},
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
      return {
        client,
        close: async () => {
          await client.close();
          await server.close();
        },
      };
    };

    const prevCompact = process.env.CATENEXT_MCP_COMPACT;
    delete process.env.CATENEXT_MCP_COMPACT;
    const orch = await connectRole("orchestrator");
    try {
      // Compact session_brief slices pending_approvals to 1; verbose: true returns all 3.
      const compactBrief = jsonOf<{
        pending_approvals: unknown[];
        draft_count: number;
        pending_approvals_total: number;
        ready_count: number;
        blocked_count: number;
      }>(await orch.client.callTool({ name: "session_brief", arguments: {} }));
      expect(compactBrief.draft_count).toBe(3);
      expect(compactBrief.pending_approvals_total).toBe(3);
      expect(compactBrief.ready_count).toBe(0);
      expect(compactBrief.blocked_count).toBe(0);
      expect(compactBrief.pending_approvals).toHaveLength(1);

      const verboseBrief = jsonOf<{ pending_approvals: unknown[] }>(
        await orch.client.callTool({ name: "session_brief", arguments: { verbose: true } }),
      );
      expect(verboseBrief.pending_approvals).toHaveLength(3);

      // CATENEXT_MCP_COMPACT=0 returns all pending_approvals even without verbose: true.
      process.env.CATENEXT_MCP_COMPACT = "0";
      const legacyBrief = jsonOf<{ pending_approvals: unknown[] }>(
        await orch.client.callTool({ name: "session_brief", arguments: {} }),
      );
      expect(legacyBrief.pending_approvals).toHaveLength(3);

      // Reviewer role catalog pagination + CATENEXT_MCP_COMPACT=0 + out-of-role rejection.
      const revLegacy = await connectRole("reviewer");
      try {
        const unpaginated = await revLegacy.client.listTools();
        expect(unpaginated.nextCursor).toBeUndefined();
        expect(unpaginated.tools.map((t) => t.name)).toContain("review_pull_request");
        expect(unpaginated.tools.map((t) => t.name)).not.toContain("save_document");
        await expect(
          revLegacy.client.callTool({
            name: "save_document",
            arguments: { slug: "x", title: "X", kind: "other", content: "hi" },
          }),
        ).rejects.toThrow(/Tool save_document not found/);
      } finally {
        await revLegacy.close();
      }

      delete process.env.CATENEXT_MCP_COMPACT;
      const revCompact = await connectRole("reviewer");
      try {
        const page1 = await revCompact.client.listTools();
        expect(page1.nextCursor).toEqual(expect.any(String));
        const allTools = [...page1.tools];
        let cursor = page1.nextCursor;
        while (cursor) {
          const next = await revCompact.client.listTools({ cursor });
          allTools.push(...next.tools);
          cursor = next.nextCursor;
        }
        const allNames = allTools.map((t) => t.name);
        expect(allNames.length).toBeGreaterThan(page1.tools.length);
        expect(allNames).toContain("review_pull_request");
        expect(allNames).not.toContain("save_document");
      } finally {
        await revCompact.close();
      }

      // Document section operations (replace, append, archive, missing section, version conflict) over MCP.
      const created = jsonOf<{ document: { version: number }; created: boolean }>(
        await orch.client.callTool({
          name: "save_document",
          arguments: {
            slug: "ops-board",
            title: "Ops Board",
            kind: "other",
            content:
              "## Notes\n\nFirst line\n\n## Active Decisions\n\nKeep v1\n\n## Current\n\nReady",
            expected_version: 0,
          },
        }),
      );
      expect(created).toMatchObject({ document: { version: 1 }, created: true });

      const replaced = jsonOf<{ document: { version: number }; op: string }>(
        await orch.client.callTool({
          name: "save_document",
          arguments: {
            slug: "ops-board",
            section: "Current",
            op: "replace",
            content: "Updated",
            expected_version: 1,
          },
        }),
      );
      expect(replaced).toMatchObject({ document: { version: 2 }, op: "replace" });

      const appended = jsonOf<{ document: { version: number }; op: string }>(
        await orch.client.callTool({
          name: "save_document",
          arguments: {
            slug: "ops-board",
            section: "Current",
            op: "append",
            content: "More",
            expected_version: 2,
          },
        }),
      );
      expect(appended).toMatchObject({ document: { version: 3 }, op: "append" });

      const missing = await orch.client.callTool({
        name: "save_document",
        arguments: {
          slug: "ops-board",
          section: "Missing",
          op: "append",
          content: "X",
          expected_version: 3,
        },
      });
      expect(textOf(missing)).toContain('Bagian "Missing" tidak ditemukan');

      const conflict = await orch.client.callTool({
        name: "save_document",
        arguments: {
          slug: "ops-board",
          section: "Current",
          op: "replace",
          content: "Stale",
          expected_version: 2,
        },
      });
      expect(textOf(conflict)).toContain("versi 3");

      const archived = jsonOf<{
        document: { version: number };
        archived: Array<{ archive_slug: string; archive_section: string }>;
      }>(
        await orch.client.callTool({
          name: "save_document",
          arguments: {
            slug: "ops-board",
            section: "Notes",
            op: "archive",
            summary: "Old notes",
            expected_version: 3,
          },
        }),
      );
      expect(archived.document.version).toBe(4);
      expect(archived.archived[0]?.archive_slug).toBe("ops-board-archive");

      const outline = jsonOf<{ outline: Array<{ title: string }> }>(
        await orch.client.callTool({
          name: "get_document",
          arguments: { slug: "ops-board", outline_only: true },
        }),
      );
      expect(outline.outline.map((h) => h.title)).toEqual(["Notes", "Active Decisions", "Current"]);
      const curSec = jsonOf<{ content: string }>(
        await orch.client.callTool({
          name: "get_document",
          arguments: { slug: "ops-board", section: "Current" },
        }),
      );
      expect(curSec.content).toBe("## Current\nUpdated\nMore");
    } finally {
      if (prevCompact === undefined) delete process.env.CATENEXT_MCP_COMPACT;
      else process.env.CATENEXT_MCP_COMPACT = prevCompact;
      await orch.close();
    }
  });
});
