import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodeMapOutput, FindFilesOutput, GraphNeighborsOutput } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkGraphFreshness,
  getGraphIndexFastPathState,
  indexProjectGraph,
  MICRO_REINDEX_MAX_FILES,
  microReindexModifiedFiles,
  queryClaimGraphSlice,
  queryGraphNeighbors,
  symbolSearch,
} from "../db/graph-index.js";
import { openDatabaseAt } from "../db/open.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { buildCodeMap, findFiles, querySymbolReferences } from "./query.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("graphNeighbors query, freshness & micro-reindex", () => {
  it("supports queryGraphNeighbors batched paths[], include_symbols cap, and freshness", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const manySymbols = Array.from({ length: 15 }, (_, i) => `export const s${i + 1} = ${i + 1};`);
    const fileA = join(ctx.root, "src/a.ts");
    await writeFile(fileA, ['import { bFn } from "./b.js";', ...manySymbols].join("\n"));
    await writeFile(
      join(ctx.root, "src/b.ts"),
      ['import { cFn } from "./c.js";', "export function bFn() { return cFn(); }"].join("\n"),
    );
    await writeFile(join(ctx.root, "src/c.ts"), "export function cFn() { return 1; }\n");

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const rootDirs = [{ rootId: null, dir: ctx.root }];

    expect(checkGraphFreshness(ctx.dbPath, ctx.projectId, rootDirs)).toEqual({
      stale: false,
      checked_files: 3,
    });

    const batched = queryGraphNeighbors(
      ctx.dbPath,
      ctx.projectId,
      {
        paths: ["src/a.ts", "src/b.ts", "src/a.ts"],
        depth: 1,
        limit: 10,
        include_symbols: true,
      },
      rootDirs,
    );
    expect(GraphNeighborsOutput.parse(batched)).toEqual(batched);
    expect(batched.path).toBeUndefined();
    expect(batched.stale).toBeUndefined();
    expect(batched.edges).toEqual([
      { kind: "imports", from: "src/a.ts", to: "src/b.ts", label: "src/b.ts" },
      { kind: "imports", from: "src/b.ts", to: "src/c.ts", label: "src/c.ts" },
    ]);
    expect(batched.files).toEqual([
      {
        path: "src/a.ts",
        edges: [{ kind: "imports", from: "src/a.ts", to: "src/b.ts", label: "src/b.ts" }],
        symbols: Array.from({ length: 12 }, (_, i) => `s${i + 1}`),
        in_count: 0,
        out_count: 1,
      },
      {
        path: "src/b.ts",
        edges: [
          { kind: "imports", from: "src/a.ts", to: "src/b.ts", label: "src/b.ts" },
          { kind: "imports", from: "src/b.ts", to: "src/c.ts", label: "src/c.ts" },
        ],
        symbols: ["bFn"],
        in_count: 1,
        out_count: 1,
      },
    ]);

    const future = new Date(Date.now() + 10_000);
    await writeFile(fileA, "export const changed = 1;\n");
    await utimes(fileA, future, future);

    const staleQuery = queryGraphNeighbors(
      ctx.dbPath,
      ctx.projectId,
      { path: "src/a.ts", depth: 1, limit: 1 },
      rootDirs,
    );
    expect(staleQuery.path).toBe("src/a.ts");
    expect(staleQuery.edges).toHaveLength(1);
    expect(staleQuery.stale).toBe(true);
    expect(staleQuery.stale_reason).toBe("modified_files");
  });

  it("prioritizes claim function locations past the legacy name cap and skips invalid lines", async () => {
    const paths = ["priority.ts", "partial.ts", "unknown.ts"];
    const variables = Array.from({ length: 13 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
    const functions = ["zFirst", "bSecond", "aThird", "cFourth"];
    await writeFile(
      join(ctx.root, "priority.ts"),
      [...variables, "", ...functions.map((name) => `export function ${name}() {}`)].join("\n"),
    );
    await writeFile(
      join(ctx.root, "partial.ts"),
      "export const before = 1;\n\nexport function run() {}\n",
    );
    const invalid = [
      { name: "nullLine", line: null },
      { name: "zeroLine", line: 0 },
      { name: "negativeLine", line: -1 },
      { name: "fractionalLine", line: 1.5 },
    ];
    await writeFile(
      join(ctx.root, "unknown.ts"),
      invalid.map(({ name }) => `export function ${name}() {}`).join("\n"),
    );
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const db = openDatabaseAt(ctx.dbPath);
    try {
      const updateLine = db.prepare(
        "UPDATE symbols SET line = ? WHERE project_id = ? AND name = ?",
      );
      for (const { name, line } of invalid) updateLine.run(line, ctx.projectId, name);
    } finally {
      db.close();
    }

    const rootDirs = [{ rootId: null, dir: ctx.root }];
    expect(queryClaimGraphSlice(ctx.dbPath, ctx.projectId, paths, rootDirs)).toEqual([
      {
        path: "priority.ts",
        edges: [],
        symbols: Array.from({ length: 12 }, (_, i) => `v${i + 1}`),
        symbol_locations: [
          { name: "zFirst", line: 15 },
          { name: "bSecond", line: 16 },
          { name: "aThird", line: 17 },
        ],
      },
      {
        path: "partial.ts",
        edges: [],
        symbols: ["before", "run"],
        symbol_locations: [
          { name: "run", line: 3 },
          { name: "before", line: 1 },
        ],
      },
      {
        path: "unknown.ts",
        edges: [],
        symbols: ["negativeLine", "zeroLine", "fractionalLine", "nullLine"],
      },
    ]);
  });

  it("omits unverified locations per target even when the 100-file sample stays fresh", async () => {
    const paths = ["changed.ts", "missing.ts", "linked/escaped.ts", "valid.ts"];
    const original = "export function target() {}\n";
    const older = new Date("2026-01-01T00:00:00Z");
    const newer = new Date("2026-01-02T00:00:00Z");
    await mkdir(join(ctx.root, "linked"));
    for (const path of paths) {
      await writeFile(join(ctx.root, path), original);
      await utimes(join(ctx.root, path), older, older);
    }
    // Both sampling orders favor these files: newer mtime and a lower content hash.
    await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const path = join(ctx.root, `sample-${i}.ts`);
        await writeFile(path, "export const sample = 1;\n");
        await utimes(path, newer, newer);
      }),
    );
    expect((await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root)).files).toBe(104);

    const outside = await mkdtemp(`${ctx.root}-outside-`);
    try {
      await writeFile(join(ctx.root, "changed.ts"), `\n${original}`);
      await utimes(join(ctx.root, "changed.ts"), newer, newer);
      await rm(join(ctx.root, "missing.ts"));
      // File keeps its indexed mtime; only canonical containment distinguishes it.
      await rename(join(ctx.root, "linked"), join(outside, "linked"));
      await symlink(join(outside, "linked"), join(ctx.root, "linked"), "junction");

      const rootDirs = [{ rootId: null, dir: ctx.root }];
      expect(checkGraphFreshness(ctx.dbPath, ctx.projectId, rootDirs)).toEqual({
        stale: false,
        checked_files: 100,
      });
      const legacy = queryGraphNeighbors(
        ctx.dbPath,
        ctx.projectId,
        { paths, include_symbols: true },
        rootDirs,
      );
      const legacyFiles = paths.map((path) => ({ path, edges: [], symbols: ["target"] }));
      expect(legacy).toEqual({
        edges: [],
        files: legacyFiles.map((file) => ({ ...file, in_count: 0, out_count: 0 })),
      });
      expect(queryClaimGraphSlice(ctx.dbPath, ctx.projectId, paths, rootDirs)).toEqual(
        legacyFiles.map((file) =>
          file.path === "valid.ts"
            ? { ...file, symbol_locations: [{ name: "target", line: 1 }] }
            : file,
        ),
      );
    } finally {
      await rmTemp(outside);
    }
  });

  it("reports checkGraphFreshness accurately across empty, fresh, modified, and deleted states", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const rootDirs = [{ rootId: null, dir: ctx.root }];

    // Empty DB + no code files on disk -> not stale
    {
      const db = openDatabaseAt(ctx.dbPath);
      try {
        expect(checkGraphFreshness(db, ctx.projectId, rootDirs)).toEqual({
          stale: false,
          checked_files: 0,
        });
      } finally {
        db.close();
      }
    }

    const aPath = join(ctx.root, "src/a.ts");
    const bPath = join(ctx.root, "src/b.ts");
    await writeFile(aPath, "export const a = 1;\n");
    await writeFile(bPath, "export const b = 2;\n");

    // Empty DB + code files present -> stale: true, reason: "not_indexed"
    {
      const db = openDatabaseAt(ctx.dbPath);
      try {
        expect(checkGraphFreshness(db, ctx.projectId, rootDirs)).toEqual({
          stale: true,
          reason: "not_indexed",
          checked_files: 0,
        });
      } finally {
        db.close();
      }
    }

    // Right after indexing -> stale: false
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    {
      const db = openDatabaseAt(ctx.dbPath);
      try {
        expect(checkGraphFreshness(db, ctx.projectId, rootDirs)).toEqual({
          stale: false,
          checked_files: 2,
        });
      } finally {
        db.close();
      }
    }

    // Modify/touch an indexed file -> stale: true, reason: "modified_files"
    const future = new Date(Date.now() + 10_000);
    await writeFile(aPath, "export const a = 99;\n");
    await utimes(aPath, future, future);
    {
      const db = openDatabaseAt(ctx.dbPath);
      try {
        const res = checkGraphFreshness(db, ctx.projectId, rootDirs);
        expect(res.stale).toBe(true);
        expect(res.reason).toBe("modified_files");
      } finally {
        db.close();
      }
    }

    // Re-index, then delete an indexed file -> stale: true, reason: "missing_files"
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    await rm(bPath);
    {
      const db = openDatabaseAt(ctx.dbPath);
      try {
        const res = checkGraphFreshness(db, ctx.projectId, rootDirs);
        expect(res.stale).toBe(true);
        expect(res.reason).toBe("missing_files");
      } finally {
        db.close();
      }
    }
  });
});

