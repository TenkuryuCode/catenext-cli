import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { graphNeighbors, indexProjectGraph, symbolSearch } from "../db/graph-index.js";
import { openDatabaseAt } from "../db/open.js";
import { LocalStore } from "../db/store.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("graphNeighbors depth & LocalService connection reuse", () => {
  it("supports depth=1 and depth=2 with deduplication and limit", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(join(ctx.root, "src/a.ts"), `import "./b";\n`);
    await writeFile(join(ctx.root, "src/b.ts"), `import "./c";\n`);
    await writeFile(join(ctx.root, "src/c.ts"), `import "./d";\n`);
    await writeFile(join(ctx.root, "src/d.ts"), `export const d = 1;\n`);
    await writeFile(join(ctx.root, "src/caller.ts"), `import "./a";\n`);

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const depth1 = graphNeighbors(ctx.dbPath, ctx.projectId, "src/a.ts", 20, 1);
    expect(depth1).toEqual([
      { kind: "imports", from: "src/a.ts", to: "src/b.ts", label: "src/b.ts" },
      { kind: "imports", from: "src/caller.ts", to: "src/a.ts", label: "src/a.ts" },
    ]);

    const depth2 = graphNeighbors(ctx.dbPath, ctx.projectId, "src/a.ts", 20, 2);
    expect(depth2).toEqual([
      { kind: "imports", from: "src/a.ts", to: "src/b.ts", label: "src/b.ts" },
      { kind: "imports", from: "src/caller.ts", to: "src/a.ts", label: "src/a.ts" },
      { kind: "imports", from: "src/b.ts", to: "src/c.ts", label: "src/c.ts" },
    ]);

    const limited = graphNeighbors(ctx.dbPath, ctx.projectId, "src/a.ts", 2, 2);
    expect(limited).toHaveLength(2);
  });

  it("passes depth through LocalService and reuses active SQLite connection inside LocalStore transactions", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(join(ctx.root, "src/a.ts"), `import "./b";\nexport interface Alpha {}\n`);
    await writeFile(join(ctx.root, "src/b.ts"), `import "./c";\n`);
    await writeFile(join(ctx.root, "src/c.ts"), `export const c = 3;\n`);

    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: ctx.projectId,
      project_name: "GraphTest",
      repo_name: "catenext",
      state_file: "state.sqlite",
    });
    const service = new LocalService(ctx.root, config);
    await service.callTool("session_brief", {});
    await indexProjectGraph(service.stateFile, ctx.projectId, ctx.root);

    const d1 = await service.callTool("graph_neighbors", { path: "src/a.ts", depth: 1 });
    expect(d1.edges).toHaveLength(1);

    const d2 = await service.callTool("graph_neighbors", { path: "src/a.ts", depth: 2 });
    expect(d2.edges).toEqual([
      { kind: "imports", from: "src/a.ts", to: "src/b.ts", label: "src/b.ts" },
      { kind: "imports", from: "src/b.ts", to: "src/c.ts", label: "src/c.ts" },
    ]);

    const hits = await service.callTool("symbol_search", { query: "Alpha" });
    expect(hits.hits).toEqual([{ name: "Alpha", kind: "interface", path: "src/a.ts", line: 2 }]);

    // Verify reusing an active DatabaseSync inside a LocalStore transaction avoids lock contention
    const store = new LocalStore(service.stateFile);
    await store.transaction(ctx.projectId, "catenext", async (_project, _dirty, db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        await indexProjectGraph(db, ctx.projectId, ctx.root);
        const insideEdges = graphNeighbors(db, ctx.projectId, "src/a.ts", 10, 2);
        const insideSymbols = symbolSearch(db, ctx.projectId, "Alpha", 10);
        expect(insideEdges).toHaveLength(2);
        expect(insideSymbols).toHaveLength(1);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    });
  });
});

