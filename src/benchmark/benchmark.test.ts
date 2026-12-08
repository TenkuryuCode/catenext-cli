import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CatenextConfigSchema, estimateTokens } from "@catenext/shared";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { readConfig } from "../core/config.js";
import { indexProjectGraph } from "../db/graph-index.js";
import { createToolInvoker } from "../mcp/handlers/tools.js";
import type { McpToolMetric } from "../mcp/server.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { collectRootTargets, resolveIndexedPath } from "../workspace/roots.js";
import { BENCHMARK_TOOLS, runBenchmark } from "./index.js";
import { extractPaths } from "./runner.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rmTemp(dir);
  }
});

async function createTempRepo(): Promise<string> {
  const root = await mkdtemp(joinPath(tmpdir(), "catenext-bench-"));
  tempDirs.push(root);

  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "BenchRepo",
    repo_name: "bench-app",
  });

  await mkdir(joinPath(root, ".catenext"), { recursive: true });
  await writeFile(joinPath(root, ".catenext", "config.yaml"), yamlStringify(config), "utf8");
  await writeFile(
    joinPath(root, "AGENTS.md"),
    `# Agents\n${"Project guidelines and architecture notes.\n".repeat(12)}`,
    "utf8",
  );

  await mkdir(joinPath(root, "src"), { recursive: true });
  await writeFile(
    joinPath(root, "src", "core.ts"),
    `export function coreHelper(x: number): number {\n  return x + 1;\n}\n`,
    "utf8",
  );
  await writeFile(
    joinPath(root, "src", "feature.ts"),
    `import { coreHelper } from "./core.js";\nexport function runFeature(): number {\n  return coreHelper(41);\n}\n`,
    "utf8",
  );

  const human = new LocalService(root, config, "human");
  await human.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["bench-app"] });
  await human.callTool("save_document", {
    slug: "architecture",
    title: "Architecture",
    kind: "architecture",
    content: "## Overview\nModular backend service with compact MCP responses.\n",
  });
  const { epic } = await human.callTool("create_epic", {
    title: "Benchmark Epic",
    description: "Verify MCP token and latency savings",
  });
  await human.callTool("create_tasks", {
    epic_id: epic.id,
    tasks: [
      {
        ref: "t1",
        title: "Implement bench-app core",
        prompt_instruction: "Implement coreHelper and runFeature in src/",
        role: "backend",
        persona: "be",
        target_repo: "bench-app",
        status: "TODO",
      },
    ],
  });

  await indexProjectGraph(human.stateFile, config.project_id, root);
  return root;
}

async function addNestedWebRoot(root: string): Promise<{ apiTokens: number }> {
  const webDir = joinPath(root, "web");
  await mkdir(joinPath(webDir, "lib"), { recursive: true });
  await mkdir(joinPath(webDir, ".git"), { recursive: true });
  const apiSource = `export function fetchUser(id: string): Promise<Response> {\n${"  // api client body padding for token estimation\n".repeat(20)}  return fetch(\`/api/users/\${id}\`);\n}\n`;
  await writeFile(joinPath(webDir, "lib", "api.ts"), apiSource, "utf8");
  await writeFile(
    joinPath(webDir, "lib", "client.ts"),
    `import { fetchUser } from "./api.js";\n${"// client padding line for token estimation\n".repeat(20)}export function loadUser(): Promise<Response> {\n  return fetchUser("1");\n}\n`,
    "utf8",
  );
  const config = await readConfig(root);
  const human = new LocalService(root, config, "human");
  await human.callTool("manage_roots", { action: "add", path: webDir, label: "web" });
  await indexProjectGraph(human.stateFile, config.project_id, root);
  return { apiTokens: estimateTokens(apiSource) };
}

function joinPath(...parts: string[]): string {
  return path.join(...parts);
}

