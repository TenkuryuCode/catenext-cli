import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as graphIndex from "../db/graph-index.js";
import { checkpointWalAndClose, openDatabaseAt } from "../db/open.js";
import { LocalStore } from "../db/store.js";
import { type EmbeddingClient, EmbeddingError } from "../search/embeddings-client.js";
import { clearCodeSearchSyncCache, syncCodeSearchIndex } from "../search/fts-index.js";
import { indexCodeEmbeddings } from "../search/index.js";
import { LocalService } from "./index.js";
import { createServiceContext, handoff, plan } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService graph freshness and hybrid search", () => {
  it("surfaces parallel active/ready scope_files overlap warnings in session_brief hints within cap", async () => {
    await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      repos: ["be", "fe"],
    });
    const { id } = await ctx.draft([
      plan("t1", { persona: "be", target_repo: "be", scope_files: ["apps/api/src/routes.ts"] }),
      plan("t2", {
        persona: "be",
        target_repo: "be",
        scope_files: ["./apps/api/src/routes.ts", "apps/api/src/db.ts"],
      }),
      plan("t3", {
        persona: "be",
        target_repo: "be",
        depends_on: ["t1"],
        scope_files: ["apps/api/src/routes.ts", "apps/api/src/only-seq.ts"],
      }),
      plan("t4", {
        persona: "be",
        target_repo: "fe",
        scope_files: ["apps/api/src/routes.ts"],
      }),
      plan("t5", {
        persona: "be",
        target_repo: "be",
        scope_files: ["apps/api/src/*.ts"],
      }),
    ]);

    for (const ref of ["t1", "t2", "t3", "t4", "t5"]) {
      await ctx.manage("approve_plan", id(ref));
    }

    // Claim t1 so it is active IN_PROGRESS while t2, t4, t5 are parallel ready (t3 depends on t1).
    await ctx.service.callTool("claim_task", { task_id: id("t1"), agent_alias: "be" });

    const brief = await ctx.service.callTool("session_brief", {});
    expect(brief.hints).toBeDefined();
    expect(brief.hints?.length).toBeLessThanOrEqual(6);
    for (const h of brief.hints ?? []) {
      expect(h.length).toBeLessThanOrEqual(160);
    }
    const overlapHint = brief.hints?.find((h) => h.includes("Parallel scope_files overlap"));
    expect(overlapHint).toBeDefined();
    expect(overlapHint).toContain("apps/api/src/routes.ts");
    expect(overlapHint).toContain("apps/api/src/db.ts");
    expect(overlapHint).not.toContain("apps/api/src/only-seq.ts");
  });

  it("routes read-only MCP calls through store.read and single-task mutations through taskTransaction", async () => {
    await ctx.service.callTool("upsert_persona", { alias: "be", role: "backend" });
    await ctx.service.callTool("save_document", {
      slug: "blueprint",
      title: "Blueprint",
      kind: "architecture",
      content: "Initial blueprint",
    });
    const { id } = await ctx.draft([plan("t1", { persona: "be" }), plan("t2", { persona: "be" })]);
    await ctx.manage("approve_plan", id("t1"));
    await ctx.manage("approve_plan", id("t2"));

    const querySpy = vi.spyOn(LocalStore.prototype, "query");
    const readSpy = vi.spyOn(LocalStore.prototype, "read");
    const txSpy = vi.spyOn(LocalStore.prototype, "transaction");
    const taskTxSpy = vi.spyOn(LocalStore.prototype, "taskTransaction");

    await ctx.service.callTool("get_project_board", {});
    await ctx.service.callTool("get_ready_tasks", {});
    await ctx.service.callTool("list_epics", {});
    await ctx.service.callTool("list_personas", {});
    await ctx.service.callTool("get_document", { slug: "blueprint" });
    await ctx.service.callTool("search_context", { query: "t1", sources: ["task"] });
    await ctx.service.callTool("session_brief", {});

    expect(querySpy).toHaveBeenCalledTimes(7);
    expect(readSpy).toHaveBeenCalledTimes(4);
    expect(txSpy).not.toHaveBeenCalled();

    // Claim t1 (full transaction), then release_task uses taskTransaction.
    const claim1 = await ctx.service.callTool("claim_task", {
      task_id: id("t1"),
      agent_alias: "be",
    });
    expect(txSpy).toHaveBeenCalledTimes(1);
    txSpy.mockClear();

    await ctx.service.callTool("release_task", { task_id: id("t1"), lease_id: claim1.lease_id });
    expect(taskTxSpy).toHaveBeenCalledTimes(1);
    expect(txSpy).not.toHaveBeenCalled();

    // Lease renewal on a read-only call routes through transaction.
    const claim2 = await ctx.service.callTool("claim_task", {
      task_id: id("t2"),
      agent_alias: "be",
    });
    txSpy.mockClear();
    readSpy.mockClear();
    await ctx.service.callTool("get_ready_tasks", { lease_id: claim2.lease_id });
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).not.toHaveBeenCalled();

    // report_blocker and complete_handoff use taskTransaction.
    taskTxSpy.mockClear();
    await ctx.service.callTool("report_blocker", {
      task_id: id("t2"),
      lease_id: claim2.lease_id,
      category: "other",
      reason: "Waiting for schema",
    });
    await ctx.manage("unblock", id("t2"));
    const claim3 = await ctx.service.callTool("claim_task", {
      task_id: id("t2"),
      agent_alias: "be",
    });
    await ctx.service.callTool("complete_handoff", {
      task_id: id("t2"),
      lease_id: claim3.lease_id,
      handoff_summary: handoff(),
    });
    expect(taskTxSpy).toHaveBeenCalledTimes(2);
  });

  it("gates checkGraphFreshness behind TTL and .git/index/.git/HEAD mtime", async () => {
    await ctx.service.callTool("create_epic", { title: "Graph seed" });
    await mkdir(join(ctx.root, ".git"), { recursive: true });
    await writeFile(join(ctx.root, ".git/index"), "idx-1");
    await writeFile(join(ctx.root, ".git/HEAD"), "ref: refs/heads/main\n");
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const aPath = join(ctx.root, "src/a.ts");
    await writeFile(aPath, "export const a = 1;\n");

    const dbPath = ctx.service.stateFile;
    await graphIndex.indexProjectGraph(dbPath, ctx.config.project_id, ctx.root);

    const rootDirs = [{ rootId: null, dir: ctx.root }];
    const first = graphIndex.checkGraphFreshness(dbPath, ctx.config.project_id, rootDirs);
    expect(first).toEqual({ stale: false, checked_files: 1 });

    // Modify source file without touching .git/index or .git/HEAD -> cached within TTL
    const future = new Date(Date.now() + 10_000);
    await writeFile(aPath, "export const a = 2;\n");
    await utimes(aPath, future, future);

    const cached = graphIndex.checkGraphFreshness(dbPath, ctx.config.project_id, rootDirs);
    expect(cached).toEqual({ stale: false, checked_files: 1 });

    // Touch .git/index mtime -> invalidates cache immediately and detects modified_files
    await writeFile(join(ctx.root, ".git/index"), "idx-2");
    await utimes(join(ctx.root, ".git/index"), future, future);

    const invalidated = graphIndex.checkGraphFreshness(dbPath, ctx.config.project_id, rootDirs);
    expect(invalidated.stale).toBe(true);
    expect(invalidated.reason).toBe("modified_files");
  });

  it("supports hybrid RRF search_context with FTS5 fallback and reranks claim_task context_pack slices within 4096 B", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/a-unrelated.ts"),
      "export function formatCurrency(cents: number) { return `$${cents / 100}`; }\n",
    );
    await writeFile(
      join(ctx.root, "src/b-relevant.ts"),
      "export function verifyBearerJwt(token: string) { return token.startsWith('eyJ'); }\n",
    );

    const mockClient: EmbeddingClient = {
      provider: "ollama",
      model: "nomic-embed-text",
      endpoint: "http://127.0.0.1:11434",
      async embed(texts) {
        return texts.map((t) => {
          if (t.includes("src/b-relevant.ts")) return new Float32Array([1, 0, 0]);
          if (t.includes("src/a-unrelated.ts")) return new Float32Array([0, 1, 0]);
          // Prompt / search query vector aligned with b-relevant
          return new Float32Array([0.95, 0.05, 0]);
        });
      },
    };

    const embService = new LocalService(ctx.root, ctx.config, "human", {
      embeddingClient: mockClient,
    });
    await embService.callTool("upsert_persona", { alias: "be", role: "backend" });

    const epic = await embService.callTool("create_epic", {
      title: "Hybrid Embeddings",
      summary: "RRF search and context_pack reranking",
    });
    const created = await embService.callTool("create_tasks", {
      epic_id: epic.epic.id,
      tasks: [
        {
          ref: "t1",
          title: "Verify JWT bearer tokens",
          prompt_instruction: "Implement JWT token verification in the auth module",
          persona: "be",
          role: "backend",
          target_repo: ctx.config.repo_name,
          scope_files: ["src/a-unrelated.ts", "src/b-relevant.ts"],
          depends_on: [],
        },
      ],
    });
    const taskId = created.created[0]?.task_id;
    if (!taskId) throw new Error("Expected created task_id");
    await embService.callTool("manage_task", { action: "approve_plan", task_id: taskId });

    const dbPath = join(ctx.root, ctx.config.state_file ?? ".catenext/catenext.sqlite");
    await graphIndex.indexProjectGraph(dbPath, ctx.config.project_id, ctx.root);

    const db = openDatabaseAt(dbPath);
    try {
      await indexCodeEmbeddings(ctx.root, {
        db,
        projectId: ctx.config.project_id,
        client: mockClient,
      });
    } finally {
      checkpointWalAndClose(db);
    }

    // 1. search_context uses hybrid RRF (reranked: true) and surfaces semantic match
    const hybridSearch = await embService.callTool("search_context", {
      query: "authentication token",
      sources: ["code"],
      limit: 5,
    });
    expect(hybridSearch.reranked).toBe(true);
    expect(hybridSearch.degraded).toBe(false);
    expect(hybridSearch.hits[0]?.ref).toBe("src/b-relevant.ts");

    // 2. Graceful fallback to FTS5 when embedding provider fails/times out
    const offlineClient: EmbeddingClient = {
      provider: "ollama",
      model: "nomic-embed-text",
      endpoint: "http://127.0.0.1:11434",
      embed: vi.fn(async () => {
        throw new EmbeddingError("network_error", "Connection refused");
      }),
    };
    const offlineService = new LocalService(ctx.root, ctx.config, "human", {
      embeddingClient: offlineClient,
    });
    const fallbackSearch = await offlineService.callTool("search_context", {
      query: "verifyBearerJwt",
      sources: ["code"],
      limit: 5,
    });
    expect(fallbackSearch.reranked).toBe(false);
    expect(fallbackSearch.degraded).toBe(false);
    expect(fallbackSearch.hits.map((h) => h.ref)).toEqual(["src/b-relevant.ts"]);

    // 3. claim_task reranks context_pack.graph_slice by cosine similarity to prompt_instruction within 4096 B
    const claimed = await embService.callTool("claim_task", {
      task_id: taskId,
      agent_alias: "be",
      include_context: true,
    });
    expect(claimed.context_pack).toBeDefined();
    expect(claimed.context_pack?.graph_slice?.map((f) => f.path)).toEqual([
      "src/b-relevant.ts",
      "src/a-unrelated.ts",
    ]);
    expect(Buffer.byteLength(JSON.stringify(claimed.context_pack), "utf8")).toBeLessThanOrEqual(
      4096,
    );
  });

  it("persists, merges, and clears per-platform persona model overrides across upsert_persona, list_personas, and get_project_board", async () => {
    const first = await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      rules: ["Write tests"],
      platform_models: { cursor: "claude-sonnet-4", codex: "gpt-5" },
    });
    expect(first.persona.platform_models).toEqual({
      cursor: "claude-sonnet-4",
      codex: "gpt-5",
    });

    // Omitting platform_models preserves existing overrides
    const preserved = await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      rules: ["Write tests", "Keep API clean"],
    });
    expect(preserved.persona.platform_models).toEqual({
      cursor: "claude-sonnet-4",
      codex: "gpt-5",
    });

    // Merging adds/updates one platform and clears another via "inherit"
    const merged = await ctx.service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      platform_models: {
        antigravity: "gemini-2.5-pro",
        codex: "inherit",
      },
    });
    expect(merged.persona.platform_models).toEqual({
      cursor: "claude-sonnet-4",
      antigravity: "gemini-2.5-pro",
    });

    const listed = await ctx.service.callTool("list_personas", {});
    expect(listed.personas.find((p) => p.alias === "be")?.platform_models).toEqual({
      cursor: "claude-sonnet-4",
      antigravity: "gemini-2.5-pro",
    });

    const board = await ctx.service.callTool("get_project_board", { compact: false });
    expect(board.personas.find((p) => p.alias === "be")?.platform_models).toEqual({
      cursor: "claude-sonnet-4",
      antigravity: "gemini-2.5-pro",
    });

    // Persisted across fresh LocalService instance
    const reopened = new LocalService(ctx.root, ctx.config);
    const reopenedList = await reopened.callTool("list_personas", {});
    expect(reopenedList.personas.find((p) => p.alias === "be")?.platform_models).toEqual({
      cursor: "claude-sonnet-4",
      antigravity: "gemini-2.5-pro",
    });

    // Clearing all remaining overrides removes platform_models
    const cleared = await reopened.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      platform_models: { cursor: "", antigravity: "inherit" },
    });
    expect(cleared.persona.platform_models).toBeUndefined();
    const afterClear = await new LocalService(ctx.root, ctx.config).callTool("list_personas", {});
    expect(afterClear.personas.find((p) => p.alias === "be")?.platform_models).toBeUndefined();
  });

  it("routes code_map and find_files through store.read and gates syncCodeSearchIndex behind git/mtime TTL", async () => {
    await mkdir(join(ctx.root, ".git"), { recursive: true });
    await writeFile(join(ctx.root, ".git/index"), "idx-1");
    await writeFile(join(ctx.root, ".git/HEAD"), "ref: refs/heads/main\n");
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const aPath = join(ctx.root, "src/a.ts");
    await writeFile(aPath, "export function alphaSearchToken() { return 1; }\n");

    await ctx.service.callTool("create_epic", { title: "Read routing" });
    await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

    const readSpy = vi.spyOn(LocalStore.prototype, "read");
    const writeRawSpy = vi.spyOn(LocalStore.prototype, "writeRaw");

    const files = await ctx.service.callTool("find_files", { prefix: "src" });
    expect(files.indexed).toBe(true);
    const map = await ctx.service.callTool("code_map", { paths: ["src/a.ts"] });
    expect(map.indexed).toBe(true);
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(writeRawSpy).not.toHaveBeenCalled();

    // Lock contention during dirty code_map falls back cleanly with stale_files.
    await writeFile(aPath, "export function alphaSearchToken() { return 2; }\n");
    const future = new Date(Date.now() + 5_000);
    await utimes(aPath, future, future);
    await utimes(join(ctx.root, ".git/index"), future, future);
    await writeFile(`${ctx.service.stateFile}.lock`, "locked");
    try {
      const contended = await ctx.service.callTool("code_map", { paths: ["src/a.ts"] });
      expect(contended.stale).toBe(true);
      expect(contended.stale_files).toEqual(["src/a.ts"]);
    } finally {
      await rm(`${ctx.service.stateFile}.lock`, { force: true });
    }

    // syncCodeSearchIndex skips full walk within git/mtime TTL and invalidates on file mtime change.
    clearCodeSearchSyncCache(ctx.config.project_id);
    const db = openDatabaseAt(ctx.service.stateFile);
    try {
      await syncCodeSearchIndex(db, ctx.config.project_id, ctx.root, [], 1024 * 1024, true, {
        ttlMs: 5_000,
      });
      await syncCodeSearchIndex(db, ctx.config.project_id, ctx.root, [], 1024 * 1024, true, {
        ttlMs: 5_000,
      });
      const countRow = db
        .prepare("SELECT COUNT(*) AS c FROM code_search_files WHERE project_id = ?")
        .get(ctx.config.project_id) as { c: number };
      expect(countRow.c).toBe(1);

      // Update file mtime + content -> sampled mtime check invalidates TTL even before .git/index changes.
      await writeFile(aPath, "export function betaUpdatedToken() { return 3; }\n");
      const later = new Date(Date.now() + 15_000);
      await utimes(aPath, later, later);
      await syncCodeSearchIndex(db, ctx.config.project_id, ctx.root, [], 1024 * 1024, true, {
        ttlMs: 5_000,
      });
      const contentRow = db
        .prepare("SELECT content FROM code_search_files WHERE project_id = ? AND path = ?")
        .get(ctx.config.project_id, "src/a.ts") as { content: string };
      expect(contentRow.content).toContain("betaUpdatedToken");
    } finally {
      checkpointWalAndClose(db);
    }
  });
});
