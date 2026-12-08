import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { estimateTokens } from "@catenext/shared";
import { ConfigError, findProjectRoot, readConfig } from "../core/config.js";
import { createToolInvoker } from "../mcp/handlers/tools.js";
import type { CallToolResult, McpToolMetric } from "../mcp/server.js";
import { LocalService } from "../service/index.js";
import { collectRootTargets, type RegisteredRoot, resolveIndexedPath } from "../workspace/roots.js";
import {
  BENCHMARK_TOOLS,
  type BenchmarkOptions,
  type BenchmarkReport,
  type BenchmarkToolReport,
} from "./types.js";

const SOURCE_EXT_RE = /\.(ts|tsx|js|jsx|py|go|rs)$/i;
const SKIP_DIR_RE = /^(node_modules|\.git|dist|\.catenext|coverage)$/;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r1 = (v: number) => Math.round(v * 10) / 10;

function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return r2(sorted[idx] ?? 0);
}

async function readTokensIfExists(absPath: string): Promise<number> {
  try {
    return estimateTokens(await readFile(absPath, "utf8"));
  } catch {
    return 0;
  }
}

async function findFallbackSourceFile(root: string, depth = 0): Promise<string | undefined> {
  if (depth > 3) return undefined;
  const entries: Dirent[] = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const e of entries) if (e.isFile() && SOURCE_EXT_RE.test(e.name)) return e.name;
  for (const e of entries) {
    if (e.isDirectory() && !SKIP_DIR_RE.test(e.name)) {
      const n = await findFallbackSourceFile(path.join(root, e.name), depth + 1);
      if (n) return `${e.name}/${n}`;
    }
  }
  return undefined;
}

/** Server emits compact JSON text alongside structuredContent (since 0.21.1); no "ok" placeholder. */
function extractResultText(r: CallToolResult): string {
  return r.content.flatMap((i) => (i.type === "text" ? [i.text] : [])).join("\n");
}

export function extractPaths(raw: unknown, excludePath?: string): string[] {
  if (!raw || typeof raw !== "object") return [];
  const o = raw as Record<string, unknown>;
  const out = new Set<string>();
  for (const k of ["neighbors", "nodes", "dependents", "impacted", "hits"]) {
    const list = o[k];
    if (!Array.isArray(list)) continue;
    for (const x of list) {
      const p =
        typeof x === "string"
          ? x
          : ((x as Record<string, unknown>)?.path ?? (x as Record<string, unknown>)?.file);
      if (typeof p === "string" && p) out.add(p);
    }
  }
  if (Array.isArray(o.edges)) {
    for (const edge of o.edges) {
      if (!edge || typeof edge !== "object") continue;
      const e = edge as Record<string, unknown>;
      if (typeof e.from === "string" && e.from) out.add(e.from);
      if (typeof e.to === "string" && e.to) out.add(e.to);
    }
  }
  if (excludePath) out.delete(excludePath);
  return [...out];
}

async function loadRegisteredRoots(service: LocalService): Promise<RegisteredRoot[]> {
  const res = (await service.callTool("manage_roots", { action: "list" }).catch(() => null)) as {
    roots?: Array<{ id: string; path: string; label?: string }>;
  } | null;
  return (res?.roots ?? []).map((r) => ({ id: r.id, path: r.path, label: r.label ?? null }));
}

/**
 * Benchmarks an active Catenext project root across the 5 core MCP tools.
 */
