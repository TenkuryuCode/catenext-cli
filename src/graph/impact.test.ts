import { randomUUID } from "node:crypto";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLAIM_CONTEXT_PACK_MAX_BYTES, GraphImpactOutput } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalProject, LocalTask } from "../core/state.js";
import { indexProjectGraph } from "../db/graph-index.js";
import {
  analyzeGraphImpact,
  mapScopeFilesToTests,
  renderImpactMarkdown,
} from "../db/graph-summary.js";
import { openDatabaseAt } from "../db/open.js";
import { boundClaimContextPack, snapshotClaimContext } from "../service/claim-context.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-summary-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("analyzeGraphImpact", () => {
  it("returns indexed: false when DB is empty and sets stale when code files exist", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(join(ctx.root, "src/a.ts"), "export const a = 1;\n");

    const unindexed = analyzeGraphImpact(ctx.dbPath, ctx.projectId, { path: "src/a.ts" }, [
      { rootId: null, dir: ctx.root },
    ]);
    expect(GraphImpactOutput.parse(unindexed)).toEqual(unindexed);
    expect(unindexed).toEqual({
      target: "src/a.ts",
      indexed: false,
      stale: true,
      stale_reason: "not_indexed",
      total_affected: 0,
      truncated: false,
      impacted: [],
    });
  });

  it("traces direct and transitive reverse dependents, handles cycles, enforces limit/truncated, and filters tests", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/core.ts"),
      "export function coreA() {}\nexport function coreB() {}\n",
    );
    await writeFile(
      join(ctx.root, "src/service.ts"),
      `import { coreA } from "./core.js";\nexport function runService() { return coreA(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/handler.ts"),
      `import { runService } from "./service.js";\nexport function handle() { return runService(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/router.ts"),
      `import { handle } from "./handler.js";\nexport function route() { return handle(); }\n`,
    );
    // Cycle: cycleA <-> cycleB, and leaf -> cycleB
    await writeFile(
      join(ctx.root, "src/cycle-a.ts"),
      `import { cycleB } from "./cycle-b.js";\nexport function cycleA() { return cycleB(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/cycle-b.ts"),
      `import { cycleA } from "./cycle-a.js";\nexport function cycleB() { return cycleA(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/cycle-leaf.ts"),
      `import { cycleB } from "./cycle-b.js";\nexport function useCycle() { return cycleB(); }\n`,
    );
    // Test file depending on core.ts and intermediate test helper
    await writeFile(
      join(ctx.root, "src/core.test.ts"),
      `import { coreA } from "./core.js";\nexport function testCore() { return coreA(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/core-spec-consumer.ts"),
      `import { testCore } from "./core.test.js";\nexport function useTest() { return testCore(); }\n`,
    );

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    // depth=2: direct + 1-hop transitive, test files excluded
    const depth2 = analyzeGraphImpact(ctx.dbPath, ctx.projectId, {
      path: "./src/core.ts",
      depth: 2,
      include_tests: false,
    });
    expect(GraphImpactOutput.parse(depth2)).toEqual(depth2);
    expect(depth2).toEqual({
      target: "src/core.ts",
      indexed: true,
      total_affected: 2,
      truncated: false,
      impacted: [
        { path: "src/service.ts", distance: 1, kind: "direct", symbols_count: 1 },
        {
          path: "src/handler.ts",
          distance: 2,
          kind: "transitive",
          via: "src/service.ts",
          symbols_count: 1,
        },
      ],
    });

    // depth=3 reaches router.ts; include_tests=true includes core.test.ts and its dependent
    const depth3WithTests = analyzeGraphImpact(ctx.dbPath, ctx.projectId, {
      path: "src/core.ts",
      depth: 3,
      include_tests: true,
    });
    expect(depth3WithTests.total_affected).toBe(5);
    expect(depth3WithTests.truncated).toBe(false);
    expect(depth3WithTests.impacted.map((h) => [h.path, h.distance, h.kind])).toEqual([
      ["src/core.test.ts", 1, "direct"],
      ["src/service.ts", 1, "direct"],
      ["src/handler.ts", 2, "transitive"],
      ["src/core-spec-consumer.ts", 2, "transitive"],
      ["src/router.ts", 3, "transitive"],
    ]);

    // limit & truncated
    const limited = analyzeGraphImpact(ctx.dbPath, ctx.projectId, {
      path: "src/core.ts",
      depth: 3,
      limit: 2,
      include_tests: true,
    });
    expect(limited.total_affected).toBe(5);
    expect(limited.truncated).toBe(true);
    expect(limited.impacted).toHaveLength(2);

    // Cycle handling: terminates cleanly, does not revisit target
    const cycleImpact = analyzeGraphImpact(ctx.dbPath, ctx.projectId, {
      path: "src/cycle-a.ts",
      depth: 3,
    });
    expect(cycleImpact.total_affected).toBe(2);
    expect(cycleImpact.impacted).toEqual([
      { path: "src/cycle-b.ts", distance: 1, kind: "direct", symbols_count: 1 },
      {
        path: "src/cycle-leaf.ts",
        distance: 2,
        kind: "transitive",
        via: "src/cycle-b.ts",
        symbols_count: 1,
      },
    ]);

    // Stale detection on analyzeGraphImpact
    const rootDirs = [{ rootId: null, dir: ctx.root }];
    await writeFile(join(ctx.root, "src/core.ts"), "export function coreA() { return 1; }\n");
    const shifted = new Date(Date.now() + 5_000);
    await utimes(join(ctx.root, "src/core.ts"), shifted, shifted);
    const staleImpact = analyzeGraphImpact(
      ctx.dbPath,
      ctx.projectId,
      { path: "src/core.ts" },
      rootDirs,
    );
    expect(staleImpact.stale).toBe(true);
    expect(staleImpact.stale_reason).toBe("modified_files");

    const md = renderImpactMarkdown(staleImpact);
    expect(md).toContain("# Impact analysis: `src/core.ts`");
    expect(md).toContain("stale (modified_files)");
    expect(md).toContain("| `src/service.ts` | 1 | direct | - | 1 |");
  });

  it("supports batched paths[] in SQL WITH RECURSIVE impact analysis with shortest-distance dedup", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(join(ctx.root, "src/a.ts"), "export function fnA() {}\n");
    await writeFile(
      join(ctx.root, "src/b.ts"),
      `import { fnA } from "./a.js";\nexport function fnB() { return fnA(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/shared.ts"),
      `import { fnA } from "./a.js";\nimport { fnB } from "./b.js";\nexport function useBoth() { fnA(); fnB(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/leaf.ts"),
      `import { useBoth } from "./shared.js";\nexport function leaf() { return useBoth(); }\n`,
    );
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const batched = analyzeGraphImpact(ctx.dbPath, ctx.projectId, {
      paths: ["src/a.ts", "src/b.ts"],
      depth: 2,
      include_tests: false,
    });
    expect(GraphImpactOutput.parse(batched)).toEqual(batched);
    expect(batched.target).toBe("src/a.ts, src/b.ts");
    expect(batched.total_affected).toBe(2);
    expect(batched.impacted).toEqual([
      { path: "src/shared.ts", distance: 1, kind: "direct", symbols_count: 1 },
      {
        path: "src/leaf.ts",
        distance: 2,
        kind: "transitive",
        via: "src/shared.ts",
        symbols_count: 1,
      },
    ]);
  });
});

describe("mapScopeFilesToTests & ClaimContextPack", () => {
  it("maps scope_files to related tests via reverse edges and naming conventions", async () => {
    await mkdir(join(ctx.root, "src/auth"), { recursive: true });
    await mkdir(join(ctx.root, "src/billing/__tests__"), { recursive: true });
    await mkdir(join(ctx.root, "tests/auth"), { recursive: true });
    await mkdir(join(ctx.root, "pkg"), { recursive: true });
    await mkdir(join(ctx.root, "py"), { recursive: true });

    await writeFile(
      join(ctx.root, "src/auth/login.ts"),
      "export function login() { return true; }\n",
    );
    await writeFile(
      join(ctx.root, "src/auth/service.ts"),
      `import { login } from "./login.js";\nexport function runAuth() { return login(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/auth/login.spec.ts"),
      `import { login } from "./login.js";\nexport const t1 = login();\n`,
    );
    await writeFile(
      join(ctx.root, "tests/auth/service.test.ts"),
      `import { runAuth } from "../../src/auth/service.js";\nexport const t2 = runAuth();\n`,
    );
    await writeFile(
      join(ctx.root, "src/billing/index.ts"),
      "export function charge() { return 1; }\n",
    );
    await writeFile(
      join(ctx.root, "src/billing/__tests__/billing.test.ts"),
      "export const bTest = 1;\n",
    );
    await writeFile(join(ctx.root, "pkg/store.go"), "package pkg\nfunc Store() {}\n");
    await writeFile(join(ctx.root, "pkg/store_test.go"), "package pkg\nfunc TestStore() {}\n");
    await writeFile(join(ctx.root, "py/worker.py"), "def work():\n    return 1\n");
    await writeFile(join(ctx.root, "py/test_worker.py"), "def test_work():\n    assert True\n");

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    // Direct + transitive reverse edges + naming match
    expect(mapScopeFilesToTests(ctx.dbPath, ctx.projectId, ["src/auth/login.ts"])).toEqual([
      "src/auth/login.spec.ts",
      "tests/auth/service.test.ts",
    ]);

    // Depth=1 excludes transitive 2-hop test
    expect(
      mapScopeFilesToTests(ctx.dbPath, ctx.projectId, ["src/auth/login.ts"], { depth: 1 }),
    ).toEqual(["src/auth/login.spec.ts"]);

    // Entry-file naming match (index.ts -> __tests__/billing.test.ts), Go & Python naming
    expect(mapScopeFilesToTests(ctx.dbPath, ctx.projectId, ["src/billing/index.ts"])).toEqual([
      "src/billing/__tests__/billing.test.ts",
    ]);
    expect(mapScopeFilesToTests(ctx.dbPath, ctx.projectId, ["pkg/store.go"])).toEqual([
      "pkg/store_test.go",
    ]);
    expect(mapScopeFilesToTests(ctx.dbPath, ctx.projectId, ["py/worker.py"])).toEqual([
      "py/test_worker.py",
    ]);
  });

  it("populates pack.test_files in snapshotClaimContext and stays within byte cap", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/engine.ts"),
      `export function runEngine() { return 42; }\n`,
    );
    await writeFile(
      join(ctx.root, "src/engine.test.ts"),
      `import { runEngine } from "./engine.js";\nexport const ok = runEngine();\n`,
    );
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const project: LocalProject = {
      repos: ["default"],
      epics: [],
      personas: [],
      tasks: [],
      documents: [],
      permissions: [],
      workspace_roots: [],
      session_prefs: {},
      platform_setup: [],
    };
    const task = {
      id: randomUUID(),
      epicId: null,
      title: "Engine task",
      description: "",
      status: "IN_PROGRESS",
      role: "backend",
      persona: "be",
      priority: 1,
      depends_on: [],
      blocks: [],
      scope_files: ["src/engine.ts"],
      doc_refs: [],
      verify_command: null,
      prompt_instruction: null,
      acceptance_criteria: [],
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    } as unknown as LocalTask;

    const db = openDatabaseAt(ctx.dbPath);
    try {
      const snap = snapshotClaimContext({
        project,
        task,
        db,
        projectId: ctx.projectId,
        graphRootDirs: () => [{ rootId: null, dir: ctx.root }],
      });
      expect(snap.pack.test_files).toEqual(["src/engine.test.ts"]);
      const fitted = boundClaimContextPack(snap.pack);
      expect(fitted.test_files).toEqual(["src/engine.test.ts"]);
      expect(Buffer.byteLength(JSON.stringify(fitted), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      // When sync_board_excerpt alone exceeds CLAIM_CONTEXT_PACK_MAX_BYTES, priority truncation shrinks excerpt first and keeps test_files.
      const oversizedExcerptPack = {
        ...snap.pack,
        sync_board_excerpt: "x".repeat(CLAIM_CONTEXT_PACK_MAX_BYTES + 100),
      };
      const boundedExcerpt = boundClaimContextPack(oversizedExcerptPack);
      expect(boundedExcerpt.truncated).toBe(true);
      expect(boundedExcerpt.test_files).toEqual(["src/engine.test.ts"]);
      expect(boundedExcerpt.sync_board_excerpt?.length ?? 0).toBeLessThanOrEqual(400);
      expect(Buffer.byteLength(JSON.stringify(boundedExcerpt), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );

      // When non-excerpt fields also fill the cap, boundClaimContextPack drops test_files to stay within cap.
      const oversizedPack = {
        ...snap.pack,
        graph_slice: Array.from({ length: 80 }, (_, i) => ({
          path: `src/mod-${i}/index.ts`,
          symbols: [`fn_${i}`, `helper_${i}`],
          edges: [{ kind: "imports", from: `src/mod-${i}/index.ts`, to: `src/mod-${i}/dep.ts` }],
        })),
        sync_board_excerpt: "x".repeat(CLAIM_CONTEXT_PACK_MAX_BYTES + 100),
      };
      const bounded = boundClaimContextPack(oversizedPack);
      expect(bounded.truncated).toBe(true);
      expect(bounded.test_files).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );
    } finally {
      db.close();
    }
  });
});
