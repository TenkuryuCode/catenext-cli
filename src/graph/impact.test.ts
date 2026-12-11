import { randomUUID } from "node:crypto";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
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
import { FILE_EDGE_KINDS_SQL } from "./db-helpers.js";
import { isTestFilePath } from "./summary-shared.js";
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

/**
 * Test-only reference: the pre-BFS all-simple-paths query (WITH RECURSIVE ... UNION ALL),
 * kept verbatim so the level-by-level BFS can be checked for identical output.
 */
function referenceImpact(
  db: DatabaseSync,
  projectId: string,
  targetPaths: string[],
  opts: { depth: number; limit: number; include_tests: boolean },
) {
  db.function("is_test_file_path", { deterministic: true }, (filePath) =>
    typeof filePath === "string" && isTestFilePath(filePath) ? 1 : 0,
  );
  const targetIds = (
    db
      .prepare(
        `SELECT id FROM files WHERE project_id = ? AND path IN (${targetPaths.map(() => "?").join(", ")})`,
      )
      .all(projectId, ...targetPaths) as Array<{ id: number }>
  ).map((r) => r.id);
  const includeTestsFlag = opts.include_tests ? 1 : 0;
  const rows = db
    .prepare(
      `WITH RECURSIVE
       seeds(id) AS (
         SELECT id FROM files WHERE project_id = ? AND id IN (${targetIds.map(() => "?").join(", ")})
       ),
       in_counts(file_id, cnt) AS (
         SELECT e.to_file_id, COUNT(DISTINCT e.from_file_id)
         FROM edges e
         JOIN files ff ON ff.id = e.from_file_id
         WHERE e.project_id = ?
           AND e.kind IN ${FILE_EDGE_KINDS_SQL}
           AND e.to_file_id IS NOT NULL
           AND e.from_file_id IS NOT NULL
           AND e.from_file_id != e.to_file_id
           AND (? = 1 OR is_test_file_path(ff.path) = 0)
         GROUP BY e.to_file_id
       ),
       reach(file_id, distance, via_id, trail) AS (
         SELECT s.id, 0, CAST(NULL AS INTEGER), ?
         FROM seeds s
         UNION ALL
         SELECT e.from_file_id, r.distance + 1, r.file_id, r.trail || e.from_file_id || ','
         FROM reach r
         JOIN edges e ON e.project_id = ? AND e.to_file_id = r.file_id AND e.kind IN ${FILE_EDGE_KINDS_SQL}
         JOIN files f ON f.id = e.from_file_id
         WHERE r.distance < ?
           AND e.from_file_id IS NOT NULL
           AND e.from_file_id != r.file_id
           AND instr(r.trail, ',' || e.from_file_id || ',') = 0
           AND (? = 1 OR is_test_file_path(f.path) = 0)
       ),
       ranked AS (
         SELECT r.file_id, r.distance, vf.path AS via_path,
           ROW_NUMBER() OVER (
             PARTITION BY r.file_id
             ORDER BY r.distance ASC, COALESCE(vic.cnt, 0) DESC, vf.path ASC
           ) AS rn
         FROM reach r
         JOIN files vf ON vf.id = r.via_id
         LEFT JOIN in_counts vic ON vic.file_id = r.via_id
         WHERE r.distance >= 1 AND r.file_id NOT IN (SELECT id FROM seeds)
       ),
       sym_counts(file_id, cnt) AS (
         SELECT file_id, COUNT(*) FROM symbols WHERE project_id = ? GROUP BY file_id
       )
       SELECT f.path AS path, rk.distance AS distance,
         CASE WHEN rk.distance = 1 THEN 'direct' ELSE 'transitive' END AS kind,
         rk.via_path AS via_path, COALESCE(sc.cnt, 0) AS symbols_count,
         COALESCE(ic.cnt, 0) AS in_edges, COUNT(*) OVER () AS total_affected
       FROM ranked rk
       JOIN files f ON f.id = rk.file_id
       LEFT JOIN sym_counts sc ON sc.file_id = rk.file_id
       LEFT JOIN in_counts ic ON ic.file_id = rk.file_id
       WHERE rk.rn = 1
       ORDER BY rk.distance ASC, in_edges DESC, f.path ASC
       LIMIT ?`,
    )
    .all(
      projectId,
      ...targetIds,
      projectId,
      includeTestsFlag,
      `,${targetIds.join(",")},`,
      projectId,
      opts.depth,
      includeTestsFlag,
      projectId,
      opts.limit,
    ) as Array<{
    path: string;
    distance: number;
    kind: "direct" | "transitive";
    via_path: string | null;
    symbols_count: number;
    total_affected: number;
  }>;
  const total_affected = rows[0]?.total_affected ?? 0;
  const impacted = rows.map((row) => ({
    path: row.path,
    distance: row.distance,
    kind: row.kind,
    ...(row.distance > 1 && row.via_path ? { via: row.via_path } : {}),
    symbols_count: row.symbols_count,
  }));
  return { total_affected, truncated: total_affected > impacted.length, impacted };
}