describe("incremental indexing", () => {
  function readFileRow(path: string) {
    const db = openDatabaseAt(ctx.dbPath);
    try {
      return db
        .prepare("SELECT id, hash, mtime_ms FROM files WHERE project_id = ? AND path = ?")
        .get(ctx.projectId, path) as { id: number; hash: string; mtime_ms: number } | undefined;
    } finally {
      db.close();
    }
  }

  function readSymbolIds(fileId: number) {
    const db = openDatabaseAt(ctx.dbPath);
    try {
      return (
        db
          .prepare("SELECT id, name FROM symbols WHERE project_id = ? AND file_id = ? ORDER BY id")
          .all(ctx.projectId, fileId) as Array<{ id: number; name: string }>
      ).map((r) => r.id);
    } finally {
      db.close();
    }
  }

  it("skips unchanged files, updates mtime-only touches without re-inserting symbols, and refreshes added/deleted edges", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const aPath = join(ctx.root, "src/a.ts");
    const bPath = join(ctx.root, "src/b.ts");
    await writeFile(aPath, `import "./b";\nimport "./c";\nexport function fnA() {}\n`);
    await writeFile(bPath, `export function fnB() {}\n`);

    const first = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(first).toEqual({ files: 2, symbols: 2, edges: 2 });

    const aRow1 = readFileRow("src/a.ts");
    const bRow1 = readFileRow("src/b.ts");
    if (!aRow1 || !bRow1) throw new Error("Expected initial rows");
    const aSyms1 = readSymbolIds(aRow1.id);
    const bSyms1 = readSymbolIds(bRow1.id);

    // Re-index with no changes: IDs remain identical
    const second = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(second).toEqual({ files: 2, symbols: 2, edges: 2 });
    expect(readFileRow("src/a.ts")).toEqual(aRow1);
    expect(readSymbolIds(aRow1.id)).toEqual(aSyms1);

    // Touch b.ts mtime without changing content: hash stays same, symbol IDs preserved
    const baseSec = Math.floor((bRow1.mtime_ms ?? Date.now()) / 1000) * 1000;
    const bumped = new Date(baseSec + 5000);
    await utimes(bPath, bumped, bumped);
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const bRow2 = readFileRow("src/b.ts");
    expect(bRow2?.id).toBe(bRow1.id);
    expect(bRow2?.hash).toBe(bRow1.hash);
    expect(bRow2?.mtime_ms).toBe(bumped.getTime());
    expect(readSymbolIds(bRow1.id)).toEqual(bSyms1);

    // Modify b.ts content & add c.ts (previously unresolved import from untouched a.ts)
    const cPath = join(ctx.root, "src/c.ts");
    await writeFile(bPath, `export interface NewB {}\nexport function fnB2() {}\n`);
    await utimes(bPath, new Date(bumped.getTime() + 5000), new Date(bumped.getTime() + 5000));
    await writeFile(cPath, `export const valC = 1;\n`);

    const third = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(third).toEqual({ files: 3, symbols: 4, edges: 2 });
    expect(readSymbolIds(aRow1.id)).toEqual(aSyms1);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "NewB", 10)).toHaveLength(1);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "fnB", 10).map((h) => h.name)).toEqual(["fnB2"]);

    // Untouched a.ts -> newly added c.ts should now resolve to_file_id
    const edgesAfterAdd = graphNeighbors(ctx.dbPath, ctx.projectId, "src/c.ts", 10, 1);
    expect(edgesAfterAdd).toEqual([
      { kind: "imports", from: "src/a.ts", to: "src/c.ts", label: "src/c.ts" },
    ]);

    // Delete c.ts: a.ts edge to c.ts should revert to unresolved (to_file_id = NULL) rather than vanish
    await rm(cPath);
    const fourth = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(fourth).toEqual({ files: 2, symbols: 3, edges: 2 });
    const aEdges = graphNeighbors(ctx.dbPath, ctx.projectId, "src/a.ts", 10, 1);
    expect(aEdges).toEqual([
      { kind: "imports", from: "src/a.ts", to: "src/b.ts", label: "src/b.ts" },
      { kind: "imports", from: "src/a.ts", to: "src/c", label: "src/c" },
    ]);
  });

  it("indexes registered workspace_roots with root_id and skips missing roots gracefully", async () => {
    const extRoot = await mkdtemp(join(tmpdir(), "catenext-graph-ext-"));
    const missingRoot = join(tmpdir(), "catenext-graph-missing-root");
    try {
      await mkdir(join(ctx.root, "src"), { recursive: true });
      await writeFile(join(ctx.root, "src/app.ts"), "export function primaryApp() {}\n");

      await mkdir(join(extRoot, "lib"), { recursive: true });
      await writeFile(
        join(extRoot, "lib/client.ts"),
        `import { parsePayload } from "./parser";\nexport function remoteClient() { return parsePayload(); }\n`,
      );
      await writeFile(
        join(extRoot, "lib/parser.ts"),
        "export function parsePayload() { return 1; }\n",
      );

      const extId = randomUUID();
      const missingId = randomUUID();
      const db = openDatabaseAt(ctx.dbPath);
      try {
        db.prepare(
          "INSERT INTO workspace_roots (id, project_id, path, owner_persona, label) VALUES (?, ?, ?, ?, ?)",
        ).run(extId, ctx.projectId, extRoot, "fe", "mobile");
        db.prepare(
          "INSERT INTO workspace_roots (id, project_id, path, owner_persona, label) VALUES (?, ?, ?, ?, ?)",
        ).run(missingId, ctx.projectId, missingRoot, "be", "missing");
      } finally {
        db.close();
      }

      const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
      expect(res.files).toBe(3);

      const dbCheck = openDatabaseAt(ctx.dbPath);
      try {
        const rows = dbCheck
          .prepare("SELECT path, root_id FROM files WHERE project_id = ? ORDER BY path")
          .all(ctx.projectId) as Array<{ path: string; root_id: string | null }>;
        expect(rows).toEqual([
          { path: "@mobile/lib/client.ts", root_id: extId },
          { path: "@mobile/lib/parser.ts", root_id: extId },
          { path: "src/app.ts", root_id: null },
        ]);
      } finally {
        dbCheck.close();
      }

      expect(symbolSearch(ctx.dbPath, ctx.projectId, "remoteClient", 10)).toEqual([
        { name: "remoteClient", kind: "function", path: "@mobile/lib/client.ts", line: 2 },
      ]);
      expect(graphNeighbors(ctx.dbPath, ctx.projectId, "@mobile/lib/client.ts", 10, 1)).toEqual([
        {
          kind: "imports",
          from: "@mobile/lib/client.ts",
          to: "@mobile/lib/parser.ts",
          label: "@mobile/lib/parser.ts",
        },
      ]);
    } finally {
      await rmTemp(extRoot);
    }
  });
});
