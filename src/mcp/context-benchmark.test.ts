import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CatenextConfigSchema,
  CLAIM_CONTEXT_PACK_MAX_BYTES,
  estimateTokens,
  type HandoffSummary,
  type McpToolName,
  REVIEW_CONTEXT_PACK_MAX_BYTES,
} from "@catenext/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { LocalProject, LocalReview, LocalTask } from "../core/state.js";
import { indexProjectGraph, microReindexModifiedFiles } from "../db/graph-index.js";
import { mapScopeFilesToTests } from "../db/graph-summary.js";
import { openDatabaseAt } from "../db/open.js";
import {
  buildReviewContextPackFromSnapshot,
  clearReviewContextCache,
  collectScopedDiffMetaAsync,
  snapshotReviewContext,
} from "../review/index.js";
import { enrichReviewResult, prepareReviewPullRequest } from "../review/workflow.js";
import { boundClaimContextPack, snapshotClaimContext } from "../service/claim-context.js";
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

interface ScenarioResult {
  scenario: "new_task" | "revision" | "review";
  strategy: string;
  toolCalls: number;
  totalResponseBytes: number;
  proxyTokenEstimate: number;
  decisionsRetrieved: boolean;
  claimLockP50Ms: number;
  claimLockP95Ms: number;
  perCallBytes: Array<{ tool: string; bytes: number }>;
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

function makeHandoff(sha: string, tag: string): HandoffSummary {
  return {
    files_modified: ["apps/cli/src/mcp/catalog.ts", "apps/cli/src/local-claim-context.ts"],
    key_decisions: [`${tag}: keep schema compact and preserve uuid format`],
    verification_command: "pnpm --filter catenext exec vitest run src/mcp: 14 passed, 0 failed",
    notes_for_next_agent:
      `${tag} completed cleanly. ` +
      "Verified compact schema stripping, role filtering, and bounded sync-board excerpt behavior in isolated unit tests.",
    git_branch: `feat/${tag.toLowerCase()}`,
    last_commit_hash: sha,
  };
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
        { name: "worker_no_crud", role: "worker", allowCrud: false },
        { name: "reviewer_no_crud", role: "reviewer", allowCrud: false },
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
      const worker = getProfile("worker_no_crud");
      const reviewer = getProfile("reviewer_no_crud");
      const orch = getProfile("orchestrator_no_crud");
      const def = getProfile("default_no_crud");
      const all = getProfile("all_with_crud");
      expect(worker.toolCount).toBe(18);
      expect(reviewer.toolCount).toBe(15);
      expect(orch.toolCount).toBe(31);
      expect(def.toolCount).toBe(36);
      expect(all.toolCount).toBe(40);
      for (const roleSummary of [worker, reviewer, orch]) {
        expect(roleSummary.toolNames).toContain("symbol_references");
        expect(roleSummary.toolNames).toContain("code_map");
        expect(roleSummary.toolNames).toContain("find_files");
        expect(roleSummary.toolNames).toContain("read_symbol");
      }
      expect(worker.responseBytes).toBeLessThan(def.responseBytes * 0.65);
      expect(reviewer.responseBytes).toBeLessThan(def.responseBytes * 0.65);
      expect(orch.responseBytes).toBeLessThan(all.responseBytes * 0.85);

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
      const worker = await connectMcp(service, repoRoot, { role: "worker" });
      const orch = await connectMcp(service, repoRoot, { role: "orchestrator" });
      const first = await worker.listTools();
      const cursor = requireValue(first.nextCursor, "worker catalog must paginate");
      await expect(orch.listTools({ cursor })).rejects.toThrow(/cursor/i);
      for (const bad of [
        "not-a-cursor!",
        "",
        Buffer.from("catenext-tools-v1:worker:999").toString("base64url"),
      ]) {
        await expect(worker.listTools({ cursor: bad })).rejects.toThrow(/cursor/i);
      }
      const workerAll = await listAllTools(worker);
      expect(workerAll.tools.map((t) => t.name)).not.toContain("create_tasks");
      expect(workerAll.tools.map((t) => t.name)).not.toContain("manage_task");

      const prev = process.env.CATENEXT_MCP_COMPACT;
      process.env.CATENEXT_MCP_COMPACT = "0";
      try {
        const legacy = await connectMcp(service, repoRoot, { role: "worker" });
        const page = await legacy.listTools();
        expect(page.nextCursor).toBeUndefined();
        expect(page.tools.map((t) => t.name)).toEqual(toolsForRole("worker"));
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
    "benchmarks new task, revision, and review scenarios across retrieval strategies",
    async () => {
      const results: ScenarioResult[] = [];
      const iterations = 10;

      // ------------------------------------------------------------------
      // Scenario 1: New Task (2 dependency handoffs + sync-board decision)
      // ------------------------------------------------------------------
      {
        const repoRoot = await createTempGitRepo("catenext-bench-new-");
        const sha = await gitHead(repoRoot);
        const { service, epicId } = await setupSeededProject(repoRoot);
        const { created } = await service.callTool("create_tasks", {
          epic_id: epicId,
          tasks: [
            {
              ref: "dep1",
              title: "Dep 1",
              prompt_instruction: "Complete dep 1",
              persona: "be",
              role: "backend",
            },
            {
              ref: "dep2",
              title: "Dep 2",
              prompt_instruction: "Complete dep 2",
              persona: "be",
              role: "backend",
            },
            {
              ref: "target",
              title: "Implement compact MCP handler",
              prompt_instruction: "Implement handler following sync-board decisions.",
              persona: "be",
              role: "backend",
              depends_on: ["dep1", "dep2"],
              scope_files: ["apps/cli/src/mcp/server.ts"],
            },
          ],
        });
        const id = (ref: string) =>
          requireValue(
            created.find((t) => t.ref === ref),
            `Missing created task ref: ${ref}`,
          ).task_id;
        for (const ref of ["dep1", "dep2"]) {
          await service.callTool("manage_task", { action: "approve_plan", task_id: id(ref) });
          const c = await service.callTool("claim_task", { task_id: id(ref), agent_alias: "be" });
          await service.callTool("complete_handoff", {
            task_id: id(ref),
            lease_id: c.lease_id,
            handoff_summary: makeHandoff(sha, ref.toUpperCase()),
          });
          await service.callTool("manage_task", { action: "approve", task_id: id(ref) });
        }
        await service.callTool("manage_task", { action: "approve_plan", task_id: id("target") });
        await service.callTool("save_document", {
          slug: "sync-board",
          title: "Sync Board",
          kind: "decision",
          content: buildSyncBoardContent([{ taskId: id("target"), decision: "DECISION-ALPHA-42" }]),
        });

        const client = await connectMcp(service, repoRoot, { role: "worker" });

        const strategies = [
          {
            name: "A_unpacked_full_doc",
            compact: false,
            includeContext: false,
            mode: "full" as const,
          },
          {
            name: "B1_compact_outline_section",
            compact: true,
            includeContext: false,
            mode: "outline_section" as const,
          },
          {
            name: "B2_compact_direct_section",
            compact: true,
            includeContext: false,
            mode: "direct_section" as const,
          },
          {
            name: "C_compact_context_pack",
            compact: true,
            includeContext: true,
            mode: "none" as const,
          },
        ];

        for (const strat of strategies) {
          const lockTimes: number[] = [];
          let lastClaim!: CallMeasurement;
          for (let i = 0; i < iterations; i++) {
            const t0 = performance.now();
            lastClaim = await callMcpTool(client, "claim_task", {
              task_id: id("target"),
              agent_alias: "be",
              compact: strat.compact,
              include_context: strat.includeContext,
            });
            lockTimes.push(performance.now() - t0);
            const leaseId = (JSON.parse(lastClaim.text) as { lease_id: string }).lease_id;
            if (i < iterations - 1) {
              await callMcpTool(client, "release_task", {
                task_id: id("target"),
                lease_id: leaseId,
              });
            }
          }

          const calls: CallMeasurement[] = [lastClaim];
          if (strat.mode === "full") {
            calls.push(await callMcpTool(client, "get_document", { slug: "sync-board" }));
          } else if (strat.mode === "outline_section") {
            calls.push(
              await callMcpTool(client, "get_document", { slug: "sync-board", outline_only: true }),
            );
            calls.push(
              await callMcpTool(client, "get_document", {
                slug: "sync-board",
                section: "Decisions",
              }),
            );
          } else if (strat.mode === "direct_section") {
            calls.push(
              await callMcpTool(client, "get_document", {
                slug: "sync-board",
                section: "Decisions",
              }),
            );
          }

          const leaseId = (JSON.parse(lastClaim.text) as { lease_id: string }).lease_id;
          calls.push(
            await callMcpTool(client, "complete_handoff", {
              task_id: id("target"),
              lease_id: leaseId,
              handoff_summary: makeHandoff(sha, "TARGET"),
            }),
          );

          const combinedText = calls.map((c) => c.text).join("\n");
          const hasDecision = combinedText.includes("DECISION-ALPHA-42");
          const hasDep1 = combinedText.includes("DEP1: keep schema compact");
          const hasDep2 = combinedText.includes("DEP2: keep schema compact");
          expect({ strategy: strat.name, hasDecision, hasDep1, hasDep2 }).toEqual({
            strategy: strat.name,
            hasDecision: true,
            hasDep1: true,
            hasDep2: true,
          });
          const decisionsRetrieved = hasDecision && hasDep1 && hasDep2;

          const totalBytes = calls.reduce((acc, c) => acc + c.responseBytes, 0);
          results.push({
            scenario: "new_task",
            strategy: strat.name,
            toolCalls: calls.length,
            totalResponseBytes: totalBytes,
            proxyTokenEstimate: estimateTokens(combinedText),
            decisionsRetrieved,
            claimLockP50Ms: percentile(lockTimes, 50),
            claimLockP95Ms: percentile(lockTimes, 95),
            perCallBytes: calls.map((c) => ({ tool: c.tool, bytes: c.responseBytes })),
          });

          // Reset task back to TODO for next strategy by releasing via revision or direct service
          // Since complete_handoff moved it to NEEDS_REVIEW, revise + approve resets to TODO cleanly.
          await service.callTool("manage_task", {
            action: "request_revision",
            task_id: id("target"),
            feedback: "Reset for next benchmark strategy",
          });
        }
      }

      // ------------------------------------------------------------------
      // Scenario 2: Revision (revision_count >= 1 + feedback + sync-board)
      // ------------------------------------------------------------------
      {
        const repoRoot = await createTempGitRepo("catenext-bench-rev-");
        const sha = await gitHead(repoRoot);
        const { service, epicId } = await setupSeededProject(repoRoot);
        const { created } = await service.callTool("create_tasks", {
          epic_id: epicId,
          tasks: [
            {
              ref: "dep1",
              title: "Base schema",
              prompt_instruction: "Create base schema",
              persona: "be",
              role: "backend",
            },
            {
              ref: "rev_target",
              title: "Fix validation edge case",
              prompt_instruction: "Apply review feedback.",
              persona: "be",
              role: "backend",
              depends_on: ["dep1"],
            },
          ],
        });
        const id = (ref: string) =>
          requireValue(
            created.find((t) => t.ref === ref),
            `Missing created task ref: ${ref}`,
          ).task_id;
        await service.callTool("manage_task", { action: "approve_plan", task_id: id("dep1") });
        const depClaim = await service.callTool("claim_task", {
          task_id: id("dep1"),
          agent_alias: "be",
        });
        await service.callTool("complete_handoff", {
          task_id: id("dep1"),
          lease_id: depClaim.lease_id,
          handoff_summary: makeHandoff(sha, "DEP1"),
        });
        await service.callTool("manage_task", { action: "approve", task_id: id("dep1") });

        await service.callTool("manage_task", {
          action: "approve_plan",
          task_id: id("rev_target"),
        });
        const firstClaim = await service.callTool("claim_task", {
          task_id: id("rev_target"),
          agent_alias: "be",
        });
        await service.callTool("complete_handoff", {
          task_id: id("rev_target"),
          lease_id: firstClaim.lease_id,
          handoff_summary: makeHandoff(sha, "FIRST_PASS"),
        });
        await service.callTool("manage_task", {
          action: "request_revision",
          task_id: id("rev_target"),
          feedback: "REVISION-FIX-99: reject empty slug before writing to SQLite.",
        });
        await service.callTool("save_document", {
          slug: "sync-board",
          title: "Sync Board",
          kind: "decision",
          content: buildSyncBoardContent([
            { taskId: id("rev_target"), decision: "DECISION-BETA-17" },
          ]),
        });

        const client = await connectMcp(service, repoRoot, { role: "worker" });

        const strategies = [
          {
            name: "A_unpacked_full_doc",
            compact: false,
            includeContext: false,
            mode: "full" as const,
          },
          {
            name: "B2_compact_direct_section",
            compact: true,
            includeContext: false,
            mode: "direct_section" as const,
          },
          {
            name: "C_compact_context_pack",
            compact: true,
            includeContext: true,
            mode: "none" as const,
          },
        ];

        for (const strat of strategies) {
          const lockTimes: number[] = [];
          let lastClaim!: CallMeasurement;
          for (let i = 0; i < iterations; i++) {
            const t0 = performance.now();
            lastClaim = await callMcpTool(client, "claim_task", {
              task_id: id("rev_target"),
              agent_alias: "be",
              compact: strat.compact,
              include_context: strat.includeContext,
            });
            lockTimes.push(performance.now() - t0);
            const leaseId = (JSON.parse(lastClaim.text) as { lease_id: string }).lease_id;
            if (i < iterations - 1) {
              await callMcpTool(client, "release_task", {
                task_id: id("rev_target"),
                lease_id: leaseId,
              });
            }
          }

          const calls: CallMeasurement[] = [lastClaim];
          if (strat.mode === "full") {
            calls.push(await callMcpTool(client, "get_document", { slug: "sync-board" }));
          } else if (strat.mode === "direct_section") {
            calls.push(
              await callMcpTool(client, "get_document", {
                slug: "sync-board",
                section: "Decisions",
              }),
            );
          }

          const leaseId = (JSON.parse(lastClaim.text) as { lease_id: string }).lease_id;
          calls.push(
            await callMcpTool(client, "complete_handoff", {
              task_id: id("rev_target"),
              lease_id: leaseId,
              handoff_summary: makeHandoff(sha, "REV_DONE"),
            }),
          );

          const combinedText = calls.map((c) => c.text).join("\n");
          const decisionsRetrieved =
            combinedText.includes("REVISION-FIX-99") && combinedText.includes("DECISION-BETA-17");
          expect(decisionsRetrieved).toBe(true);

          const totalBytes = calls.reduce((acc, c) => acc + c.responseBytes, 0);
          results.push({
            scenario: "revision",
            strategy: strat.name,
            toolCalls: calls.length,
            totalResponseBytes: totalBytes,
            proxyTokenEstimate: estimateTokens(combinedText),
            decisionsRetrieved,
            claimLockP50Ms: percentile(lockTimes, 50),
            claimLockP95Ms: percentile(lockTimes, 95),
            perCallBytes: calls.map((c) => ({ tool: c.tool, bytes: c.responseBytes })),
          });

          await service.callTool("manage_task", {
            action: "request_revision",
            task_id: id("rev_target"),
            feedback: "REVISION-FIX-99: reject empty slug before writing to SQLite.",
          });
        }
      }

      // ------------------------------------------------------------------
      // Scenario 3: Review (review_pull_request claim + diff + sync-board)
      // ------------------------------------------------------------------
      {
        const repoRoot = await createTempGitRepo("catenext-bench-review-");
        await writeFile(join(repoRoot, "src/auth.ts"), "export const version = 2;\n", "utf8");
        await exec("git", ["add", "src/auth.ts"], { cwd: repoRoot });
        await exec("git", ["commit", "-m", "feat: bump auth version"], { cwd: repoRoot });
        const headSha = await gitHead(repoRoot);

        const { service, epicId } = await setupSeededProject(repoRoot);
        const { created } = await service.callTool("create_tasks", {
          epic_id: epicId,
          tasks: [
            {
              ref: "rev_task",
              title: "Update auth version",
              prompt_instruction: "Bump auth version and verify.",
              persona: "be",
              role: "backend",
              scope_files: ["src/auth.ts"],
            },
          ],
        });
        const taskId = requireValue(created[0], "Expected at least one created task").task_id;
        await service.callTool("manage_task", { action: "approve_plan", task_id: taskId });
        const claim = await service.callTool("claim_task", { task_id: taskId, agent_alias: "be" });
        await service.callTool("complete_handoff", {
          task_id: taskId,
          lease_id: claim.lease_id,
          handoff_summary: {
            files_modified: ["src/auth.ts"],
            key_decisions: ["DECISION-REVIEW-73: bump auth version to 2"],
            verification_command: "pnpm test: 5 passed, 0 failed",
            notes_for_next_agent:
              "Updated src/auth.ts to version 2 and verified all downstream callers remain compatible with the exported constant.",
            git_branch: "main",
            last_commit_hash: headSha,
            pull_request: { base_branch: "main", head_sha: headSha },
          },
        });
        await service.callTool("save_document", {
          slug: "sync-board",
          title: "Sync Board",
          kind: "decision",
          content: buildSyncBoardContent([{ taskId, decision: "DECISION-REVIEW-73" }]),
        });

        const strategies = [
          {
            name: "A_unpacked_full_doc",
            compact: false,
            includeContext: false,
            mode: "full" as const,
          },
          {
            name: "B2_compact_direct_section",
            compact: true,
            includeContext: false,
            mode: "direct_section" as const,
          },
          {
            name: "C_compact_review_pack",
            compact: true,
            includeContext: true,
            mode: "none" as const,
          },
        ];

        for (const strat of strategies) {
          const client = await connectMcp(service, repoRoot, { role: "worker" });
          const lockTimes: number[] = [];
          let claimCall!: CallMeasurement;
          // Measure review claim + submit across iterations (re-opening review via request_revision + re-handoff)
          for (let i = 0; i < iterations; i++) {
            const t0 = performance.now();
            claimCall = await callMcpTool(client, "review_pull_request", {
              request: {
                action: "claim",
                task_id: taskId,
                agent_alias: "reviewer",
                compact: strat.compact,
                include_context: strat.includeContext,
              },
            });
            lockTimes.push(performance.now() - t0);
            if (i < iterations - 1) {
              const leaseId = (JSON.parse(claimCall.text) as { lease_id: string }).lease_id;
              await callMcpTool(client, "review_pull_request", {
                request: {
                  action: "submit",
                  task_id: taskId,
                  head_sha: headSha,
                  lease_id: leaseId,
                  decision: "request_changes",
                  feedback: "Re-open for next benchmark iteration",
                },
              });
              const reClaim = await service.callTool("claim_task", {
                task_id: taskId,
                agent_alias: "be",
              });
              await service.callTool("complete_handoff", {
                task_id: taskId,
                lease_id: reClaim.lease_id,
                handoff_summary: {
                  files_modified: ["src/auth.ts"],
                  key_decisions: ["DECISION-REVIEW-73: bump auth version to 2"],
                  verification_command: "pnpm test: 5 passed, 0 failed",
                  notes_for_next_agent:
                    "Updated src/auth.ts to version 2 and verified all downstream callers remain compatible with the exported constant.",
                  git_branch: "main",
                  last_commit_hash: headSha,
                  pull_request: { base_branch: "main", head_sha: headSha },
                },
              });
            }
          }

          const calls: CallMeasurement[] = [claimCall];
          if (strat.mode === "full") {
            calls.push(await callMcpTool(client, "get_document", { slug: "sync-board" }));
          } else if (strat.mode === "direct_section") {
            calls.push(
              await callMcpTool(client, "get_document", {
                slug: "sync-board",
                section: "Decisions",
              }),
            );
          }

          const leaseId = (JSON.parse(claimCall.text) as { lease_id: string }).lease_id;
          calls.push(
            await callMcpTool(client, "review_pull_request", {
              request: {
                action: "submit",
                task_id: taskId,
                head_sha: headSha,
                lease_id: leaseId,
                decision: "approve",
                feedback: "LGTM: verified auth version bump and tests.",
              },
            }),
          );

          const combinedText = calls.map((c) => c.text).join("\n");
          const decisionsRetrieved =
            combinedText.includes("DECISION-REVIEW-73") && combinedText.includes("src/auth.ts");
          expect(decisionsRetrieved).toBe(true);

          const totalBytes = calls.reduce((acc, c) => acc + c.responseBytes, 0);
          results.push({
            scenario: "review",
            strategy: strat.name,
            toolCalls: calls.length,
            totalResponseBytes: totalBytes,
            proxyTokenEstimate: estimateTokens(combinedText),
            decisionsRetrieved,
            claimLockP50Ms: percentile(lockTimes, 50),
            claimLockP95Ms: percentile(lockTimes, 95),
            perCallBytes: calls.map((c) => ({ tool: c.tool, bytes: c.responseBytes })),
          });

          // Reset review state back to NEEDS_REVIEW for next strategy
          await service.callTool("manage_task", {
            action: "request_revision",
            task_id: taskId,
            feedback: "Reset for next benchmark strategy",
          });
          const reClaim = await service.callTool("claim_task", {
            task_id: taskId,
            agent_alias: "be",
          });
          await service.callTool("complete_handoff", {
            task_id: taskId,
            lease_id: reClaim.lease_id,
            handoff_summary: {
              files_modified: ["src/auth.ts"],
              key_decisions: ["DECISION-REVIEW-73: bump auth version to 2"],
              verification_command: "pnpm test: 5 passed, 0 failed",
              notes_for_next_agent:
                "Updated src/auth.ts to version 2 and verified all downstream callers remain compatible with the exported constant.",
              git_branch: "main",
              last_commit_hash: headSha,
              pull_request: { base_branch: "main", head_sha: headSha },
            },
          });
        }
      }

      // Assert every scenario retrieved its required decisions
      expect(results.every((r) => r.decisionsRetrieved)).toBe(true);

      // Assert compact + context pack reduces tool calls vs baseline in new_task and revision
      const findResult = (scenario: ScenarioResult["scenario"], strategy: string) =>
        requireValue(
          results.find((r) => r.scenario === scenario && r.strategy === strategy),
          `Missing benchmark result for ${scenario} / ${strategy}`,
        );
      const newA = findResult("new_task", "A_unpacked_full_doc");
      const newC = findResult("new_task", "C_compact_context_pack");
      expect(newC.toolCalls).toBeLessThan(newA.toolCalls);
      expect(newC.totalResponseBytes).toBeLessThan(newA.totalResponseBytes);

      const revA = findResult("revision", "A_unpacked_full_doc");
      const revC = findResult("revision", "C_compact_context_pack");
      expect(revC.toolCalls).toBeLessThan(revA.toolCalls);
      expect(revC.totalResponseBytes).toBeLessThan(revA.totalResponseBytes);

      if (process.env.CATENEXT_BENCHMARK_PRINT === "1") {
        console.log("SCENARIO_BENCHMARK", JSON.stringify(results));
      }
    },
    slow(180_000),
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
          action: "claim",
          task_id: task.id,
          agent_alias: "reviewer",
          include_context: true,
          compact: true,
        },
        {
          project,
          tasks: tasksMap,
          repoRoot: "/nonexistent-inside-tx",
          repo: "catenext",
          overrides: undefined,
          now,
          iso,
          personaForAlias: (alias) => ({
            alias,
            role: alias === "reviewer" ? "reviewer" : "backend",
            rules: [],
            repos: [],
          }),
          dirty: () => {},
          recordEvent: () => {},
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
    "enforces microReindexModifiedFiles, mapScopeFilesToTests/snapshotClaimContext latency, <= 6144 B ClaimContextPack cap, and dist bundle budget if built",
    async () => {
      const repoRoot = await mkdtemp(join(tmpdir(), "catenext-bench-claim-"));
      tempRoots.push(repoRoot);
      await mkdir(join(repoRoot, "src"), { recursive: true });
      await mkdir(join(repoRoot, ".catenext"), { recursive: true });
      await writeFile(join(repoRoot, "src/auth.ts"), "export const version = 1;\n", "utf8");
      await writeFile(
        join(repoRoot, "src/auth.test.ts"),
        'import { version } from "./auth.js";\nexport const ok = version === 1;\n',
        "utf8",
      );
      await writeFile(join(repoRoot, "src/util.ts"), "export const flag = true;\n", "utf8");
      await writeFile(
        join(repoRoot, "src/util.test.ts"),
        'import { flag } from "./util.js";\nexport const ok = flag;\n',
        "utf8",
      );

      const dbPath = join(repoRoot, ".catenext", "bench-graph.sqlite");
      const projectId = randomUUID();
      const initDb = openDatabaseAt(dbPath);
      try {
        initDb
          .prepare("INSERT OR IGNORE INTO projects (id, created_at) VALUES (?, ?)")
          .run(projectId, "2026-01-01T00:00:00.000Z");
      } finally {
        initDb.close();
      }

      await indexProjectGraph(dbPath, projectId, repoRoot);

      await writeFile(
        join(repoRoot, "src/auth.ts"),
        "export const version = 2;\nexport function verifyToken() { return true; }\n",
        "utf8",
      );
      const tMicro = performance.now();
      const micro = await microReindexModifiedFiles(
        dbPath,
        projectId,
        [{ rootId: null, dir: repoRoot }],
        ["src/auth.ts"],
      );
      const microMs = performance.now() - tMicro;
      expect(micro.applied).toBe(true);
      expect(micro.reindexed).toBe(1);
      perfIt(() => expect(microMs).toBeLessThan(500));

      const epicId = randomUUID();
      const taskId = randomUUID();
      const project: LocalProject = {
        repos: ["catenext"],
        epics: [{ id: epicId, title: "Claim Context Bench", description: "Measure claim latency" }],
        personas: [],
        tasks: [],
        documents: [
          {
            slug: "sync-board",
            title: "Sync Board",
            kind: "decision",
            version: 1,
            updated_by: "be",
            updated_at: "2026-01-01T00:00:00.000Z",
            size: 120,
            content: buildSyncBoardContent([{ taskId, decision: "DECISION-CLAIM-9" }]),
          },
        ],
        permissions: [],
        workspace_roots: [],
        session_prefs: {},
        platform_setup: [],
      };
      const task: LocalTask = {
        id: taskId,
        epicId,
        title: "Claim context latency task",
        instruction: "Implement auth verification",
        status: "IN_PROGRESS",
        dependencies: [],
        target: "catenext",
        role: "backend",
        persona: "be",
        position: 0,
        requiresApproval: false,
        revision: 0,
        stale: false,
        scope_files: ["src/auth.ts"],
      };

      const db = openDatabaseAt(dbPath);
      try {
        const mapTimes: number[] = [];
        const snapTimes: number[] = [];
        let lastSnap!: ReturnType<typeof snapshotClaimContext>;
        for (let i = 0; i < 10; i += 1) {
          const tMap = performance.now();
          const mapped = mapScopeFilesToTests(db, projectId, ["src/auth.ts"], { limit: 6 });
          mapTimes.push(performance.now() - tMap);
          expect(mapped).toContain("src/auth.test.ts");

          const tSnap = performance.now();
          lastSnap = snapshotClaimContext({
            project,
            task,
            db,
            projectId,
            graphRootDirs: () => [{ rootId: null, dir: repoRoot }],
          });
          snapTimes.push(performance.now() - tSnap);
        }

        perfIt(() => {
          expect(percentile(mapTimes, 50)).toBeLessThan(25);
          expect(percentile(snapTimes, 50)).toBeLessThan(25);
        });
        expect(lastSnap.pack.test_files).toContain("src/auth.test.ts");

        const fitted = boundClaimContextPack(lastSnap.pack);
        expect(Buffer.byteLength(JSON.stringify(fitted), "utf8")).toBeLessThanOrEqual(
          CLAIM_CONTEXT_PACK_MAX_BYTES,
        );
        expect(CLAIM_CONTEXT_PACK_MAX_BYTES).toBe(6144);

        const oversized = boundClaimContextPack({
          ...lastSnap.pack,
          sync_board_excerpt: "x".repeat(6100),
        });
        expect(oversized.truncated).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(oversized), "utf8")).toBeLessThanOrEqual(6144);
      } finally {
        db.close();
      }

      // Verify code_map and find_files via MCP worker client stay within requested byte budgets.
      const { config, service } = await setupSeededProject(repoRoot);
      await indexProjectGraph(service.stateFile, config.project_id, repoRoot);
      const workerClient = await connectMcp(service, repoRoot, { role: "worker" });
      const findFilesCall = await callMcpTool(workerClient, "find_files", { prefix: "src" });
      const foundFiles = JSON.parse(findFilesCall.text) as {
        indexed: boolean;
        files: Array<{ path: string }>;
      };
      expect(foundFiles.indexed).toBe(true);
      expect(foundFiles.files.map((f) => f.path)).toContain("src/auth.ts");

      const codeMapCall = await callMcpTool(workerClient, "code_map", {
        paths: ["src/auth.ts"],
        max_bytes: 2048,
      });
      expect(codeMapCall.responseBytes).toBeLessThanOrEqual(2048);
      const mapped = JSON.parse(codeMapCall.text) as {
        indexed: boolean;
        files: Array<{ path: string }>;
        tests: string[];
      };
      expect(mapped.indexed).toBe(true);
      expect(mapped.files[0]?.path).toBe("src/auth.ts");
      expect(mapped.tests).toContain("src/auth.test.ts");

      // Check dist/index.js bundle size budget only when already built so unbuilt runs never fail.
      const distBundlePath = resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../dist/index.js",
      );
      if (existsSync(distBundlePath)) {
        expect(statSync(distBundlePath).size).toBeLessThan(1_000_000);
      }
    },
    slow(30_000),
  );

  it(
    "bounds ClaimContextPack across non-sync_board_excerpt overflow paths and supports claim_task with worktree + compact + include_context",
    async () => {
      const basePack = {
        epic_summary: "Short epic summary",
        sync_board_excerpt: "DECISION-OVERFLOW: keep pack bounded",
        skills_hint: ["tdd", "docs-hygiene"],
        test_files: ["src/auth.test.ts"],
      };

      // 0) Priority truncation shrinks sync_board_excerpt (~400 chars) & epic_summary (~120 chars)
      // before dropping symbol_locations, test_files, or graph_slice.
      const withLongNarrative = boundClaimContextPack({
        epic_summary: "E".repeat(240),
        sync_board_excerpt: "S".repeat(6000),
        skills_hint: ["tdd"],
        test_files: ["src/auth.test.ts"],
        graph_slice: [
          {
            path: "src/auth.ts",
            symbols: ["verifyToken"],
            edges: [{ kind: "imports", from: "src/auth.ts", to: "src/util.ts" }],
            symbol_locations: [{ name: "verifyToken", line: 2 }],
            impact_count: 1,
          },
        ],
      });
      expect(withLongNarrative.truncated).toBe(true);
      expect(Array.from(withLongNarrative.sync_board_excerpt ?? "").length).toBeLessThanOrEqual(
        400,
      );
      expect(withLongNarrative.graph_slice?.[0]?.symbol_locations).toEqual([
        { name: "verifyToken", line: 2 },
      ]);
      expect(withLongNarrative.test_files).toEqual(["src/auth.test.ts"]);
      expect(Buffer.byteLength(JSON.stringify(withLongNarrative), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      // 1) graph_slice with oversized symbol_locations strips symbol_locations first and keeps graph_slice + test_files.
      const withLargeLocations = boundClaimContextPack({
        ...basePack,
        graph_slice: [
          {
            path: "src/auth.ts",
            symbols: ["verifyToken"],
            edges: [{ kind: "imports", from: "src/auth.ts", to: "src/util.ts" }],
            symbol_locations: Array.from({ length: 180 }, (_, idx) => ({
              name: `sym_${idx}_${"a".repeat(24)}`,
              line: idx + 1,
            })),
          },
        ],
      });
      expect(withLargeLocations.truncated).toBe(true);
      expect(withLargeLocations.test_files).toEqual(["src/auth.test.ts"]);
      expect(withLargeLocations.graph_slice?.[0]?.path).toBe("src/auth.ts");
      expect(withLargeLocations.graph_slice?.[0]?.symbol_locations).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(withLargeLocations), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      // 2) Oversized test_files drops test_files while preserving graph_slice and sync_board_excerpt.
      const withOversizedTests = boundClaimContextPack({
        ...basePack,
        test_files: Array.from(
          { length: 200 },
          (_, idx) => `src/features/mod-${idx}/index.test.ts`,
        ),
        graph_slice: [
          {
            path: "src/auth.ts",
            symbols: ["verifyToken"],
            edges: [{ kind: "imports", from: "src/auth.ts", to: "src/util.ts" }],
          },
        ],
      });
      expect(withOversizedTests.truncated).toBe(true);
      expect(withOversizedTests.test_files).toBeUndefined();
      expect(withOversizedTests.graph_slice?.[0]?.path).toBe("src/auth.ts");
      expect(withOversizedTests.sync_board_excerpt).toBe(basePack.sync_board_excerpt);
      expect(Buffer.byteLength(JSON.stringify(withOversizedTests), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      // 3) Oversized graph_slice (even without symbol_locations) drops test_files & graph_slice.
      const withOversizedGraph = boundClaimContextPack({
        ...basePack,
        graph_slice: Array.from({ length: 80 }, (_, idx) => ({
          path: `src/modules/area-${idx}/service.ts`,
          symbols: [`handler_${idx}`, `helper_${idx}`],
          edges: [
            {
              kind: "imports",
              from: `src/modules/area-${idx}/service.ts`,
              to: `src/modules/area-${idx}/repo.ts`,
            },
          ],
        })),
      });
      expect(withOversizedGraph.truncated).toBe(true);
      expect(withOversizedGraph.test_files).toBeUndefined();
      expect(withOversizedGraph.graph_slice).toBeUndefined();
      expect(withOversizedGraph.sync_board_excerpt).toBe(basePack.sync_board_excerpt);
      expect(Buffer.byteLength(JSON.stringify(withOversizedGraph), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      // 4) Oversized skills_hint and epic_summary shrink epic_summary and drop skills_hint so final size stays <= 6144 B.
      const withOversizedMeta = boundClaimContextPack({
        epic_summary: "E".repeat(6300),
        skills_hint: Array.from({ length: 220 }, (_, idx) => `skill-${idx}-${"s".repeat(20)}`),
        sync_board_excerpt: "DECISION-SHORT",
      });
      expect(withOversizedMeta.truncated).toBe(true);
      expect(withOversizedMeta.skills_hint).toBeUndefined();
      expect(withOversizedMeta.epic_summary?.length).toBeLessThanOrEqual(120);
      expect(Buffer.byteLength(JSON.stringify(withOversizedMeta), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      // 5) MCP claim_task combining worktree + compact: true + include_context: true.
      const repoRoot = await createTempGitRepo("catenext-bench-wt-claim-");
      const wtDir = await mkdtemp(join(tmpdir(), "catenext-bench-wt-checkout-"));
      tempRoots.push(wtDir);
      await rmTemp(wtDir);

      const { stdout: baseBranchRaw } = await exec("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: repoRoot,
      });
      const baseBranch = baseBranchRaw.trim();

      const { service, epicId } = await setupSeededProject(repoRoot);
      const taskRes = await service.callTool("create_tasks", {
        epic_id: epicId,
        tasks: [
          {
            ref: "wt-t1",
            title: "Scoped worktree task",
            prompt_instruction: "Update src/auth.ts in worktree",
            persona: "be",
            scope_files: ["src/auth.ts"],
            verify_command: "pnpm test",
          },
        ],
      });
      const taskId = (taskRes as { created: Array<{ task_id: string }> }).created[0]?.task_id;
      if (!taskId) throw new Error("Expected created task");
      await service.callTool("manage_task", { task_id: taskId, action: "approve_plan" });
      await service.callTool("save_document", {
        slug: "sync-board",
        title: "Sync Board",
        kind: "decision",
        updated_by: "orchestrator",
        content: buildSyncBoardContent([{ taskId, decision: "DECISION-WT-COMPACT" }]),
      });

      const wtBranch = `catenext/${taskId}`;
      await exec("git", ["worktree", "add", "-b", wtBranch, wtDir, baseBranch], { cwd: repoRoot });

      const client = await connectMcp(service, repoRoot, { role: "worker" });
      const sessionId = randomUUID();
      const claimCall = await callMcpTool(client, "claim_task", {
        task_id: taskId,
        agent_alias: "be",
        compact: true,
        include_context: true,
        worktree: {
          branch: wtBranch,
          base_branch: baseBranch,
          worktree_path: wtDir,
          session_id: sessionId,
        },
      });
      const claimed = JSON.parse(claimCall.text) as {
        lease_id: string;
        persona?: { rules: string[] };
        context_pack?: { sync_board_excerpt?: string };
      };
      expect(claimed.lease_id).toBeTruthy();
      expect(claimed.persona?.rules).toEqual([]);
      expect(claimed.context_pack?.sync_board_excerpt).toContain("DECISION-WT-COMPACT");
      expect(Buffer.byteLength(JSON.stringify(claimed.context_pack), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      const wtStatus = await service.callTool("worktree_status", {});
      expect(wtStatus.worktrees.some((w) => w.branch === wtBranch)).toBe(true);
    },
    slow(30_000),
  );

  it(
    "measures token/byte savings on board, brief, context, and claim, plus DONE-epic hiding and archived recall",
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
        const claimed = await service.callTool("claim_task", { task_id: tid });
        await service.callTool("complete_handoff", {
          task_id: tid,
          lease_id: claimed.lease_id,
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
      const depClaim = await service.callTool("claim_task", { task_id: depId, agent_alias: "be" });
      await service.callTool("complete_handoff", {
        task_id: depId,
        lease_id: depClaim.lease_id,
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

      // 4) Claim: compact vs verbose byte/token reduction + compact_handoff vs handoff_summary.
      const workerClient = await connectMcp(service, repoRoot, { role: "worker" });
      const compactClaimCall = await callMcpTool(workerClient, "claim_task", {
        task_id: compactTaskId,
        agent_alias: "be",
        compact: true,
      });
      const compactClaim = JSON.parse(compactClaimCall.text) as {
        lease_id: string;
        persona?: { rules: string[] };
        dependencies: Array<{ compact_handoff?: unknown; handoff_summary?: unknown }>;
      };
      await service.callTool("complete_handoff", {
        task_id: compactTaskId,
        lease_id: compactClaim.lease_id,
        handoff_summary: {
          files_modified: ["src/contract.ts"],
          key_decisions: ["Compact claim verified"],
          notes_for_next_agent: "Done",
          verification_command: "npx vitest run: 4 passed, 0 failed",
          git_branch: "catenext/compact",
          last_commit_hash: "1234abc",
        },
      });
      await service.callTool("manage_task", { action: "approve", task_id: compactTaskId });

      const verboseClaimCall = await callMcpTool(workerClient, "claim_task", {
        task_id: verboseTaskId,
        agent_alias: "be",
        compact: false,
      });
      const verboseClaim = JSON.parse(verboseClaimCall.text) as {
        persona?: { rules: string[] };
        dependencies: Array<{ compact_handoff?: unknown; handoff_summary?: unknown }>;
      };
      expect(compactClaim.persona?.rules).toEqual([]);
      expect(compactClaim.dependencies[0]?.compact_handoff).toBeDefined();
      expect(verboseClaim.persona?.rules.length).toBeGreaterThan(0);
      expect(verboseClaim.dependencies[0]?.handoff_summary).toBeDefined();
      expect(Buffer.byteLength(compactClaimCall.text, "utf8")).toBeLessThan(
        Buffer.byteLength(verboseClaimCall.text, "utf8"),
      );
      expect(estimateTokens(compactClaimCall.text)).toBeLessThan(
        estimateTokens(verboseClaimCall.text),
      );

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