/** Inserts a synthetic file graph directly. `edges` are [importer, imported, kind?]. */
function seedGraph(
  db: DatabaseSync,
  projectId: string,
  files: string[],
  edges: Array<[string, string, string?]>,
): void {
  const ids = new Map<string, number>();
  const insFile = db.prepare("INSERT INTO files (project_id, path) VALUES (?, ?) RETURNING id");
  const insSym = db.prepare(
    "INSERT INTO symbols (project_id, file_id, name, kind) VALUES (?, ?, ?, 'function')",
  );
  const insEdge = db.prepare(
    "INSERT INTO edges (project_id, kind, from_file_id, to_file_id) VALUES (?, ?, ?, ?)",
  );
  db.exec("BEGIN");
  files.forEach((path, i) => {
    const { id } = insFile.get(projectId, path) as { id: number };
    ids.set(path, id);
    for (let k = 0; k < i % 4; k++) insSym.run(projectId, id, `fn${k}`);
  });
  for (const [from, to, kind] of edges) {
    insEdge.run(projectId, kind ?? "imports", ids.get(from) ?? null, ids.get(to) ?? null);
  }
  db.exec("COMMIT");
}

function denseHub(width: number, withTests: boolean) {
  const layers = [0, 1, 2, 3].map((l) =>
    l === 0
      ? ["src/hub.ts"]
      : Array.from({ length: width }, (_, i) => {
          const n = String(i).padStart(2, "0");
          return withTests && i % 7 === 3 ? `src/l${l}/n${n}.test.ts` : `src/l${l}/n${n}.ts`;
        }),
  );
  const files = layers.flat();
  const edges: Array<[string, string, string?]> = [];
  for (let l = 1; l <= 3; l++) {
    const cur = layers[l] ?? [];
    const prev = layers[l - 1] ?? [];
    cur.forEach((node, i) => {
      // Dense fan-in: each node imports most of the previous layer.
      prev.forEach((p, j) => {
        if (prev.length === 1 || (i + j) % 5 !== 0) edges.push([node, p]);
      });
      // Intra-layer links create many extra simple paths for the old CTE.
      const peer = cur[(i + 1) % cur.length];
      if (peer && peer !== node) edges.push([node, peer, i % 2 ? "reexport" : "imports"]);
    });
  }
  // Back edge to the hub, a duplicate edge, a self loop and an ignored edge kind.
  edges.push(["src/hub.ts", layers[3]?.[0] ?? ""]);
  edges.push([layers[1]?.[0] ?? "", "src/hub.ts"]);
  edges.push([layers[2]?.[1] ?? "", layers[2]?.[1] ?? ""]);
  edges.push([layers[3]?.[2] ?? "", "src/hub.ts", "calls"]);
  return { files, edges };
}