describe("microReindexModifiedFiles", () => {
  it("reindexes <= 10 modified files in place without a full workspace walk", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const aPath = join(ctx.root, "src/a.ts");
    const bPath = join(ctx.root, "src/b.ts");
    const cPath = join(ctx.root, "src/c.ts");
    await writeFile(aPath, 'import { b } from "./b.js";\nexport function useA() { return b(); }\n');
    await writeFile(bPath, "export function b() { return 1; }\n");
    await writeFile(cPath, "export function c() { return 2; }\n");

    const initial = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(initial.files).toBe(3);

    // Add a new unindexed file on disk and modify a.ts + touch b.ts (same hash, newer mtime).
    await writeFile(join(ctx.root, "src/unwalked.ts"), "export const unwalked = true;\n");
    await writeFile(
      aPath,
      'import { c } from "./c.js";\nexport function updatedA() { return c(); }\n',
    );
    const future = new Date(Date.now() + 10_000);
    await utimes(aPath, future, future);
    await utimes(bPath, future, future);

    const rootDirs = [{ rootId: null, dir: ctx.root }];
    const state = getGraphIndexFastPathState(ctx.dbPath, ctx.projectId, rootDirs);
    expect(state.stale).toBe(true);
    expect(state.reason).toBe("modified_files");
    expect(state.modified_files?.sort()).toEqual(["src/a.ts", "src/b.ts"]);

    const micro = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs);
    expect(micro).toEqual({
      applied: true,
      reindexed: 2,
      counts: { files: 3, symbols: 3, edges: 1 },
    });

    // Unwalked file was not added, and a.ts symbols + edges reflect the new import.
    const neighbors = queryGraphNeighbors(ctx.dbPath, ctx.projectId, {
      paths: ["src/a.ts"],
      include_symbols: true,
    });
    expect(neighbors.files).toEqual([
      {
        path: "src/a.ts",
        edges: [{ kind: "imports", from: "src/a.ts", to: "src/c.ts", label: "src/c.ts" }],
        symbols: ["updatedA"],
        in_count: 0,
        out_count: 1,
      },
    ]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "unwalked", 10)).toEqual([]);
    const checkDb = openDatabaseAt(ctx.dbPath);
    try {
      expect(checkGraphFreshness(checkDb, ctx.projectId, rootDirs)).toEqual({
        stale: false,
        checked_files: 3,
      });
    } finally {
      checkDb.close();
    }
  });

  it("declines micro-reindex when > MICRO_REINDEX_MAX_FILES drift", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const count = MICRO_REINDEX_MAX_FILES + 1;
    const future = new Date(Date.now() + 10_000);
    const paths: string[] = [];
    for (let i = 0; i < count; i++) {
      const rel = `src/f${i}.ts`;
      paths.push(rel);
      await writeFile(join(ctx.root, rel), `export const v${i} = ${i};\n`);
    }
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    for (let i = 0; i < count; i++) {
      const full = join(ctx.root, `src/f${i}.ts`);
      await writeFile(full, `export const v${i} = ${i + 100};\n`);
      await utimes(full, future, future);
    }

    const rootDirs = [{ rootId: null, dir: ctx.root }];
    const checkDb = openDatabaseAt(ctx.dbPath);
    let freshness: ReturnType<typeof checkGraphFreshness>;
    try {
      freshness = checkGraphFreshness(checkDb, ctx.projectId, rootDirs);
    } finally {
      checkDb.close();
    }
    expect(freshness.stale).toBe(true);
    expect(freshness.reason).toBe("modified_files");
    expect(freshness.modified_files).toBeUndefined();

    const micro = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs, paths);
    expect(micro).toEqual({
      applied: false,
      reindexed: 0,
      counts: { files: count, symbols: count, edges: 0 },
    });
  });

  it("enforces realRoot, symlink, and .gitignore guards", async () => {
    await mkdir(join(ctx.root, "src/sub"), { recursive: true });
    const targetPath = join(ctx.root, "src/sub/mod.ts");
    const ignoredPath = join(ctx.root, "src/ignored.ts");
    await writeFile(targetPath, "export const mod = 1;\n");
    await writeFile(ignoredPath, "export const ign = 1;\n");
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const rootDirs = [{ rootId: null, dir: ctx.root }];
    const outsideDir = await mkdtemp(join(tmpdir(), "catenext-micro-outside-"));
    try {
      // Outside / traversal path rejected
      const traversal = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs, [
        "../outside.ts",
      ]);
      expect(traversal.applied).toBe(false);

      // .gitignore newly ignoring an indexed file causes guard rejection
      await writeFile(join(ctx.root, ".gitignore"), "src/ignored.ts\n");
      await writeFile(ignoredPath, "export const ign = 2;\n");
      const gitignored = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs, [
        "src/ignored.ts",
      ]);
      expect(gitignored.applied).toBe(false);

      // Symlink file pointing outside realRoot causes guard rejection
      const outsideFile = join(outsideDir, "secret.ts");
      await writeFile(outsideFile, "export const secret = 1;\n");
      await rm(targetPath);
      await symlink(outsideFile, targetPath);
      const symlinkedFile = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs, [
        "src/sub/mod.ts",
      ]);
      expect(symlinkedFile.applied).toBe(false);

      // Symlinked directory on path causes guard rejection
      await rm(join(ctx.root, "src/sub"), { recursive: true, force: true });
      await symlink(outsideDir, join(ctx.root, "src/sub"));
      const symlinkedDir = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs, [
        "src/sub/mod.ts",
      ]);
      expect(symlinkedDir.applied).toBe(false);
    } finally {
      await rmTemp(outsideDir);
    }
  });

  it("supports direction filtering/ranking in queryGraphNeighbors and symbolSearch filters/ranking", async () => {
    await mkdir(join(ctx.root, "src/auth"), { recursive: true });
    await mkdir(join(ctx.root, "src/billing"), { recursive: true });
    await writeFile(join(ctx.root, "src/auth/hub.ts"), "export function hubFn() {}\n");
    await writeFile(
      join(ctx.root, "src/auth/core.ts"),
      `import { hubFn } from "./hub.js";\nexport function run() { return hubFn(); }\nexport const runHelper = 1;\nexport const my_run_var = 2;\n`,
    );
    await writeFile(
      join(ctx.root, "src/auth/core.test.ts"),
      `import { run } from "./core.js";\nexport const testIt = run();\n`,
    );
    await writeFile(
      join(ctx.root, "src/billing/consumer.ts"),
      `import { run } from "../auth/core.js";\nexport function consume() { return run(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/billing/extra.ts"),
      `import { consume } from "./consumer.js";\nexport function extra() { return consume(); }\n`,
    );
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const outOnly = queryGraphNeighbors(ctx.dbPath, ctx.projectId, {
      path: "src/auth/core.ts",
      direction: "out",
      include_symbols: true,
    });
    expect(outOnly.edges).toEqual([
      {
        kind: "imports",
        from: "src/auth/core.ts",
        to: "src/auth/hub.ts",
        label: "src/auth/hub.ts",
      },
    ]);
    expect(outOnly.files?.[0]).toMatchObject({ in_count: 2, out_count: 1 });

    // Inbound ranking places non-test src/billing/consumer.ts ahead of src/auth/core.test.ts.
    const inOnly = queryGraphNeighbors(ctx.dbPath, ctx.projectId, {
      path: "src/auth/core.ts",
      direction: "in",
      limit: 2,
    });
    expect(inOnly.edges.map((e) => e.from)).toEqual([
      "src/billing/consumer.ts",
      "src/auth/core.test.ts",
    ]);

    // symbolSearch ranking: exact > prefix > contains, plus kind & path_prefix & match filters.
    const ranked = symbolSearch(ctx.dbPath, ctx.projectId, { query: "run" });
    expect(ranked.map((h) => h.name)).toEqual(["run", "runHelper", "my_run_var"]);

    expect(
      symbolSearch(ctx.dbPath, ctx.projectId, {
        query: "run",
        kind: "function",
        path_prefix: "src/auth",
        match: "exact",
      }),
    ).toEqual([{ name: "run", kind: "function", path: "src/auth/core.ts", line: 2 }]);

    expect(
      symbolSearch(ctx.dbPath, ctx.projectId, { query: "run", match: "prefix" }).map((h) => h.name),
    ).toEqual(["run", "runHelper"]);
  });

  it("supports findFiles filtering and buildCodeMap byte-budget drop order", async () => {
    expect(findFiles(ctx.dbPath, ctx.projectId, {})).toEqual({
      indexed: false,
      files: [],
      truncated: false,
    });

    await mkdir(join(ctx.root, "src/users"), { recursive: true });
    await mkdir(join(ctx.root, "src/billing"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/users/repo.ts"),
      "export function findUser() {}\nexport function saveUser() {}\n",
    );
    await writeFile(
      join(ctx.root, "src/users/service.ts"),
      `import { findUser } from "./repo.js";\nexport function getUser() { return findUser(); }\n`,
    );
    await writeFile(
      join(ctx.root, "src/users/repo.test.ts"),
      `import { findUser } from "./repo.js";\nexport const tested = findUser();\n`,
    );
    await writeFile(
      join(ctx.root, "src/billing/invoice.py"),
      "def create_invoice():\n    return 1\n",
    );
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    const tsUsers = findFiles(ctx.dbPath, ctx.projectId, {
      prefix: "src/users",
      ext: ".ts",
      limit: 2,
    });
    expect(FindFilesOutput.parse(tsUsers)).toEqual(tsUsers);
    expect(tsUsers).toEqual({
      indexed: true,
      files: [
        { path: "src/users/repo.test.ts", symbol_count: 1, is_test: true },
        { path: "src/users/repo.ts", symbol_count: 2, is_test: false },
      ],
      truncated: true,
    });

    expect(
      findFiles(ctx.dbPath, ctx.projectId, { pattern: "*repo*" }).files.map((f) => f.path),
    ).toEqual(["src/users/repo.test.ts", "src/users/repo.ts"]);

    const fullMap = buildCodeMap(
      ctx.dbPath,
      ctx.projectId,
      {
        paths: ["src/users/repo.ts"],
        include: ["symbols", "edges", "impact", "tests"],
      },
      [{ rootId: null, dir: ctx.root }],
    );
    expect(CodeMapOutput.parse(fullMap)).toEqual(fullMap);
    expect(fullMap).toMatchObject({
      indexed: true,
      truncated: false,
      tests: ["src/users/repo.test.ts"],
      files: [
        {
          path: "src/users/repo.ts",
          symbols: [
            { name: "findUser", kind: "function", line: 1 },
            { name: "saveUser", kind: "function", line: 2 },
          ],
          imported_by: ["src/users/service.ts", "src/users/repo.test.ts"],
          impact_count: 1,
        },
      ],
    });

    // Enforce tight max_bytes cap (min 512) and verify UTF-8 bounded output + truncated: true.
    const capped = buildCodeMap(
      ctx.dbPath,
      ctx.projectId,
      {
        paths: ["src/users/repo.ts", "src/users/service.ts"],
        include: ["symbols", "edges", "impact", "tests"],
        max_bytes: 512,
      },
      [{ rootId: null, dir: ctx.root }],
    );
    expect(CodeMapOutput.parse(capped)).toEqual(capped);
    expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(512);
    if (Buffer.byteLength(JSON.stringify(fullMap), "utf8") > 512) {
      expect(capped.truncated).toBe(true);
    }
  });

  it.each(["", "nested scope"])("handles Git changes in scope %j", async (scope) => {
    execFileSync("git", ["init"], { cwd: ctx.root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: ctx.root });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: ctx.root });
    const graphRoot = join(ctx.root, scope);
    await mkdir(join(graphRoot, "src"), { recursive: true });
    const aPath = join(graphRoot, "src/a.ts");
    const bPath = join(graphRoot, "src/b.ts");
    const addedPath = join(graphRoot, "src/added.ts");
    await writeFile(aPath, `import { b } from "./b.js";\nexport function useA() { return b(); }\n`);
    await writeFile(bPath, "export function b() { return 1; }\n");
    execFileSync("git", ["add", "."], { cwd: ctx.root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: ctx.root, stdio: "ignore" });

    await indexProjectGraph(ctx.dbPath, ctx.projectId, graphRoot);
    const rootDirs = [{ rootId: null, dir: graphRoot }];

    // Add untracked src/added.ts and remove src/b.ts; touch git index mtime so TTL invalidates.
    await writeFile(addedPath, "export function addedFn() { return 7; }\n");
    if (scope) await writeFile(join(ctx.root, "outside.ts"), "export const outside = 1;\n");
    await rm(bPath);
    await writeFile(
      aPath,
      `import { addedFn } from "./added.js";\nexport function useA() { return addedFn(); }\n`,
    );
    const future = new Date(Date.now() + 10_000);
    await utimes(aPath, future, future);
    await utimes(join(ctx.root, ".git/index"), future, future);

    const freshness = checkGraphFreshness(ctx.dbPath, ctx.projectId, rootDirs, {
      includeStaleFiles: true,
    });
    expect(freshness.stale).toBe(true);
    expect(freshness.stale_files).toEqual(["src/a.ts", "src/added.ts", "src/b.ts"]);

    const micro = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs);
    expect(micro).toEqual({
      applied: true,
      reindexed: 3,
      counts: { files: 2, symbols: 2, edges: 1 },
    });

    expect(symbolSearch(ctx.dbPath, ctx.projectId, "addedFn")).toEqual([
      { name: "addedFn", kind: "function", path: "src/added.ts", line: 1 },
    ]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, { query: "b", match: "exact" })).toEqual([]);
    expect(
      queryGraphNeighbors(ctx.dbPath, ctx.projectId, { path: "src/added.ts", direction: "in" })
        .edges,
    ).toEqual([{ kind: "imports", from: "src/a.ts", to: "src/added.ts", label: "src/added.ts" }]);
  });
});

it("micro-reindexes unchanged importers when a target symbol changes or a file is deleted", async () => {
  const target = join(ctx.root, "lib.ts");
  await writeFile(target, "export function loadUserRecord() {}\n");
  await writeFile(
    join(ctx.root, "reader.ts"),
    'import { loadUserRecord as load } from "./lib.js";\nexport function read() { return load(); }\n',
  );
  await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
  const scope = [{ rootId: null, dir: ctx.root }];
  const lookup = () =>
    querySymbolReferences(ctx.dbPath, ctx.projectId, { symbol: "loadUserRecord" });
  expect(lookup().references).toEqual([
    { path: "reader.ts", kind: "imports_symbol", line: 1, target: "lib.ts" },
    { path: "reader.ts", kind: "references", from_symbol: "read", line: 2, target: "lib.ts" },
  ]);
  await writeFile(target, "export function loadAccount() {}\n");
  expect(
    (await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, scope, ["lib.ts"])).applied,
  ).toBe(true);
  expect(lookup().total).toBe(0);
  expect(symbolSearch(ctx.dbPath, ctx.projectId, "user record")).toEqual([]);
  await writeFile(target, "export function loadUserRecord() { return 1; }\n");
  expect(
    (await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, scope, ["lib.ts"])).applied,
  ).toBe(true);
  expect(lookup().total).toBe(2);
  await rm(target);
  expect(
    (await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, scope, ["lib.ts"])).applied,
  ).toBe(true);
  expect(lookup().total).toBe(0);
  const db = openDatabaseAt(ctx.dbPath);
  try {
    expect(
      db.prepare("SELECT 1 FROM edges WHERE kind IN ('imports_symbol', 'references')").get(),
    ).toBeUndefined();
    expect(
      db
        .prepare("SELECT rowid FROM symbols_fts WHERE name IN ('loadUserRecord', 'loadAccount')")
        .all(),
    ).toEqual([]);
  } finally {
    db.close();
  }
  await writeFile(target, "export function loadUserRecord() {}\n");
  expect(
    (await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, scope, ["lib.ts"])).applied,
  ).toBe(true);
  expect(lookup().total).toBe(2);
});

it("keeps symbol search and references consistent across incremental and forced indexing", async () => {
  const file = join(ctx.root, "def.ts");
  await writeFile(file, "export function parseUserRecord() {}\n");
  await writeFile(join(ctx.root, "other.ts"), "export function parseUserRecord() {}\n");
  await writeFile(
    join(ctx.root, "use.ts"),
    'import { parseUserRecord as parse } from "./def.js";\nexport function run() { return parse(); }\n',
  );
  const runIndex = (rebuildEdges = false) =>
    indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root, { rebuildEdges });
  const lookup = (include_imports = true) =>
    querySymbolReferences(ctx.dbPath, ctx.projectId, {
      symbol: "parseUserRecord",
      file_path: "./def.ts",
      include_imports,
      limit: 1,
    });
  expect((await runIndex()).edges).toBe(1);
  expect(await runIndex(true)).toEqual({ files: 3, symbols: 3, edges: 1 });
  expect(lookup()).toEqual({
    symbol: "parseUserRecord",
    indexed: true,
    definitions: [{ name: "parseUserRecord", kind: "function", path: "def.ts", line: 1 }],
    references: [{ path: "use.ts", kind: "imports_symbol", line: 1, target: "def.ts" }],
    total: 2,
    truncated: true,
  });
  expect(lookup(false)).toMatchObject({
    total: 1,
    truncated: false,
    references: [
      { path: "use.ts", from_symbol: "run", kind: "references", line: 2, target: "def.ts" },
    ],
  });
  expect(symbolSearch(ctx.dbPath, ctx.projectId, "user record").map(({ path }) => path)).toEqual([
    "def.ts",
    "other.ts",
  ]);
  await writeFile(file, "export function parseUserRecord() { return 1; }\n");
  const future = new Date(Date.now() + 2_000);
  await utimes(file, future, future);
  await runIndex();
  expect(lookup().total).toBe(2);
  await rm(file);
  await runIndex();
  expect(lookup().total).toBe(0);
  const db = openDatabaseAt(ctx.dbPath);
  try {
    expect(
      db.prepare("SELECT 1 FROM symbols_fts WHERE name = 'parseUserRecord'").all(),
    ).toHaveLength(1);
    expect(
      db.prepare("SELECT 1 FROM edges WHERE kind IN ('imports_symbol', 'references')").get(),
    ).toBeUndefined();
    db.exec("DROP TABLE symbols_fts");
    expect(symbolSearch(db, ctx.projectId, "user record")).toEqual([
      { name: "parseUserRecord", kind: "function", path: "other.ts", line: 1 },
    ]);
  } finally {
    db.close();
  }
});