export async function runBenchmark(opts: BenchmarkOptions = {}): Promise<BenchmarkReport> {
  const startDir = opts.root ? path.resolve(opts.root) : process.cwd();
  const root = await findProjectRoot(startDir);
  if (!root) {
    throw new ConfigError(`No .catenext/config.yaml at ${startDir}. Run \`catenext init\`.`);
  }

  const iterations = Math.max(1, Math.floor(opts.iterations ?? 3));
  const config = await readConfig(root);
  const service = new LocalService(root, config, "agent", { allowCrud: false });

  const summary = (await service.callTool("graph_summary", {}).catch(() => null)) as {
    hubs?: Array<{ path?: string }>;
  } | null;
  const targetPath =
    opts.targetPath ??
    summary?.hubs?.[0]?.path ??
    (await findFallbackSourceFile(root)) ??
    ".catenext/config.yaml";
  const query = opts.query?.trim() || config.repo_name || "catenext";

  const registeredRoots = await loadRegisteredRoots(service);
  const rootTargets = await collectRootTargets(root, registeredRoots);
  /** Reads an indexed path (`@prefix/rel` or primary-root `rel`); unresolvable paths count 0. */
  const readIndexed = (indexedPath: string): Promise<number> => {
    const abs = resolveIndexedPath(indexedPath, rootTargets);
    return abs ? readTokensIfExists(abs) : Promise.resolve(0);
  };

  const r = (f: string) => readTokensIfExists(path.join(root, f));
  const [verboseBoard, verboseContext, configTokens, a1, a2, a3, targetFileTokens] =
    await Promise.all([
      service.callTool("get_project_board", { verbose: true, limit: 200 }),
      service.callTool("get_project_context", { verbose: true }),
      r(".catenext/config.yaml"),
      r("AGENTS.md"),
      r("CATENEXT.md"),
      r("README.md"),
      readIndexed(targetPath),
    ]);
  const verboseBoardTokens = estimateTokens(JSON.stringify(verboseBoard));
  const verboseContextTokens = estimateTokens(JSON.stringify(verboseContext));
  const agentsTokens = a1 || a2 || a3;

  let curMetrics: McpToolMetric[] = [];
  const invoke = createToolInvoker({
    context: async () => ({ ok: true, service, root }),
    log: () => {},
    supportsResourceLinks: () => false,
    supportsStructuredContent: () => true,
    onToolMetric: (m) => curMetrics.push(m),
  });

  const tools: BenchmarkToolReport[] = [];
  let totalMcpTokens = 0;
  let totalBaselineTokens = 0;
  for (const tool of BENCHMARK_TOOLS) {
    curMetrics = [];
    const args: Record<string, unknown> =
      tool === "search_context"
        ? { query }
        : tool === "graph_neighbors" || tool === "graph_impact"
          ? { path: targetPath }
          : {};
    let tokenSum = 0;
    let last: unknown = null;
    for (let i = 0; i < iterations; i++) {
      const result = await invoke(tool, args);
      const text = extractResultText(result);
      tokenSum += estimateTokens(text);
      if (i === iterations - 1) {
        try {
          last = result.structuredContent ?? JSON.parse(text);
        } catch {
          last = null;
        }
      }
    }

    let extraTokens = 0;
    if (tool === "search_context" || tool === "graph_neighbors" || tool === "graph_impact") {
      const excludePath =
        tool === "graph_neighbors" || tool === "graph_impact" ? targetPath : undefined;
      for (const rel of extractPaths(last, excludePath).slice(0, 10)) {
        extraTokens += await readIndexed(rel);
      }
    }

    const baseRaw =
      tool === "session_brief"
        ? configTokens + agentsTokens + verboseBoardTokens
        : tool === "get_project_board"
          ? verboseBoardTokens
          : tool === "search_context"
            ? verboseContextTokens + extraTokens
            : targetFileTokens + extraTokens;
    const baselineTokens = Math.max(1, baseRaw);
    const avgTokens = Math.round(tokenSum / iterations);
    const durations = curMetrics.map((m) => m.durationMs).sort((a, b) => a - b);
    const n = curMetrics.length;
    totalMcpTokens += avgTokens;
    totalBaselineTokens += baselineTokens;
    tools.push({
      tool,
      calls: n,
      okCalls: curMetrics.filter((m) => m.ok).length,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      avgBytes: n ? Math.round(curMetrics.reduce((s, m) => s + m.responseBytes, 0) / n) : 0,
      avgTokens,
      baselineTokens,
      savedPct: r1(((baselineTokens - avgTokens) / baselineTokens) * 100),
    });
  }

  const totalSavedPct =
    totalBaselineTokens > 0
      ? r1(((totalBaselineTokens - totalMcpTokens) / totalBaselineTokens) * 100)
      : 0;

  return {
    root,
    repoName: config.repo_name,
    iterations,
    tools,
    totalMcpTokens,
    totalBaselineTokens,
    totalSavedPct,
    verdict: totalSavedPct >= 50 ? "strong" : totalSavedPct >= 20 ? "moderate" : "low",
  };
}
