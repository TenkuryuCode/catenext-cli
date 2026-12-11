import { mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { READ_SYMBOL_MAX_BYTES } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalServiceError } from "../core/errors.js";
import { openDatabaseAt } from "../db/open.js";
import { indexProjectGraph } from "./index.js";
import { readSymbol } from "./read-symbol.js";
import { createGraphContext } from "./test-helpers.js";

describe("readSymbol", () => {
  const ctx = createGraphContext("catenext-read-symbol-");

  beforeEach(async () => {
    await ctx.setup();
  });

  afterEach(async () => {
    await ctx.teardown();
  });

  it("extracts exact symbol body with leading imports and accurate 1-based line numbers", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/greeter.ts"),
      [
        "// Leading file comment",
        'import { join } from "node:path";',
        "import {",
        "  readFile,",
        "  writeFile,",
        '} from "node:fs/promises";',
        "",
        "export const PREFIX = 'hello';",
        "",
        "export function formatGreeting(name: string): string {",
        "  const target = join(PREFIX, name);",
        "  return `Hi, ${target}!`;",
        "}",
        "",
        "export function helperUnused(): number {",
        "  return 42;",
        "}",
        "",
      ].join("\n"),
    );

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const db = openDatabaseAt(ctx.dbPath);
    try {
      const res = await readSymbol(ctx.root, db, {
        path: "src/greeter.ts",
        symbol: "formatGreeting",
      });

      expect(res.found).toBe(true);
      expect(res.path).toBe("src/greeter.ts");
      expect(res.symbol).toBe("formatGreeting");
      expect(res.kind).toBe("function");
      expect(res.start_line).toBe(10);
      expect(res.end_line).toBe(13);
      expect(res.truncated).toBe(false);
      expect(res.imports).toContain('import { join } from "node:path";');
      expect(res.imports).toContain('} from "node:fs/promises";');
      expect(res.code).toBe(
        [
          "export function formatGreeting(name: string): string {",
          "  const target = join(PREFIX, name);",
          "  return `Hi, ${target}!`;",
          "}",
        ].join("\n"),
      );
      expect(res.code).not.toContain("helperUnused");

      const withoutImports = await readSymbol(ctx.root, db, {
        path: "src/greeter.ts",
        symbol: "formatGreeting",
        include_imports: false,
      });
      expect(withoutImports.found).toBe(true);
      expect(withoutImports.imports).toBeUndefined();
      expect(withoutImports.code).toBe(res.code);
    } finally {
      db.close();
    }
  });

  it("returns case-insensitive and partial match suggestions when exact symbol is not found", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/users.ts"),
      [
        "export interface UserProfile {",
        "  id: string;",
        "  name: string;",
        "}",
        "",
        "export function loadUserProfile(id: string): UserProfile {",
        "  return { id, name: 'Ada' };",
        "}",
        "",
        "export function saveUserProfile(user: UserProfile): void {",
        "  void user;",
        "}",
        "",
      ].join("\n"),
    );

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const db = openDatabaseAt(ctx.dbPath);
    try {
      const ciRes = await readSymbol(ctx.root, db, {
        path: "src/users.ts",
        symbol: "userprofile",
      });
      expect(ciRes.found).toBe(false);
      expect(ciRes.code).toBeUndefined();
      expect(ciRes.suggestions?.[0]).toEqual({
        name: "UserProfile",
        kind: "interface",
        line: 1,
      });
      expect(ciRes.suggestions?.map((s) => s.name)).toContain("loadUserProfile");
      expect(ciRes.suggestions?.map((s) => s.name)).toContain("saveUserProfile");

      const missRes = await readSymbol(ctx.root, db, {
        path: "src/users.ts",
        symbol: "nonExistentSymbolXyz",
      });
      expect(missRes.found).toBe(false);
      expect(missRes.suggestions).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("rejects path traversal, absolute paths, null bytes, and symlinks escaping root", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const outsidePath = join(ctx.root, "..", `catenext-outside-${Date.now()}.ts`);
    await writeFile(outsidePath, "export function secretFn() { return 1; }\n");
    const linkPath = join(ctx.root, "src/escape.ts");
    await symlink(outsidePath, linkPath);

    const db = openDatabaseAt(ctx.dbPath);
    try {
      for (const badPath of [
        "../outside.ts",
        "src/../../etc/passwd",
        "/etc/passwd",
        "src/greeter.ts\0.txt",
        "src/escape.ts",
      ]) {
        await expect(
          readSymbol(ctx.root, db, { path: badPath, symbol: "secretFn" }),
        ).rejects.toThrowError(LocalServiceError);
      }
    } finally {
      db.close();
      await import("node:fs/promises").then((fs) => fs.rm(outsidePath, { force: true }));
    }
  });

  it("auto micro-reindexes modified files before locating a newly added symbol", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const filePath = join(ctx.root, "src/math.ts");
    await writeFile(filePath, "export function add(a: number, b: number) { return a + b; }\n");

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);

    // Modify file on disk and bump mtime so micro-reindex detects the change
    await writeFile(
      filePath,
      [
        "export function add(a: number, b: number) {",
        "  return a + b;",
        "}",
        "",
        "export function multiply(a: number, b: number) {",
        "  return a * b;",
        "}",
        "",
      ].join("\n"),
    );
    const future = new Date(Date.now() + 5000);
    await utimes(filePath, future, future);

    const db = openDatabaseAt(ctx.dbPath);
    try {
      const res = await readSymbol(ctx.root, db, {
        path: "src/math.ts",
        symbol: "multiply",
      });
      expect(res.found).toBe(true);
      expect(res.start_line).toBe(5);
      expect(res.end_line).toBe(7);
      expect(res.code).toContain("return a * b;");

      const row = db
        .prepare("SELECT name, line FROM symbols WHERE project_id = ? AND name = ?")
        .get(ctx.projectId, "multiply") as { name: string; line: number } | undefined;
      expect(row).toEqual({ name: "multiply", line: 5 });
    } finally {
      db.close();
    }
  });

  it("enforces max_lines and <= 8192 B UTF-8 byte cap with truncated: true", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const manyLines = [
      "export function bigFunction(): number {",
      ...Array.from({ length: 40 }, (_, i) => `  const v${i} = ${i};`),
      "  return v0;",
      "}",
      "",
      "export function hugeUtf8(): string {",
      ...Array.from({ length: 100 }, (_, i) => `  const line${i} = "${"あ".repeat(60)}";`),
      "  return line0;",
      "}",
      "",
    ].join("\n");
    await writeFile(join(ctx.root, "src/large.ts"), manyLines);

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const db = openDatabaseAt(ctx.dbPath);
    try {
      const lineCapped = await readSymbol(ctx.root, db, {
        path: "src/large.ts",
        symbol: "bigFunction",
        max_lines: 10,
      });
      expect(lineCapped.found).toBe(true);
      expect(lineCapped.truncated).toBe(true);
      expect(lineCapped.start_line).toBe(1);
      expect(lineCapped.end_line).toBe(10);
      expect(lineCapped.code?.split("\n")).toHaveLength(10);

      const byteCapped = await readSymbol(ctx.root, db, {
        path: "src/large.ts",
        symbol: "hugeUtf8",
        max_lines: 200,
      });
      expect(byteCapped.found).toBe(true);
      expect(byteCapped.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(byteCapped), "utf8")).toBeLessThanOrEqual(
        READ_SYMBOL_MAX_BYTES,
      );
    } finally {
      db.close();
    }
  });

  it("scrubs secrets from extracted symbol body and imports", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const fakeToken = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    await writeFile(
      join(ctx.root, "src/auth.ts"),
      [
        `import { request } from "node:http"; // token ${fakeToken}`,
        "",
        "export function getAuthHeader(): string {",
        `  return "Bearer ${fakeToken}";`,
        "}",
        "",
      ].join("\n"),
    );

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const db = openDatabaseAt(ctx.dbPath);
    try {
      const res = await readSymbol(ctx.root, db, {
        path: "src/auth.ts",
        symbol: "getAuthHeader",
      });
      expect(res.found).toBe(true);
      expect(res.code).not.toContain(fakeToken);
      expect(res.code).toContain("[REDACTED:");
      expect(res.imports).not.toContain(fakeToken);
      expect(res.imports).toContain("[REDACTED:");
    } finally {
      db.close();
    }
  });

  it("supports Python indentation-based symbol extraction and imports", async () => {
    await mkdir(join(ctx.root, "py"), { recursive: true });
    await writeFile(
      join(ctx.root, "py/calc.py"),
      [
        "from math import sqrt",
        "import os",
        "",
        "def compute_norm(x: float, y: float) -> float:",
        "    total = x * x + y * y",
        "    return sqrt(total)",
        "",
        "def other():",
        "    return os.getcwd()",
        "",
      ].join("\n"),
    );

    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const db = openDatabaseAt(ctx.dbPath);
    try {
      const res = await readSymbol(ctx.root, db, {
        path: "py/calc.py",
        symbol: "compute_norm",
      });
      expect(res.found).toBe(true);
      expect(res.start_line).toBe(4);
      expect(res.end_line).toBe(6);
      expect(res.imports).toBe("from math import sqrt\nimport os");
      expect(res.code).toBe(
        [
          "def compute_norm(x: float, y: float) -> float:",
          "    total = x * x + y * y",
          "    return sqrt(total)",
        ].join("\n"),
      );
    } finally {
      db.close();
    }
  });
});