describe("analyzeGraphImpact BFS parity with reference all-paths query", () => {
  const cases = [
    { depth: 1, limit: 40, include_tests: false },
    { depth: 2, limit: 40, include_tests: true },
    { depth: 3, limit: 40, include_tests: false },
    { depth: 3, limit: 40, include_tests: true },
    { depth: 3, limit: 3, include_tests: true },
  ];

  function expectParity(targets: string[]) {
    const db = openDatabaseAt(ctx.dbPath);
    try {
      for (const opts of cases) {
        const actual = analyzeGraphImpact(db, ctx.projectId, { paths: targets, ...opts });
        expect(GraphImpactOutput.parse(actual)).toEqual(actual);
        const expected = referenceImpact(db, ctx.projectId, targets, opts);
        expect({
          total_affected: actual.total_affected,
          truncated: actual.truncated,
          impacted: actual.impacted,
        }).toEqual(expected);
      }
    } finally {
      db.close();
    }
  }

  it("diamond: picks via by largest in_edges, then path ASC, at minimum distance", () => {
    const db = openDatabaseAt(ctx.dbPath);
    try {
      seedGraph(
        db,
        ctx.projectId,
        [
          "src/t.ts",
          "src/a.ts",
          "src/b.ts",
          "src/c.ts",
          "src/d.ts",
          "src/x.ts",
          "src/e.ts",
          "src/f.ts",
          "src/g.test.ts",
          "src/h.ts",
          "src/y.ts",
        ],
        [
          ["src/a.ts", "src/t.ts"],
          ["src/b.ts", "src/t.ts"],
          ["src/c.ts", "src/a.ts"],
          ["src/c.ts", "src/b.ts"],
          ["src/x.ts", "src/b.ts"],
          ["src/y.ts", "src/b.ts"], // b gets more in_edges than a -> via b for c
          ["src/d.ts", "src/c.ts"],
          ["src/d.ts", "src/t.ts"], // d is direct despite longer path via c
          ["src/e.ts", "src/y.ts"],
          ["src/e.ts", "src/x.ts"], // equal in_edges tie between x/y -> path ASC
          ["src/f.ts", "src/c.ts"],
          ["src/f.ts", "src/c.ts"], // duplicate edge
          ["src/g.test.ts", "src/a.ts"],
          ["src/h.ts", "src/g.test.ts"], // only reachable through a test file
          ["src/a.ts", "src/c.ts"], // cycle
        ],
      );
    } finally {
      db.close();
    }

    const out = analyzeGraphImpact(ctx.dbPath, ctx.projectId, {
      path: "src/t.ts",
      depth: 3,
      include_tests: false,
    });
    expect(out.impacted.find((h) => h.path === "src/c.ts")?.via).toBe("src/b.ts");
    expect(out.impacted.find((h) => h.path === "src/d.ts")?.distance).toBe(1);
    expect(out.impacted.find((h) => h.path === "src/e.ts")?.via).toBe("src/x.ts");
    expect(out.impacted.some((h) => h.path === "src/h.ts")).toBe(false);
    expectParity(["src/t.ts"]);
    expectParity(["src/a.ts", "src/b.ts"]);
  });

  it("dense fan-in hub: identical output to the reference and fast", () => {
    const { files, edges } = denseHub(14, true);
    const db = openDatabaseAt(ctx.dbPath);
    try {
      seedGraph(db, ctx.projectId, files, edges);
    } finally {
      db.close();
    }
    expectParity(["src/hub.ts"]);
    expectParity(["src/hub.ts", "src/l1/n05.ts"]);
    expectParity(["src/l2/n00.ts"]);
  });

  it("stays fast on a large dense hub that explodes the all-paths enumeration", () => {
    const { files, edges } = denseHub(120, false);
    const db = openDatabaseAt(ctx.dbPath);
    try {
      seedGraph(db, ctx.projectId, files, edges);
      const started = performance.now();
      const out = analyzeGraphImpact(db, ctx.projectId, {
        path: "src/hub.ts",
        depth: 3,
        limit: 40,
      });
      const elapsed = performance.now() - started;
      expect(out.total_affected).toBe(360);
      expect(out.truncated).toBe(true);
      expect(out.impacted).toHaveLength(40);
      // ~1.4M simple paths for the old CTE; BFS touches each edge once per level (5s headroom for parallel CI CPU contention).
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      db.close();
    }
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