describe("MCP opt-in telemetry hook", () => {
  it("emits { tool, durationMs, responseBytes, ok } without modifying CallToolResult or logging args", async () => {
    const root = await createTempRepo();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: randomUUID(),
      project_name: "BenchRepo",
      repo_name: "bench-app",
    });
    const service = new LocalService(root, config, "agent");

    const baseInvoke = createToolInvoker({
      context: async () => ({ ok: true, service, root }),
      log: () => {},
      supportsResourceLinks: () => false,
      supportsStructuredContent: () => true,
    });

    const metrics: McpToolMetric[] = [];
    const meteredInvoke = createToolInvoker({
      context: async () => ({ ok: true, service, root }),
      log: () => {},
      supportsResourceLinks: () => false,
      supportsStructuredContent: () => true,
      onToolMetric: (m) => metrics.push(m),
    });

    const secretArg = "sk-test-secret-do-not-log";
    const plainRes = await baseInvoke("search_context", { query: secretArg });
    const meteredRes = await meteredInvoke("search_context", { query: secretArg });

    expect(meteredRes).toEqual(plainRes);
    expect(metrics).toHaveLength(1);
    const [metric] = metrics;
    if (!metric) throw new Error("Expected a metric");
    expect(Object.keys(metric).sort()).toEqual(["durationMs", "ok", "responseBytes", "tool"]);
    expect(metric.tool).toBe("search_context");
    expect(metric.ok).toBe(true);
    expect(metric.durationMs).toBeGreaterThanOrEqual(0);
    expect(metric.responseBytes).toBe(Buffer.byteLength(JSON.stringify(meteredRes), "utf8"));
    expect(JSON.stringify(metric)).not.toContain(secretArg);

    const errRes = await meteredInvoke("search_context", { query: "" });
    expect(errRes.isError).toBe(true);
    expect(metrics).toHaveLength(2);
    expect(metrics[1]?.ok).toBe(false);
  });

  it("ignores errors thrown by onToolMetric callback", async () => {
    const invoke = createToolInvoker({
      context: async () => ({ ok: false, error: "not initialized" }),
      log: () => {},
      supportsResourceLinks: () => false,
      supportsStructuredContent: () => false,
      onToolMetric: () => {
        throw new Error("metric sink failed");
      },
    });

    const res = await invoke("session_brief", {});
    expect(res.isError).toBe(true);
  });
});

describe("runBenchmark", () => {
  it("benchmarks the 5 core MCP tools on a temp Catenext repo", async () => {
    const root = await createTempRepo();
    const report = await runBenchmark({ root, iterations: 2 });

    expect(report.root).toBe(root);
    expect(report.repoName).toBe("bench-app");
    expect(report.iterations).toBe(2);
    expect(report.tools.map((t) => t.tool)).toEqual([...BENCHMARK_TOOLS]);

    for (const toolReport of report.tools) {
      expect(toolReport.calls).toBe(2);
      expect(toolReport.okCalls).toBe(2);
      expect(toolReport.p50Ms).toBeGreaterThanOrEqual(0);
      expect(toolReport.p95Ms).toBeGreaterThanOrEqual(toolReport.p50Ms);
      expect(toolReport.avgBytes).toBeGreaterThan(0);
      expect(toolReport.avgTokens).toBeGreaterThan(0);
      expect(toolReport.baselineTokens).toBeGreaterThan(0);
    }

    expect(report.totalMcpTokens).toBeGreaterThan(0);
    expect(report.totalBaselineTokens).toBeGreaterThan(0);
    expect(["strong", "moderate", "low"]).toContain(report.verdict);
  });

  it("throws a clear error when run outside a Catenext project", async () => {
    const emptyDir = await mkdtemp(joinPath(tmpdir(), "catenext-no-init-"));
    tempDirs.push(emptyDir);
    await expect(runBenchmark({ root: emptyDir })).rejects.toThrow(/catenext init/i);
  });

  it("includes neighbor file tokens in graph_neighbors baselineTokens", async () => {
    const root = await createTempRepo();
    const report = await runBenchmark({ root, iterations: 1, targetPath: "src/core.ts" });
    const gn = report.tools.find((t) => t.tool === "graph_neighbors");
    expect(gn).toBeDefined();
    // src/core.ts alone is ~16 tokens; with neighbor src/feature.ts it must be larger.
    expect(gn?.baselineTokens).toBeGreaterThan(20);
  });
  it("resolves @prefix paths of nested workspace_roots to physical files for baselineTokens", async () => {
    const root = await createTempRepo();
    const { apiTokens } = await addNestedWebRoot(root);
    const report = await runBenchmark({ root, iterations: 1, targetPath: "@web/lib/api.ts" });

    for (const tool of ["graph_neighbors", "graph_impact"] as const) {
      const t = report.tools.find((x) => x.tool === tool);
      expect(t, tool).toBeDefined();
      if (!t) continue;
      // Target file alone is read from web/lib/api.ts; dependent web/lib/client.ts adds more.
      expect(t.baselineTokens, tool).toBeGreaterThan(apiTokens);
      expect(t.savedPct, tool).toBeCloseTo(
        Math.round(((t.baselineTokens - t.avgTokens) / t.baselineTokens) * 1000) / 10,
        5,
      );
    }
  });

  it("emits telemetry for Fase 1 code_map and find_files tools without leaking args", async () => {
    const root = await createTempRepo();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: randomUUID(),
      project_name: "BenchRepo",
      repo_name: "bench-app",
    });
    const service = new LocalService(root, config, "agent");
    const metrics: McpToolMetric[] = [];
    const invoke = createToolInvoker({
      context: async () => ({ ok: true, service, root }),
      log: () => {},
      supportsResourceLinks: () => false,
      supportsStructuredContent: () => true,
      onToolMetric: (m) => metrics.push(m),
    });

    const findRes = await invoke("find_files", { prefix: "src", ext: "ts" });
    const mapRes = await invoke("code_map", { query: "coreHelper", max_bytes: 2048 });
    expect(findRes.isError).not.toBe(true);
    expect(mapRes.isError).not.toBe(true);
    expect(metrics.map((m) => [m.tool, m.ok])).toEqual([
      ["find_files", true],
      ["code_map", true],
    ]);
    for (const metric of metrics) {
      expect(metric.responseBytes).toBeGreaterThan(0);
      expect(JSON.stringify(metric)).not.toContain("coreHelper");
    }
  });
});

