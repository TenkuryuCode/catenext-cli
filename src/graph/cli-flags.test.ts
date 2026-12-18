import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchShow } from "../cli/handlers/planning-doc-search.js";
import { taskBrief } from "../cli/handlers/planning-task.js";
import {
  graphFilesCommand,
  graphImpactCommand,
  graphMapCommand,
  graphNeighborsCommand,
  graphSearchCommand,
  graphSummaryCommand,
} from "../cli/handlers/project-index.js";
import { registerProjectCommands } from "../commands/project.js";
import { registerTaskCommands } from "../commands/task.js";
import {
  getGraphCounts,
  getGraphIndexFastPathState,
  indexProjectGraph,
} from "../db/graph-index.js";
import { renderArchitectureMarkdown } from "../db/graph-summary.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("index --summary, --impact, and --force flag matrix", () => {
  async function initServiceProject() {
    await mkdir(join(ctx.root, ".catenext"), { recursive: true });
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: ctx.projectId,
      repo_name: "app",
      state_file: "state.sqlite",
    });
    const service = new LocalService(ctx.root, config, "human");
    await service.ensureSeed();
    return { config, service };
  }

  it("produces architecture summary with mermaid/hubs and creates/updates architecture doc", async () => {
    const { service } = await initServiceProject();
    await mkdir(join(ctx.root, "src/core"), { recursive: true });
    await mkdir(join(ctx.root, "src/api"), { recursive: true });
    await writeFile(join(ctx.root, "src/core/db.ts"), "export function queryDb() { return 1; }\n");
    await writeFile(
      join(ctx.root, "src/api/route.ts"),
      `import { queryDb } from "../core/db.js";\nexport function handle() { return queryDb(); }\n`,
    );

    const counts = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(counts).toEqual({ files: 2, symbols: 2, edges: 1 });

    const summary = await service.callTool("graph_summary", {
      depth: 2,
      max_hubs: 5,
      include_mermaid: true,
      include_tests: false,
    });
    expect(summary.indexed).toBe(true);
    expect(summary.mermaid).toContain("flowchart LR");
    expect(summary.groups).toHaveLength(2);

    const markdown = renderArchitectureMarkdown(summary, { depth: 2, includeTests: false });
    expect(markdown).toContain("# Project architecture");
    expect(markdown).toContain("```mermaid");
    expect(markdown).toContain("## Architectural Hubs");

    const v1 = await service.callTool("save_document", {
      slug: "architecture",
      kind: "architecture",
      title: "Project architecture",
      content: markdown,
    });
    expect(v1.created).toBe(true);
    expect(v1.document).toMatchObject({ slug: "architecture", kind: "architecture", version: 1 });

    const fetched = await service.callTool("get_document", { slug: "architecture" });
    expect(fetched.content).toContain("# Project architecture");
    expect(fetched.content).toContain("## Module Dependency Graph");

    const v2 = await service.callTool("save_document", {
      slug: "architecture",
      kind: "architecture",
      title: "Project architecture",
      content: markdown,
      expected_version: fetched.version,
    });
    expect(v2.created).toBe(false);
    expect(v2.document).toMatchObject({ slug: "architecture", kind: "architecture", version: 2 });
  });

  it("filters test files by default and includes them when include_tests is true for impact and summary", async () => {
    const { service } = await initServiceProject();
    await mkdir(join(ctx.root, "src/core"), { recursive: true });
    await mkdir(join(ctx.root, "src/api"), { recursive: true });
    await writeFile(join(ctx.root, "src/core/db.ts"), "export function queryDb() { return 1; }\n");
    await writeFile(
      join(ctx.root, "src/api/route.ts"),
      `import { queryDb } from "../core/db.js";\nexport function handle() { return queryDb(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/api/handler.ts"),
      `import { handle } from "./route.js";\nexport function serve() { return handle(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/core/db.test.ts"),
      `import { queryDb } from "./db.js";\nexport function testDb() { return queryDb(); }\n`,
    );

    const counts = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(counts).toEqual({ files: 4, symbols: 4, edges: 3 });

    const impactDefault = await service.callTool("graph_impact", {
      path: "src/core/db.ts",
      depth: 2,
      limit: 20,
      include_tests: false,
    });
    expect(impactDefault.total_affected).toBe(2);
    expect(impactDefault.impacted.map((h) => h.path)).toEqual([
      "src/api/route.ts",
      "src/api/handler.ts",
    ]);

    const impactWithTests = await service.callTool("graph_impact", {
      path: "src/core/db.ts",
      depth: 2,
      limit: 20,
      include_tests: true,
    });
    expect(impactWithTests).toMatchObject({
      target: "src/core/db.ts",
      indexed: true,
      total_affected: 3,
      truncated: false,
    });
    expect(impactWithTests.impacted.map((h) => h.path)).toEqual([
      "src/api/route.ts",
      "src/core/db.test.ts",
      "src/api/handler.ts",
    ]);

    const summaryWithoutTests = await service.callTool("graph_summary", {
      depth: 2,
      max_hubs: 12,
      include_mermaid: true,
      include_tests: false,
    });
    expect(summaryWithoutTests.totals).toEqual({ files: 3, symbols: 3, edges: 2 });
    expect(summaryWithoutTests.hubs.map((h) => h.path)).not.toContain("src/core/db.test.ts");

    const summaryWithTests = await service.callTool("graph_summary", {
      depth: 2,
      max_hubs: 12,
      include_mermaid: true,
      include_tests: true,
    });
    expect(summaryWithTests.totals).toEqual({ files: 4, symbols: 4, edges: 3 });
    expect(summaryWithTests.hubs.map((h) => h.path)).toContain("src/core/db.test.ts");

    const mdWithTests = renderArchitectureMarkdown(summaryWithTests, {
      depth: 2,
      includeTests: true,
    });
    expect(mdWithTests).toContain("**4** files, **4** symbols, **3** import edges");
    expect(mdWithTests).not.toContain("include_tests=false");
  });

  it("supports fast-path skip for untracked files vs rebuildEdges (--force)", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(join(ctx.root, "src/core.ts"), "export function core() { return 1; }\n");
    await writeFile(
      join(ctx.root, "src/app.ts"),
      `import { core } from "./core.js";\nexport function app() { return core(); }\n`,
    );

    const first = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(first.files).toBe(2);

    // Untracked file added without modifying indexed files: fast-path stays non-stale
    await writeFile(join(ctx.root, "src/extra.ts"), "export const extra = 42;\n");
    const rootDirs = [{ rootId: null, dir: ctx.root }];
    const fastState = getGraphIndexFastPathState(ctx.dbPath, ctx.projectId, rootDirs);
    expect(fastState.indexed_files).toBe(2);
    expect(fastState.stale).toBe(false);
    expect(getGraphCounts(ctx.dbPath, ctx.projectId).files).toBe(2);

    // rebuildEdges (--force) bypasses fast-path and indexes the newly added file
    const forced = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root, {
      rebuildEdges: true,
    });
    expect(forced.files).toBe(3);
  });

  it.each(["paths", "references"] as const)(
    "rebuilds edges with rebuildEdges after only tsconfig %s changes",
    async (configField) => {
      const { service } = await initServiceProject();
      const outsideDir = await mkdtemp(join(tmpdir(), "catenext-tsconfig-outside-"));
      try {
        await mkdir(join(ctx.root, "src"), { recursive: true });
        await writeFile(join(ctx.root, "src/app.ts"), 'import "@dep";\n');
        await writeFile(join(ctx.root, "src/old.ts"), "export const oldValue = 1;\n");
        await writeFile(join(ctx.root, "src/new.ts"), "export const newValue = 2;\n");
        await writeFile(join(outsideDir, "outside.ts"), "export const outside = 3;\n");

        const pathsConfig = (target: string) => ({
          compilerOptions: { paths: { "@dep": [target] } },
        });
        await writeFile(
          join(ctx.root, "tsconfig.old.json"),
          JSON.stringify(pathsConfig("./src/old.ts")),
        );
        await writeFile(
          join(ctx.root, "tsconfig.new.json"),
          JSON.stringify(pathsConfig("./src/new.ts")),
        );
        await writeFile(
          join(outsideDir, "tsconfig.outside.json"),
          JSON.stringify(pathsConfig("./outside.ts")),
        );

        const setConfig = (target: "old" | "new" | "outside") =>
          writeFile(
            join(ctx.root, "tsconfig.json"),
            JSON.stringify(
              configField === "paths"
                ? pathsConfig(
                    target === "outside" ? join(outsideDir, "outside.ts") : `./src/${target}.ts`,
                  )
                : {
                    references: [
                      {
                        path:
                          target === "outside"
                            ? join(outsideDir, "tsconfig.outside.json")
                            : `./tsconfig.${target}.json`,
                      },
                    ],
                  },
            ),
          );

        const readImpact = async (target: "old" | "new") =>
          await service.callTool("graph_impact", {
            path: `src/${target}.ts`,
            depth: 2,
            limit: 20,
            include_tests: false,
          });

        await setConfig("old");
        await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
        expect((await readImpact("old")).impacted.map((h) => h.path)).toEqual(["src/app.ts"]);

        await setConfig("new");
        // Incremental index without rebuildEdges keeps old edges for config-only edits
        await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
        expect((await readImpact("old")).impacted.map((h) => h.path)).toEqual(["src/app.ts"]);

        const forced = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root, {
          rebuildEdges: true,
        });
        expect(forced.edges).toBe(1);
        expect((await readImpact("new")).impacted.map((h) => h.path)).toEqual(["src/app.ts"]);
        expect((await readImpact("old")).impacted).toEqual([]);

        await setConfig("outside");
        const outsideForced = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root, {
          rebuildEdges: true,
        });
        expect(outsideForced.edges).toBe(0);
        expect((await readImpact("new")).impacted).toEqual([]);
      } finally {
        await rmTemp(outsideDir);
      }
    },
  );
});

