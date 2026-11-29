import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GraphSummaryOutput } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexProjectGraph } from "../db/graph-index.js";
import { renderArchitectureMarkdown, summarizeProjectGraph } from "../db/graph-summary.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-summary-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("summarizeProjectGraph depth 4/5, include_tests, and stale flag", () => {
  it("supports depth 4 and 5 and filters test files from hubs, groups, and mermaid when include_tests is false", async () => {
    await mkdir(join(ctx.root, "apps/api/src/v1/users"), { recursive: true });
    await mkdir(join(ctx.root, "apps/api/src/v1/orders"), { recursive: true });
    await mkdir(join(ctx.root, "apps/api/src/__tests__"), { recursive: true });
    await mkdir(join(ctx.root, "tests/e2e"), { recursive: true });

    await writeFile(
      join(ctx.root, "apps/api/src/v1/users/repo.ts"),
      "export function findUser() { return 'u'; }\n",
    );
    await writeFile(
      join(ctx.root, "apps/api/src/v1/orders/service.ts"),
      `import { findUser } from "../users/repo.js";\nexport function createOrder() { return findUser(); }\n`,
    );
    await writeFile(
      join(ctx.root, "apps/api/src/v1/users/repo.test.ts"),
      `import { findUser } from "./repo.js";\nexport function testUser() { return findUser(); }\n`,
    );
    await writeFile(
      join(ctx.root, "apps/api/src/__tests__/helper.ts"),
      `import { findUser } from "../v1/users/repo.js";\nexport function helper() { return findUser(); }\n`,
    );
    await writeFile(
      join(ctx.root, "tests/e2e/flow.spec.ts"),
      `import { createOrder } from "../../apps/api/src/v1/orders/service.js";\nexport function e2e() { return createOrder(); }\n`,
    );

    const indexed = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(indexed).toEqual({ files: 5, symbols: 5, edges: 4 });

    const depth4NoTests = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {
      depth: 4,
      include_mermaid: true,
      include_tests: false,
    });
    expect(GraphSummaryOutput.parse(depth4NoTests)).toEqual(depth4NoTests);
    expect(depth4NoTests.totals).toEqual({ files: 2, symbols: 2, edges: 1 });
    expect(depth4NoTests.groups.map((g) => g.group)).toEqual(["apps/api/src/v1"]);
    expect(depth4NoTests.hubs.map((h) => h.path)).toEqual([
      "apps/api/src/v1/orders/service.ts",
      "apps/api/src/v1/users/repo.ts",
    ]);
    expect(depth4NoTests.mermaid).toContain("apps/api/src/v1 (2 files)");
    expect(depth4NoTests.mermaid).not.toContain("__tests__");
    expect(depth4NoTests.mermaid).not.toContain("tests/e2e");

    const depth5NoTests = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {
      depth: 5,
      include_mermaid: true,
      include_tests: false,
    });
    expect(depth5NoTests.groups).toEqual([
      {
        group: "apps/api/src/v1/orders",
        files: 1,
        symbols: 1,
        edges_in: 0,
        edges_out: 1,
      },
      {
        group: "apps/api/src/v1/users",
        files: 1,
        symbols: 1,
        edges_in: 1,
        edges_out: 0,
      },
    ]);
    expect(depth5NoTests.group_edges).toEqual([
      { from: "apps/api/src/v1/orders", to: "apps/api/src/v1/users", count: 1 },
    ]);
    expect(depth5NoTests.mermaid).toContain("apps/api/src/v1/orders (1 file)");
    expect(depth5NoTests.mermaid).toContain("apps/api/src/v1/users (1 file)");

    const depth5WithTests = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {
      depth: 5,
      include_mermaid: true,
      include_tests: true,
    });
    expect(depth5WithTests.totals).toEqual({ files: 5, symbols: 5, edges: 4 });
    expect(depth5WithTests.groups.map((g) => g.group)).toEqual([
      "apps/api/src/v1/users",
      "apps/api/src/v1/orders",
      "apps/api/src/__tests__",
      "tests/e2e",
    ]);
    expect(depth5WithTests.hubs.map((h) => h.path)).toContain("apps/api/src/v1/users/repo.test.ts");
    expect(depth5WithTests.mermaid).toContain("apps/api/src/__tests__ (1 file)");
    expect(depth5WithTests.mermaid).toContain("tests/e2e (1 file)");
  });

  it("reports stale: true with stale_reason when unindexed, modified, or missing on disk", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const targetPath = join(ctx.root, "src/mod.ts");
    await writeFile(targetPath, "export const v = 1;\n");

    const rootDirs = [{ rootId: null, dir: ctx.root }];
    const notIndexed = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {}, rootDirs);
    expect(notIndexed.indexed).toBe(false);
    expect(notIndexed.stale).toBe(true);
    expect(notIndexed.stale_reason).toBe("not_indexed");

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const fresh = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {}, rootDirs);
    expect(fresh.indexed).toBe(true);
    expect(fresh.stale).toBeUndefined();
    expect("stale" in fresh).toBe(false);

    // Shift mtime deterministically so Math.floor(mtimeMs) differs from DB mtime_ms
    await writeFile(targetPath, "export const v = 2;\n");
    const shifted = new Date(Date.now() + 5_000);
    await utimes(targetPath, shifted, shifted);

    const modified = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {}, rootDirs);
    expect(modified.stale).toBe(true);
    expect(modified.stale_reason).toBe("modified_files");

    await rm(targetPath);
    const missing = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {}, rootDirs);
    expect(missing.stale).toBe(true);
    expect(missing.stale_reason).toBe("missing_files");
  });

  it("scopes totals, groups, group_edges, hubs, and markdown to prefix", async () => {
    await mkdir(join(ctx.root, "apps/api/src"), { recursive: true });
    await mkdir(join(ctx.root, "apps/web/src"), { recursive: true });
    await mkdir(join(ctx.root, "packages/shared/src"), { recursive: true });

    await writeFile(
      join(ctx.root, "packages/shared/src/types.ts"),
      "export interface SharedType {}\n",
    );
    await writeFile(
      join(ctx.root, "apps/api/src/db.ts"),
      `import type { SharedType } from "../../../packages/shared/src/types.js";\nexport function queryDb(x: SharedType) { return x; }\n`,
    );
    await writeFile(
      join(ctx.root, "apps/api/src/routes.ts"),
      `import { queryDb } from "./db.js";\nexport function registerRoutes() { return queryDb; }\n`,
    );
    await writeFile(
      join(ctx.root, "apps/web/src/app.ts"),
      `import type { SharedType } from "../../../packages/shared/src/types.js";\nexport function renderApp(x: SharedType) { return x; }\n`,
    );

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const apiSummary = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {
      depth: 3,
      prefix: "./apps/api/",
      include_mermaid: true,
    });
    expect(GraphSummaryOutput.parse(apiSummary)).toEqual(apiSummary);
    expect(apiSummary.indexed).toBe(true);
    expect(apiSummary.totals).toEqual({ files: 2, symbols: 2, edges: 1 });
    expect(apiSummary.groups).toEqual([
      { group: "apps/api/src", files: 2, symbols: 2, edges_in: 0, edges_out: 0 },
    ]);
    expect(apiSummary.group_edges).toEqual([]);
    expect(apiSummary.hubs.map((h) => h.path)).toEqual([
      "apps/api/src/db.ts",
      "apps/api/src/routes.ts",
    ]);

    const md = renderArchitectureMarkdown(apiSummary, {
      depth: 3,
      prefix: "./apps/api/",
    });
    expect(md).toContain(
      "Auto-generated from local SQLite code graph (depth=3, prefix=apps/api): **2** files, **2** symbols, **1** import edges across **1** module groups.",
    );

    const emptyPrefix = summarizeProjectGraph(ctx.dbPath, ctx.projectId, {
      prefix: "apps/nonexistent",
      include_mermaid: true,
    });
    expect(emptyPrefix.indexed).toBe(true);
    expect(emptyPrefix.totals).toEqual({ files: 0, symbols: 0, edges: 0 });
    expect(emptyPrefix.groups).toEqual([]);
    expect(emptyPrefix.hubs).toEqual([]);
  });
});
