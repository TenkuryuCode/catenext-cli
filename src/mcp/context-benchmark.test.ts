import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  CatenextConfigSchema,
  estimateTokens,
  type McpToolName,
  REVIEW_CONTEXT_PACK_MAX_BYTES,
} from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { LocalProject, LocalReview, LocalTask } from "../core/state.js";
import { openDatabaseAt } from "../db/open.js";
import {
  buildReviewContextPackFromSnapshot,
  clearReviewContextCache,
  collectScopedDiffMetaAsync,
  snapshotReviewContext,
} from "../review/index.js";
import { enrichReviewResult, prepareReviewPullRequest } from "../review/workflow.js";
import { LocalService } from "../service/index.js";
import { createGitTemplate, type GitTemplate } from "../test-helpers/git-template.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { type McpRole, TOOLS_LIST_PAGE_BUDGET, toolsForRole } from "./catalog.js";
import { createCatenextMcpServer } from "./server.js";
import type { McpTransport } from "./stdio.js";

const exec = promisify(execFile);

/** Asserts that a lookup result is defined at runtime and returns it narrowed. */
function requireValue<T>(value: T | undefined, message: string): T {
  if (value === undefined) {
    throw new Error(message);
  }
  return value;
}

interface CallMeasurement {
  tool: McpToolName;
  responseBytes: number;
  text: string;
}

const tempRoots: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];
let gitTemplate: GitTemplate | null = null;

beforeAll(async () => {
  gitTemplate = await createGitTemplate({
    defaultBranch: "main",
    files: { "src/auth.ts": "export const version = 1;\n" },
    commitMessage: "init",
  });
});

afterEach(async () => {
  clearReviewContextCache();
  while (activeClosers.length > 0) {
    await activeClosers.pop()?.();
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await rmTemp(dir);
  }
});

afterAll(async () => {
  if (gitTemplate) {
    await gitTemplate.cleanup();
    gitTemplate = null;
  }
});

async function createTempGitRepo(prefix: string): Promise<string> {
  if (!gitTemplate) {
    throw new Error("gitTemplate must be initialized in beforeAll.");
  }
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  await gitTemplate.cloneTo(dir);
  return dir;
}

async function gitHead(cwd: string): Promise<string> {
  const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd });
  return stdout.trim();
}

/** Follow MCP `tools/list` cursors until exhausted, recording each page's result bytes. */
async function listAllTools(client: Client) {
  const tools: Array<{ name: string }> = [];
  const pageBytes: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    pageBytes.push(
      Buffer.byteLength(JSON.stringify({ tools: page.tools, nextCursor: page.nextCursor })),
    );
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor && pageBytes.length < 50);
  return { tools, pageBytes };
}