describe("catenext graph, search --path/--compact, and task brief CLI DX", () => {
  async function initIndexedProject() {
    await mkdir(join(ctx.root, ".catenext"), { recursive: true });
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: ctx.projectId,
      repo_name: "app",
      state_file: "state.sqlite",
    });
    const service = new LocalService(ctx.root, config, "human");
    await service.ensureSeed();

    await mkdir(join(ctx.root, "src/core"), { recursive: true });
    await mkdir(join(ctx.root, "src/api"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/core/db.ts"),
      "export function queryDb() { return 1; }\nexport const DB_VERSION = 2;\n",
    );
    await writeFile(
      join(ctx.root, "src/core/db.test.ts"),
      `import { queryDb } from "./db.js";\nexport function testDb() { return queryDb(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/api/route.ts"),
      `import { queryDb } from "../core/db.js";\nexport function handleRoute() { return queryDb(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/api/server.ts"),
      `import { handleRoute } from "./route.js";\nexport function startServer() { return handleRoute(); }\n`,
    );

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    return { config, service };
  }

  it("registers graph subcommands, search --path/--compact, and task brief options", () => {
    const program = new Command();
    registerProjectCommands(program);
    registerTaskCommands(program);

    const graphCmd = program.commands.find((c) => c.name() === "graph");
    expect(graphCmd).toBeDefined();
    expect(graphCmd?.commands.map((c) => c.name())).toEqual([
      "search",
      "neighbors",
      "impact",
      "summary",
      "map",
      "files",
    ]);

    const optionFlags = (name: string) =>
      graphCmd?.commands.find((c) => c.name() === name)?.options.map((o) => o.long) ?? [];

    expect(optionFlags("search")).toEqual(
      expect.arrayContaining(["--kind", "--path", "--match", "--limit", "--json", "--compact"]),
    );
    expect(optionFlags("neighbors")).toEqual(
      expect.arrayContaining(["--hops", "--direction", "--json", "--compact"]),
    );
    expect(optionFlags("impact")).toEqual(
      expect.arrayContaining(["--hops", "--json", "--compact"]),
    );
    expect(optionFlags("summary")).toEqual(expect.arrayContaining(["--json", "--compact"]));
    expect(optionFlags("map")).toEqual(
      expect.arrayContaining(["--prefix", "--max-bytes", "--json", "--compact"]),
    );
    expect(optionFlags("files")).toEqual(
      expect.arrayContaining(["--glob", "--limit", "--json", "--compact"]),
    );

    const searchCmd = program.commands.find((c) => c.name() === "search");
    expect(searchCmd?.options.map((o) => o.long)).toEqual(
      expect.arrayContaining(["--path", "--compact", "--source", "--limit", "--json"]),
    );

    const taskCmd = program.commands.find((c) => c.name() === "task");
    const briefCmd = taskCmd?.commands.find((c) => c.name() === "brief");
    expect(briefCmd).toBeDefined();
    expect(briefCmd?.options.map((o) => o.long)).toEqual(["--max-bytes", "--delta", "--json"]);
    for (const name of ["start", "record", "block", "reset"]) {
      expect(
        taskCmd?.commands.find((c) => c.name() === name),
        name,
      ).toBeDefined();
    }
    expect(program.commands.find((c) => c.name() === "claim")).toBeUndefined();
  });

  it("executes graph search, neighbors, impact, summary, map, and files in --json and --compact modes", async () => {
    const { service } = await initIndexedProject();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });

    try {
      await graphSearchCommand(service, "queryDb", {
        kind: "function",
        path: "src/core",
        match: "exact",
        limit: 10,
        json: true,
      });
      const searchJson = JSON.parse(logs.at(-1) ?? "{}") as {
        hits: Array<{ name: string; path: string; kind: string }>;
      };
      expect(searchJson.hits).toHaveLength(1);
      expect(searchJson.hits[0]).toMatchObject({
        name: "queryDb",
        path: "src/core/db.ts",
        kind: "function",
      });

      logs.length = 0;
      await graphSearchCommand(service, "queryDb", { compact: true });
      expect(logs).toEqual(["src/core/db.ts:1  function  queryDb"]);

      logs.length = 0;
      await graphNeighborsCommand(service, ["src/api/route.ts"], {
        hops: 2,
        direction: "both",
        json: true,
      });
      const neighborsJson = JSON.parse(logs.at(-1) ?? "{}") as {
        edges: Array<{ from: string; to: string }>;
      };
      expect(neighborsJson.edges.map((e) => `${e.from}->${e.to}`)).toEqual(
        expect.arrayContaining([
          "src/api/route.ts->src/core/db.ts",
          "src/api/server.ts->src/api/route.ts",
        ]),
      );

      logs.length = 0;
      await graphNeighborsCommand(service, ["src/api/route.ts"], {
        hops: 1,
        direction: "out",
        compact: true,
      });
      expect(logs).toEqual(["src/api/route.ts -> src/core/db.ts  [imports]"]);

      logs.length = 0;
      await graphImpactCommand(service, ["src/core/db.ts"], { hops: 2, json: true });
      const impactJson = JSON.parse(logs.at(-1) ?? "{}") as {
        total_affected: number;
        impacted: Array<{ path: string; distance: number }>;
      };
      expect(impactJson.total_affected).toBe(2);

      logs.length = 0;
      await graphImpactCommand(service, ["src/core/db.ts"], { hops: 2, compact: true });
      expect(logs).toEqual([
        "d=1  direct  src/api/route.ts",
        "d=2  transitive  src/api/server.ts  via=src/api/route.ts",
      ]);

      logs.length = 0;
      await graphSummaryCommand(service, { json: true });
      const summaryJson = JSON.parse(logs.at(-1) ?? "{}") as {
        indexed: boolean;
        totals: { files: number; symbols: number; edges: number };
      };
      expect(summaryJson.indexed).toBe(true);
      expect(summaryJson.totals.files).toBe(3);

      logs.length = 0;
      await graphSummaryCommand(service, { compact: true });
      expect(logs[0]).toContain("totals  files=3  symbols=4  edges=2");
      expect(logs.some((line) => line.startsWith("group  "))).toBe(true);
      expect(logs.some((line) => line.startsWith("hub  "))).toBe(true);

      logs.length = 0;
      await graphMapCommand(service, [], {
        prefix: "src/api",
        maxBytes: 2048,
        json: true,
      });
      const mapJson = JSON.parse(logs.at(-1) ?? "{}") as {
        indexed: boolean;
        files: Array<{ path: string }>;
      };
      expect(mapJson.indexed).toBe(true);
      expect(mapJson.files.map((f) => f.path)).toEqual(["src/api/route.ts", "src/api/server.ts"]);

      logs.length = 0;
      await graphMapCommand(service, ["src/core/db.ts"], { compact: true });
      expect(logs[0]).toContain("src/core/db.ts  syms=queryDb,DB_VERSION");
      expect(logs[1]).toBe("tests  src/core/db.test.ts");

      await expect(graphMapCommand(service, [], { prefix: "   " })).rejects.toThrow(
        /--prefix tidak boleh kosong/,
      );

      logs.length = 0;
      await graphFilesCommand(service, "src/core", { glob: "*db*", limit: 10, json: true });
      const filesJson = JSON.parse(logs.at(-1) ?? "{}") as {
        files: Array<{ path: string; is_test: boolean }>;
      };
      expect(filesJson.files.map((f) => f.path)).toEqual(["src/core/db.test.ts", "src/core/db.ts"]);

      logs.length = 0;
      await graphFilesCommand(service, "src/core", { compact: true });
      expect(logs).toEqual(["src/core/db.test.ts  syms=1  [test]", "src/core/db.ts  syms=2"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("supports --path prefix filtering and --compact output on catenext search", async () => {
    const { service } = await initIndexedProject();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });

    try {
      await searchShow("queryDb", { source: ["code"], path: "src/api", json: true }, service);
      const parsed = JSON.parse(logs.at(-1) ?? "{}") as {
        hits: Array<{ source: string; ref: string }>;
      };
      expect(parsed.hits).toHaveLength(1);
      expect(parsed.hits[0]?.ref).toBe("src/api/route.ts");

      logs.length = 0;
      await searchShow("queryDb", { source: ["code"], path: "src/core", compact: true }, service);
      const lines = logs.flatMap((entry) => entry.split("\n"));
      expect(lines.length).toBeGreaterThanOrEqual(1);
      for (const line of lines) {
        expect(line).toContain("[code]");
        expect(line).toContain("src/core/");
      }

      await expect(searchShow("queryDb", { path: "   " }, service)).rejects.toThrow(
        /--path tidak boleh kosong/,
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("emits delegation brief and JSON for catenext task brief", async () => {
    const { config, service } = await initIndexedProject();
    await service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      rules: ["Keep DB queries parameterized"],
    });
    await service.callTool("save_document", {
      slug: "sync-board",
      title: "Sync Board",
      kind: "other",
      expected_version: 1,
      content: "## CONTRACTS\n- be <-> fe: return JSON from handleRoute\n",
    });
    await service.callTool("save_document", {
      slug: "api-spec",
      title: "API Spec",
      kind: "api_contract",
      content: "# Endpoints\nGET /health returns 200.\n",
    });

    const { epic } = await service.callTool("create_epic", { title: "Graph DX" });
    const created = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        {
          ref: "dep",
          title: "Prepare DB helper",
          prompt_instruction: "Add `queryDb` helper",
          persona: "be",
          scope_files: ["src/core/db.ts"],
        },
        {
          ref: "main",
          title: "Wire API route",
          prompt_instruction: "Update `handleRoute` to use `queryDb` cleanly.",
          persona: "be",
          depends_on: ["dep"],
          scope_files: ["src/core/db.ts", "src/api/route.ts"],
          verify_command: "pnpm test",
          doc_refs: ["api-spec#Endpoints"],
        },
      ],
    });
    const depId = created.created[0]?.task_id ?? "";
    const mainId = created.created[1]?.task_id ?? "";
    expect(depId).not.toBe("");
    expect(mainId).not.toBe("");

    const brief = await service.callTool("session_brief", { verbose: true });
    const depCard = brief.pending_approvals.find((a) => a.task_id === depId);
    await service.callTool(
      "manage_task",
      { action: "approve_plan", task_id: depId },
      { approvalSnapshot: depCard?.approval_snapshot },
    );
    await service.callTool("manage_task", { action: "start", task_id: depId, agent_alias: "be" });
    await service.callTool("manage_task", {
      action: "record",
      task_id: depId,
      handoff_summary: {
        files_modified: ["src/core/db.ts"],
        key_decisions: ["Return numeric version from queryDb"],
        notes_for_next_agent: "queryDb is ready in src/core/db.ts",
        verification_command: "pnpm test: 4 passed, 0 failed",
        git_branch: "feat/db-helper",
        last_commit_hash: "a".repeat(40),
      },
    });

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });

    try {
      await taskBrief(ctx.root, config, mainId, { json: false });
      const text = logs.at(-1) ?? "";
      for (const heading of [
        `TASK_ID: ${mainId} (DRAFT, @be)`,
        "GOAL: Wire API route",
        "FILES:",
        "CONTRACTS:",
        "GRAPH_HINTS:",
        "VERIFY: pnpm test",
        "RULES:",
        "DONE WHEN:",
        "  - VERIFY passes",
      ]) {
        expect(text).toContain(heading);
      }
      expect(text).not.toContain("Verifikasi lulus");
      expect(text).not.toContain("CONSTRAINTS:");
      expect(text).toContain("REPORT:");
      expect(text).toContain("ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>");
      expect(text).toContain("Self-contained brief: execute immediately");
      expect(text).toContain("Edit only FILES unless strictly required.");
      expect(text).toContain(
        "If VERIFY fails: fix within FILES (max 2 retries); else stop and reply ASK.",
      );
      expect(text).toContain("src/core/db.ts (impact=2)");
      expect(text).not.toContain("--lease");
      expect(text).toContain("src/core/db.test.ts");
      expect(text).toContain("queryDb is ready in src/core/db.ts");
      expect(text).toContain("Keep DB queries parameterized");
      expect(text).toContain("api-spec#Endpoints");

      logs.length = 0;
      await taskBrief(ctx.root, config, mainId, { json: true });
      const rawJson = logs.at(-1) ?? "";
      expect(rawJson).not.toContain("\n");
      const jsonOut = JSON.parse(rawJson || "{}") as {
        task_id: string;
        files: { scope_files: string[]; test_files: string[] };
        contracts: {
          sync_board_excerpt?: string;
          dependency_handoffs: Array<{ notes: string }>;
        };
        graph_hints: { indexed: boolean; slice: Array<{ path: string }> };
        verify: string;
      };
      expect(jsonOut.task_id).toBe(mainId);
      expect(jsonOut.files.scope_files).toEqual(["src/core/db.ts", "src/api/route.ts"]);
      expect(jsonOut.files.test_files).toContain("src/core/db.test.ts");
      expect(jsonOut.contracts.dependency_handoffs[0]?.notes).toContain(
        "queryDb is ready in src/core/db.ts",
      );
      expect(jsonOut.graph_hints.indexed).toBe(true);
      expect(jsonOut.graph_hints.slice.map((s) => s.path)).toEqual(
        expect.arrayContaining(["src/core/db.ts", "src/api/route.ts"]),
      );
      expect(jsonOut.verify).toBe("pnpm test");

      await expect(
        taskBrief(ctx.root, config, "00000000-0000-4000-8000-000000000000"),
      ).rejects.toThrow(/not found/);
      await expect(taskBrief(ctx.root, config, "not-a-uuid")).rejects.toThrow(/valid UUID/);

      // Isolation config no longer changes the brief: the host owns checkouts.
      const inplaceConfig = CatenextConfigSchema.parse({
        ...config,
        isolation: { mode: "inplace" },
      });
      logs.length = 0;
      await taskBrief(ctx.root, inplaceConfig, mainId, { json: false });
      expect(logs.at(-1)).toBe(text);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
