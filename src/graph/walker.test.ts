import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexProjectGraph, resolveImport, symbolSearch } from "../db/graph-index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { DEFAULT_MAX_FILE_BYTES } from "../workspace/index.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("walk dot-dir skip, gitignore, size cap & symlink boundary", () => {
  it("skips .next, .venv, .nuxt, target, out, .git, .catenext, node_modules, and dist directories", async () => {
    for (const dir of [
      ".next/server",
      ".venv/lib",
      ".nuxt/dist",
      "target/debug",
      "out/static",
      ".git/hooks",
      ".catenext",
      "node_modules/pkg",
      "dist",
      "src",
    ]) {
      await mkdir(join(ctx.root, dir), { recursive: true });
    }
    await writeFile(join(ctx.root, ".next/server/app.js"), "export function bad1() {}\n");
    await writeFile(join(ctx.root, ".venv/lib/site.py"), "def bad2():\n  pass\n");
    await writeFile(join(ctx.root, ".nuxt/dist/entry.js"), "export function badNuxt() {}\n");
    await writeFile(join(ctx.root, "target/debug/main.rs"), "pub fn bad_rust() {}\n");
    await writeFile(join(ctx.root, "out/static/chunk.js"), "export function badOut() {}\n");
    await writeFile(join(ctx.root, ".git/hooks/pre.js"), "export function bad3() {}\n");
    await writeFile(join(ctx.root, ".catenext/gen.ts"), "export function bad4() {}\n");
    await writeFile(join(ctx.root, "node_modules/pkg/index.js"), "export function bad5() {}\n");
    await writeFile(join(ctx.root, "dist/index.js"), "export function bad6() {}\n");
    await writeFile(join(ctx.root, "src/good.ts"), "export function goodFn() {}\n");

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(1);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "bad", 20)).toEqual([]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "goodFn", 20)).toEqual([
      { name: "goodFn", kind: "function", path: "src/good.ts", line: 1 },
    ]);
  });

  it("honors ctx.root and nested .gitignore rules including negation", async () => {
    await mkdir(join(ctx.root, "src/gen"), { recursive: true });
    await writeFile(
      join(ctx.root, ".gitignore"),
      ["*.gen.ts", "src/gen/*", "!src/gen/keep.ts", ""].join("\n"),
    );
    await writeFile(join(ctx.root, "src/ignored.gen.ts"), "export function ignoredGen() {}\n");
    await writeFile(join(ctx.root, "src/gen/drop.ts"), "export function droppedGen() {}\n");
    await writeFile(join(ctx.root, "src/gen/keep.ts"), "export function keptGen() {}\n");

    await mkdir(join(ctx.root, "src/nested"), { recursive: true });
    await writeFile(join(ctx.root, "src/nested/.gitignore"), "skip.ts\n");
    await writeFile(join(ctx.root, "src/nested/skip.ts"), "export function nestedSkip() {}\n");
    await writeFile(join(ctx.root, "src/nested/ok.ts"), "export function nestedOk() {}\n");

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(2);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "ignoredGen", 10)).toEqual([]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "droppedGen", 10)).toEqual([]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "nestedSkip", 10)).toEqual([]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "keptGen", 10).map((h) => h.name)).toEqual([
      "keptGen",
    ]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "nestedOk", 10).map((h) => h.name)).toEqual([
      "nestedOk",
    ]);
  });

  it("skips oversized files exceeding max file byte cap before readFile", async () => {
    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(join(ctx.root, "src/normal.ts"), "export function normalSizedFn() {}\n");
    await writeFile(
      join(ctx.root, "src/oversized.ts"),
      `export function oversizedFn() {}\n// ${"a".repeat(DEFAULT_MAX_FILE_BYTES + 64)}\n`,
    );

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(1);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "oversizedFn", 10)).toEqual([]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "normalSizedFn", 10)).toHaveLength(1);
  });

  it("rejects symlink loops and symlink escapes outside workspace root", async () => {
    const outside = await mkdtemp(join(tmpdir(), "catenext-graph-outside-"));
    try {
      await mkdir(join(ctx.root, "src"), { recursive: true });
      await writeFile(join(ctx.root, "src/safe.ts"), "export function safeGraphFn() {}\n");
      await writeFile(join(outside, "leak.ts"), "export function escapedGraphFn() {}\n");

      let hasFileSymlink = false;
      try {
        await symlink(join(outside, "leak.ts"), join(ctx.root, "src/escape.ts"));
        hasFileSymlink = true;
      } catch (error) {
        if (
          !(
            process.platform === "win32" &&
            error instanceof Error &&
            "code" in error &&
            error.code === "EPERM"
          )
        ) {
          throw error;
        }
      }
      await symlink(outside, join(ctx.root, "src/escape-dir"), "junction");
      await symlink(join(ctx.root, "src"), join(ctx.root, "src/loop"), "junction");

      const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
      expect(res.files).toBe(1);
      expect(symbolSearch(ctx.dbPath, ctx.projectId, "escapedGraphFn", 10)).toEqual([]);
      expect(symbolSearch(ctx.dbPath, ctx.projectId, "safeGraphFn", 10)).toHaveLength(1);
      if (hasFileSymlink) {
        expect(resolveImport(join(ctx.root, "src/safe.ts"), "./escape", ctx.root)).not.toBe(
          "src/escape.ts",
        );
      }
      expect(resolveImport(join(ctx.root, "src/safe.ts"), "./escape-dir/leak", ctx.root)).not.toBe(
        "src/escape-dir/leak.ts",
      );
      expect(
        resolveImport(join(ctx.root, "src/safe.ts"), "../../outside/leak", ctx.root),
      ).toBeNull();
    } finally {
      await rmTemp(outside);
    }
  });
});