async function connectMcp(
  service: LocalService,
  root: string,
  opts: { role?: McpRole; allowCrud?: boolean } = {},
) {
  const server = createCatenextMcpServer({
    version: "0.17.0-bench",
    context: async () => ({ ok: true, service, root }),
    log: () => {},
    role: opts.role,
    allowCrud: opts.allowCrud,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "bench-client", version: "1.0.0" });
  const transport: McpTransport = {
    async start() {
      a.onmessage = transport.onmessage;
      a.onclose = transport.onclose;
      await a.start();
    },
    async send(msg) {
      await a.send(msg as never);
    },
    async close() {
      await a.close();
    },
  };
  await server.connect(transport);
  await client.connect(b);
  activeClosers.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

async function callMcpTool(
  client: Client,
  name: McpToolName,
  args: Record<string, unknown>,
): Promise<CallMeasurement> {
  const result = await client.callTool({ name, arguments: args });
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  const rawText = first?.text ?? "";
  expect(result.isError, `${name}: ${rawText}`).not.toBe(true);
  // Server emits compact JSON text identical to structuredContent (no "ok" placeholder).
  if (result.structuredContent !== undefined) {
    expect(rawText, `${name}: text must equal JSON.stringify(structuredContent)`).toBe(
      JSON.stringify(result.structuredContent),
    );
  }
  const text = rawText;
  return {
    tool: name,
    responseBytes: Buffer.byteLength(text, "utf8"),
    text,
  };
}

/** Wall-clock thresholds run only when CATENEXT_PERF=1 (flaky on loaded CI hosts). */
const PERF_ENABLED = process.env.CATENEXT_PERF === "1";
function perfIt(assertion: () => void): void {
  if (PERF_ENABLED) assertion();
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function buildSyncBoardContent(entries: Array<{ taskId: string; decision: string }>): string {
  const filler = [
    "## Overview",
    "This board coordinates backend, reviewer, and scribe work across the sprint.",
    "All agents must keep handoffs concise, cite file paths only, and never embed secrets.",
    "## Architecture",
    "- API handlers live under `apps/cli/src/mcp/` and delegate to `LocalService`.",
    "- SQLite persistence uses `.catenext/catenext.sqlite` with `.lock` coordination.",
    "- Code graph indexes imports and symbols into `graph_files` and `graph_edges`.",
    "- Skills are discovered from `.catenext/skills/` with frontmatter metadata.",
    "## Decisions",
    ...entries.map(
      (e) =>
        `- Task ${e.taskId} (be): ${e.decision} — use compact JSON schemas and bounded excerpts.`,
    ),
    "## Open Asks",
    "- ASK: reviewer · NEED: verify lock hold time and response byte budgets · BLOCKS: release",
  ];
  return filler.join("\n\n");
}

async function setupSeededProject(repoRoot: string) {
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "BenchProject",
    repo_name: "catenext",
  });
  const service = new LocalService(repoRoot, config);
  await service.callTool("upsert_persona", {
    alias: "be",
    role: "backend",
    rules: ["Own API, services, and tests."],
    repos: [],
  });
  await service.callTool("upsert_persona", {
    alias: "reviewer",
    role: "reviewer",
    rules: ["Review handoffs and diffs for correctness."],
    repos: [],
  });
  const { epic } = await service.callTool("create_epic", { title: "MCP Context Efficiency" });
  return { config, service, epicId: epic.id };
}