describe("extractPaths", () => {
  it("extracts paths from legacy array keys and edges without duplicates", () => {
    expect(
      extractPaths({
        neighbors: ["a.ts", { path: "b.ts" }],
        nodes: [{ file: "c.ts" }],
        dependents: ["d.ts"],
        impacted: [{ path: "e.ts" }],
        hits: [{ file: "f.ts" }, "a.ts"],
      }),
    ).toEqual(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]);
  });

  it("extracts from/to paths from graph_neighbors edges and excludes targetPath when given", () => {
    const payload = {
      path: "src/core.ts",
      edges: [
        { kind: "imports", from: "src/feature.ts", to: "src/core.ts", label: "coreHelper" },
        { kind: "imports", from: "src/other.ts", to: "src/core.ts", label: "coreHelper" },
        null,
        { kind: "imports", from: 123, to: "" },
      ],
      files: [],
    };

    expect(extractPaths(payload)).toEqual(["src/feature.ts", "src/core.ts", "src/other.ts"]);
    expect(extractPaths(payload, "src/core.ts")).toEqual(["src/feature.ts", "src/other.ts"]);
  });
});

describe("resolveIndexedPath", () => {
  async function targetsFor(): Promise<{
    root: string;
    targets: Awaited<ReturnType<typeof collectRootTargets>>;
  }> {
    const root = await mkdtemp(joinPath(tmpdir(), "catenext-resolve-"));
    tempDirs.push(root);
    await mkdir(joinPath(root, "web"), { recursive: true });
    const targets = await collectRootTargets(root, [
      { id: "11111111-aaaa", path: joinPath(root, "web"), label: "web" },
    ]);
    return { root, targets };
  }

  it("maps @prefix paths to the registered root", async () => {
    const { root, targets } = await targetsFor();
    expect(resolveIndexedPath("@web/lib/api.ts", targets)).toBe(
      path.resolve(root, "web", "lib", "api.ts"),
    );
  });

  it("maps unprefixed paths to the primary root", async () => {
    const { root, targets } = await targetsFor();
    expect(resolveIndexedPath("src/core.ts", targets)).toBe(path.resolve(root, "src", "core.ts"));
  });

  it("returns null for unknown prefixes and lookalike prefixes", async () => {
    const { targets } = await targetsFor();
    expect(resolveIndexedPath("@api/lib/x.ts", targets)).toBeNull();
    expect(resolveIndexedPath("@webx/lib/x.ts", targets)).toBeNull();
  });

  it("rejects traversal and absolute paths", async () => {
    const { targets } = await targetsFor();
    expect(resolveIndexedPath("@web/../secret.txt", targets)).toBeNull();
    expect(resolveIndexedPath("../outside.txt", targets)).toBeNull();
    expect(resolveIndexedPath("src/../../outside.txt", targets)).toBeNull();
    expect(resolveIndexedPath("/etc/passwd", targets)).toBeNull();
    expect(resolveIndexedPath("", targets)).toBeNull();
  });
});