describe("MCP context pack, compact handoffs, and artifact retrieval benchmark", () => {
  it(
    "measures tools/list role-filtering bytes and proxy token estimates",
    async () => {
      const repoRoot = await createTempGitRepo("catenext-bench-tools-");
      const { service } = await setupSeededProject(repoRoot);

      const profiles: Array<{ name: string; role?: McpRole; allowCrud?: boolean }> = [
        { name: "default_no_crud", role: undefined, allowCrud: false },
        { name: "all_with_crud", role: undefined, allowCrud: true },
        { name: "orchestrator_no_crud", role: "orchestrator", allowCrud: false },
      ];

      const summary: Array<{
        profile: string;
        pages: number;
        maxPageBytes: number;
        toolCount: number;
        responseBytes: number;
        proxyTokenEstimate: number;
        toolNames: string[];
      }> = [];

      for (const profile of profiles) {
        const client = await connectMcp(service, repoRoot, {
          role: profile.role,
          allowCrud: profile.allowCrud,
        });
        const listed = await listAllTools(client);
        const json = JSON.stringify({ tools: listed.tools });
        const bytes = Buffer.byteLength(json, "utf8");
        const budget = profile.role ? TOOLS_LIST_PAGE_BUDGET[profile.role] : undefined;
        if (budget === undefined) expect(listed.pageBytes).toHaveLength(1);
        else expect(listed.pageBytes.length).toBeGreaterThan(1);
        for (const pageBytes of listed.pageBytes) {
          if (budget !== undefined) expect(pageBytes).toBeLessThanOrEqual(budget);
        }
        const names = listed.tools.map((t) => t.name);
        expect(new Set(names).size).toBe(listed.tools.length);
        expect(names).toEqual(toolsForRole(profile.role, profile.allowCrud));
        summary.push({
          profile: profile.name,
          pages: listed.pageBytes.length,
          maxPageBytes: Math.max(...listed.pageBytes),
          toolCount: listed.tools.length,
          responseBytes: bytes,
          proxyTokenEstimate: estimateTokens(json),
          toolNames: names,
        });
      }

      const byName = new Map(summary.map((row) => [row.profile, row]));
      const getProfile = (name: string) =>
        requireValue(byName.get(name), `Missing benchmark profile summary: ${name}`);
      const orch = getProfile("orchestrator_no_crud");
      const def = getProfile("default_no_crud");
      const all = getProfile("all_with_crud");
      expect(orch.toolCount).toBe(29);
      expect(def.toolCount).toBe(29);
      expect(all.toolCount).toBe(33);
      for (const roleSummary of [orch]) {
        expect(roleSummary.toolNames).toContain("symbol_references");
        expect(roleSummary.toolNames).toContain("code_map");
        expect(roleSummary.toolNames).toContain("find_files");
        expect(roleSummary.toolNames).toContain("read_symbol");
      }
      expect(orch.responseBytes).toBeLessThan(all.responseBytes);

      if (process.env.CATENEXT_BENCHMARK_PRINT === "1") {
        console.log("TOOLS_LIST_BENCHMARK", JSON.stringify(summary));
      }
    },
    slow(30_000),
  );

  it(
    "rejects malformed and cross-role tools/list cursors and keeps the legacy catalog behind CATENEXT_MCP_COMPACT=0",
    async () => {
      const repoRoot = await createTempGitRepo("catenext-bench-cursor-");
      const { service } = await setupSeededProject(repoRoot);
      const orch = await connectMcp(service, repoRoot, { role: "orchestrator" });
      const crud = await connectMcp(service, repoRoot, { role: "orchestrator", allowCrud: true });
      const first = await orch.listTools();
      const cursor = requireValue(first.nextCursor, "orchestrator catalog must paginate");
      await expect(crud.listTools({ cursor })).rejects.toThrow(/cursor/i);
      for (const bad of [
        "not-a-cursor!",
        "",
        Buffer.from("catenext-tools-v1:orchestrator:999").toString("base64url"),
      ]) {
        await expect(orch.listTools({ cursor: bad })).rejects.toThrow(/cursor/i);
      }

      const prev = process.env.CATENEXT_MCP_COMPACT;
      process.env.CATENEXT_MCP_COMPACT = "0";
      try {
        const legacy = await connectMcp(service, repoRoot, { role: "orchestrator" });
        const page = await legacy.listTools();
        expect(page.nextCursor).toBeUndefined();
        expect(page.tools.map((t) => t.name)).toEqual(toolsForRole("orchestrator"));
      } finally {
        if (prev === undefined) delete process.env.CATENEXT_MCP_COMPACT;
        else process.env.CATENEXT_MCP_COMPACT = prev;
      }
    },
    slow(30_000),
  );

  it(
    "session_brief over MCP returns one complete pending card (<=1.5KB) by default and all cards with verbose",
    async () => {
      const repoRoot = await createTempGitRepo("catenext-bench-brief-");
      const { service, epicId } = await setupSeededProject(repoRoot);
      await service.callTool("create_tasks", {
        epic_id: epicId,
        tasks: ["a", "b", "c", "d"].map((ref) => ({
          ref,
          title: `Pending plan ${ref} with a reasonably descriptive title`,
          prompt_instruction: `Implement ${ref} carefully. `.repeat(20),
          persona: "be",
          repo_name: "catenext",
        })),
      });
      const client = await connectMcp(service, repoRoot, { role: "orchestrator" });
      const compact = await callMcpTool(client, "session_brief", {});
      const brief = JSON.parse(compact.text) as {
        pending_approvals: Array<Record<string, unknown>>;
        pending_approvals_total: number;
        approvals_by_epic?: Array<{ draft: number }>;
      };
      expect(compact.responseBytes).toBeLessThanOrEqual(1536);
      expect(brief.pending_approvals).toHaveLength(1);
      expect(brief.pending_approvals_total).toBe(4);
      expect(brief.approvals_by_epic?.[0]?.draft).toBe(4);
      const card = requireValue(brief.pending_approvals[0], "missing card");
      expect(card.task_id).toEqual(expect.any(String));
      expect(card.status).toBe("DRAFT");
      expect(card.approval_snapshot).toMatch(/^[a-f0-9]{64}$/);

      const verbose = await callMcpTool(client, "session_brief", { verbose: true });
      const full = JSON.parse(verbose.text) as { pending_approvals: unknown[] };
      expect(full.pending_approvals).toHaveLength(4);
      // Same safety card leads both payloads.
      expect((full.pending_approvals[0] as Record<string, unknown>).approval_snapshot).toBe(
        card.approval_snapshot,
      );
      if (process.env.CATENEXT_BENCHMARK_PRINT === "1") {
        console.log(
          "SESSION_BRIEF_BENCHMARK",
          JSON.stringify({ compact: compact.responseBytes, verbose: verbose.responseBytes }),
        );
      }
    },
    slow(30_000),
  );

  it(
    "enforces warm-cache review pack p50 < 15 ms and lock-free enrichReviewResult outside SQLite writer lock",
    async () => {
      const repoRoot = await createTempGitRepo("catenext-bench-review-cache-");

      await exec("git", ["checkout", "-b", "feat/review-cache"], { cwd: repoRoot });
      await writeFile(
        join(repoRoot, "src/auth.ts"),
        "export const version = 2;\nexport const ready = true;\n",
        "utf8",
      );
      await exec("git", ["add", "src/auth.ts"], { cwd: repoRoot });
      await exec("git", ["commit", "-m", "feat: update auth"], { cwd: repoRoot });
      const headSha = await gitHead(repoRoot);

      const { service, epicId } = await setupSeededProject(repoRoot);
      const taskId = randomUUID();
      const now = Date.UTC(2026, 0, 1, 12, 0, 0);
      const iso = new Date(now).toISOString();
      const review: LocalReview = {
        ref: { base_branch: "main", head_sha: headSha },
        repo: "catenext",
        author: "be",
        updatedAt: iso,
        approvedLocally: false,
      };
      const task: LocalTask = {
        id: taskId,
        epicId,
        title: "Review cache regression task",
        instruction: "Verify diff and context pack",
        status: "NEEDS_REVIEW",
        dependencies: [],
        target: "catenext",
        role: "backend",
        persona: "be",
        position: 0,
        requiresApproval: true,
        revision: 0,
        stale: false,
        scope_files: ["src/auth.ts"],
        handoff: {
          files_modified: ["src/auth.ts"],
          key_decisions: ["DECISION-CACHE-1: bump auth version"],
          notes_for_next_agent: "Inspect auth diff and verify cache behavior.",
          verification_command: "pnpm test",
          git_branch: "feat/review-cache",
          last_commit_hash: headSha,
          pull_request: { base_branch: "main", head_sha: headSha },
        },
        review,
      };
      const project: LocalProject = {
        repos: ["catenext"],
        epics: [{ id: epicId, title: "Review Cache", description: null }],
        personas: [
          { alias: "be", role: "backend", rules: [], repos: [] },
          { alias: "reviewer", role: "reviewer", rules: [], repos: [] },
        ],
        tasks: [task],
        documents: [
          {
            slug: "sync-board",
            title: "Sync Board",
            kind: "decision",
            version: 1,
            updated_by: "be",
            updated_at: iso,
            size: 120,
            content: buildSyncBoardContent([{ taskId, decision: "DECISION-CACHE-1" }]),
          },
        ],
        permissions: [],
        workspace_roots: [],
        session_prefs: {},
        platform_setup: [],
      };
      const snapshot = snapshotReviewContext({ project, task, review, compact: true });

      // Cold call primes (taskId, headSha) cache.
      const coldMeta = await collectScopedDiffMetaAsync({
        repoRoot,
        baseBranch: "main",
        headSha,
        handoffFiles: ["src/auth.ts"],
        scopeFiles: ["src/auth.ts"],
        maxFiles: 5,
        taskId,
      });
      expect(coldMeta.total_files).toBe(1);

      const warmDiffTimes: number[] = [];
      const warmPackTimes: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const tDiff = performance.now();
        const diffMeta = await collectScopedDiffMetaAsync({
          repoRoot,
          baseBranch: "main",
          headSha,
          handoffFiles: ["src/auth.ts"],
          scopeFiles: ["src/auth.ts"],
          maxFiles: 5,
          taskId,
        });
        warmDiffTimes.push(performance.now() - tDiff);
        expect(diffMeta.total_files).toBe(1);

        const tPack = performance.now();
        const pack = await buildReviewContextPackFromSnapshot(snapshot, repoRoot);
        warmPackTimes.push(performance.now() - tPack);
        expect(pack.byte_length).toBeLessThanOrEqual(REVIEW_CONTEXT_PACK_MAX_BYTES);
      }
      const warmDiffP50Ms = percentile(warmDiffTimes, 50);
      const warmPackP50Ms = percentile(warmPackTimes, 50);
      perfIt(() => {
        expect(warmDiffP50Ms).toBeLessThan(15);
        expect(warmPackP50Ms).toBeLessThan(15);
      });

      // Ensure SQLite file exists on disk, then verify prepareReviewPullRequest runs without touching
      // repoRoot and enrichReviewResult runs asynchronously outside the SQLite writer lock.
      await service.callTool("session_brief", {});
      const dbPath = join(repoRoot, ".catenext", "catenext.sqlite");
      const tasksMap = new Map([[task.id, task]]);
      const prepared = prepareReviewPullRequest(
        {
          action: "refresh",
          task_id: task.id,
          include_context: true,
          compact: true,
        },
        {
          project,
          tasks: tasksMap,
          repoRoot: "/nonexistent-inside-tx",
          repo: "catenext",
          iso,
        },
      );
      expect(prepared.contextSnapshot).toBeDefined();
      expect("review_context_pack" in prepared.result).toBe(false);

      clearReviewContextCache();
      const db = openDatabaseAt(dbPath);
      let writerLockAcquireMs = 0;
      try {
        const [enriched] = await Promise.all([
          enrichReviewResult(prepared, repoRoot),
          (async () => {
            expect(existsSync(`${dbPath}.lock`)).toBe(false);
            const tLock = performance.now();
            db.exec("BEGIN IMMEDIATE; ROLLBACK;");
            writerLockAcquireMs = performance.now() - tLock;
          })(),
        ]);
        if ("reviews" in enriched || !enriched.review_context_pack) {
          throw new Error("Expected enriched review_context_pack");
        }
        expect(enriched.review_context_pack.diff_meta.changed_files[0]?.path).toBe("src/auth.ts");
        expect(enriched.review_context_pack.byte_length).toBeLessThanOrEqual(
          REVIEW_CONTEXT_PACK_MAX_BYTES,
        );
        perfIt(() => expect(writerLockAcquireMs).toBeLessThan(50));
      } finally {
        db.close();
      }
    },
    slow(30_000),
  );

  it(
    "measures token/byte savings on board, brief, and context, plus DONE-epic hiding and archived recall",
    async () => {
      const repoRoot = await createTempGitRepo("catenext-bench-token-slim-");
      const projectId = randomUUID();
      const config = CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: projectId,
        repo_name: "catenext",
        retention: { keep_recent_done_epics: 1, auto_archive_done: false },
      });
      const service = new LocalService(repoRoot, config, "human");
      await service.callTool("upsert_persona", {
        alias: "be",
        role: "backend",
        rules: [
          "Always validate inputs with Zod schemas at API boundaries",
          "Keep database transactions short and deterministic",
          "Never commit secrets or raw environment files",
        ],
      });
      await service.callTool("save_document", {
        slug: "sync-board",
        title: "Sync Board",
        kind: "decision",
        updated_by: "orchestrator",
        content: "DECISION-BENCH-SLIM: keep board, brief, context, and claim payloads compact",
      });

      // Create 4 completed DONE epics so board slimming has measurable impact.
      const doneEpicIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const { epic } = await service.callTool("create_epic", {
          title: `Completed Epic ${i + 1}`,
          description: `Historical epic ${i + 1} with architectural decisions`,
        });
        doneEpicIds.push(epic.id);
        const created = await service.callTool("create_tasks", {
          epic_id: epic.id,
          tasks: [
            {
              ref: `done-${i}`,
              title: `Completed task ${i + 1}`,
              prompt_instruction: `Implement module ${i + 1} with full test coverage`,
              requires_approval: true,
            },
          ],
        });
        const tid = requireValue(created.created[0]?.task_id, "missing done task_id");
        await service.callTool("manage_task", { action: "approve_plan", task_id: tid });
        await service.callTool("manage_task", { action: "start", task_id: tid });
        await service.callTool("manage_task", {
          action: "record",
          task_id: tid,
          handoff_summary: {
            files_modified: [`src/mod-${i}.ts`],
            key_decisions: [`BENCH-ARCHIVE-DECISION-${i + 1}`],
            notes_for_next_agent: `Completed module ${i + 1}`,
            verification_command: "npx vitest run: 5 passed, 0 failed",
            git_branch: `catenext/done-${i}`,
            last_commit_hash: `deadbeef0${i}`,
          },
        });
        await service.callTool("manage_task", { action: "approve", task_id: tid });
      }

      // Create 1 active epic with a completed dependency and two ready tasks for compact vs verbose claim.
      const { epic: activeEpic } = await service.callTool("create_epic", {
        title: "Active Token Optimization Epic",
        description: "Active epic for benchmarking compact vs verbose payloads",
      });
      const activeCreated = await service.callTool("create_tasks", {
        epic_id: activeEpic.id,
        tasks: [
          {
            ref: "dep",
            title: "Completed dependency task",
            prompt_instruction: "Prepare shared contract for downstream tasks",
            persona: "be",
            requires_approval: true,
          },
          {
            ref: "ready-compact",
            title: "Ready task for compact claim",
            prompt_instruction: "Consume shared contract in compact mode",
            persona: "be",
            depends_on: ["dep"],
            requires_approval: true,
          },
          {
            ref: "ready-verbose",
            title: "Ready task for verbose claim",
            prompt_instruction: "Consume shared contract in verbose mode",
            persona: "be",
            depends_on: ["dep"],
            requires_approval: true,
          },
          {
            ref: "draft-brief",
            title: "Pending draft task for brief benchmark",
            prompt_instruction:
              "Implement full validation and telemetry pipeline with detailed audit logging across all endpoints",
            persona: "be",
            requires_approval: true,
          },
        ],
      });
      const depId = requireValue(activeCreated.created[0]?.task_id, "missing dep task_id");
      const compactTaskId = requireValue(
        activeCreated.created[1]?.task_id,
        "missing compact task_id",
      );
      const verboseTaskId = requireValue(
        activeCreated.created[2]?.task_id,
        "missing verbose task_id",
      );

      for (const tid of [depId, compactTaskId, verboseTaskId]) {
        await service.callTool("manage_task", { action: "approve_plan", task_id: tid });
      }
      await service.callTool("manage_task", {
        action: "start",
        task_id: depId,
        agent_alias: "be",
      });
      await service.callTool("manage_task", {
        action: "record",
        task_id: depId,
        handoff_summary: {
          files_modified: ["src/contract.ts", "src/contract.test.ts"],
          key_decisions: [
            "Use compact_handoff for downstream claims",
            "Keep schema backward compatible",
          ],
          notes_for_next_agent: "Contract exported from src/contract.ts; run vitest after edits.",
          verification_command: "npx vitest run src/contract.test.ts: 4 passed, 0 failed",
          git_branch: "catenext/contract",
          last_commit_hash: "cafe1234",
          unresolved_risks: ["Watch payload size on large handoffs"],
          next_steps: ["Wire consumer endpoints"],
        },
      });
      await service.callTool("manage_task", { action: "approve", task_id: depId });

      const client = await connectMcp(service, repoRoot, { role: "orchestrator" });

      // 1) Board: default hides DONE epics, sets done_epic_count, and scopes epics[] under status/task_id.
      const compactBoardCall = await callMcpTool(client, "get_project_board", {});
      const verboseBoardCall = await callMcpTool(client, "get_project_board", {
        compact: false,
        include_done_epics: true,
        verbose: true,
      });
      const compactBoard = JSON.parse(compactBoardCall.text) as {
        epics: Array<{ id: string }>;
        done_epic_count?: number;
      };
      const verboseBoard = JSON.parse(verboseBoardCall.text) as {
        epics: Array<{ id: string }>;
        done_epic_count?: number;
      };
      expect(compactBoard.done_epic_count).toBe(4);
      expect(compactBoard.epics.map((e) => e.id)).toEqual([activeEpic.id]);
      expect(verboseBoard.done_epic_count).toBeUndefined();
      expect(verboseBoard.epics).toHaveLength(5);
      expect(Buffer.byteLength(compactBoardCall.text, "utf8")).toBeLessThan(
        Buffer.byteLength(verboseBoardCall.text, "utf8"),
      );
      expect(estimateTokens(compactBoardCall.text)).toBeLessThan(
        estimateTokens(verboseBoardCall.text),
      );

      const scopedByStatus = JSON.parse(
        (await callMcpTool(client, "get_project_board", { status: ["TODO"] })).text,
      ) as { epics: Array<{ id: string }> };
      expect(scopedByStatus.epics.map((e) => e.id)).toEqual([activeEpic.id]);

      const firstDoneId = requireValue(doneEpicIds[0], "missing doneEpicIds[0]");
      const scopedByTask = JSON.parse(
        (await callMcpTool(client, "get_project_board", { task_id: compactTaskId })).text,
      ) as { epics: Array<{ id: string }>; tasks: Array<{ id: string }> };
      expect(scopedByTask.epics.map((e) => e.id)).toEqual([activeEpic.id]);
      expect(scopedByTask.tasks.map((t) => t.id)).toEqual([compactTaskId]);

      // 2) Brief: default (verbose: false) vs verbose: true byte/token reduction.
      const compactBriefCall = await callMcpTool(client, "session_brief", {});
      const verboseBriefCall = await callMcpTool(client, "session_brief", { verbose: true });
      expect(Buffer.byteLength(compactBriefCall.text, "utf8")).toBeLessThan(
        Buffer.byteLength(verboseBriefCall.text, "utf8"),
      );
      expect(estimateTokens(compactBriefCall.text)).toBeLessThan(
        estimateTokens(verboseBriefCall.text),
      );

      // 3) Context: compact vs verbose byte/token reduction.
      const compactCtxCall = await callMcpTool(client, "get_project_context", {
        agent_alias: "be",
        compact: true,
      });
      const verboseCtxCall = await callMcpTool(client, "get_project_context", {
        agent_alias: "be",
        compact: false,
      });
      expect(Buffer.byteLength(compactCtxCall.text, "utf8")).toBeLessThan(
        Buffer.byteLength(verboseCtxCall.text, "utf8"),
      );
      expect(estimateTokens(compactCtxCall.text)).toBeLessThan(estimateTokens(verboseCtxCall.text));

      // 5) Archive DONE epics + GC, then verify MCP search_context still recalls archived epic context.
      await service.archiveDoneEpics({ keep: 0 });
      await service.gc({ compact_history: true });
      const searchCall = await callMcpTool(client, "search_context", {
        query: "BENCH-ARCHIVE-DECISION-1",
      });
      const searchOut = JSON.parse(searchCall.text) as {
        hits: Array<{ source: string; ref: string }>;
      };
      expect(searchOut.hits.some((h) => h.source === "epic_summary" && h.ref === firstDoneId)).toBe(
        true,
      );
    },
    slow(30_000),
  );
});
