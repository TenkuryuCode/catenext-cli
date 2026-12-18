import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseImports, parseSymbols } from "../db/graph-index.js";
import { openDatabaseAt } from "../db/open.js";
import { checkGraphFreshness } from "./freshness.js";
import { indexProjectGraph } from "./indexer.js";
import { microReindexModifiedFiles } from "./micro-reindex.js";
import { CODE_EXT, DOC_EXT, INDEXABLE_EXT, parseSymbolReferences } from "./parser.js";
import { MAX_SYMBOL_REFERENCES_PER_FILE, parseTsJsNamedImports } from "./parser-ts-js.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("parseSymbols multi-language", () => {
  it("extracts TS interface, type, enum, function, class, and variable symbols", () => {
    const ts = [
      "export interface UserRecord {",
      "  id: string;",
      "}",
      "export type UserMap<K, V = Map<string, number>> = Record<string, V>;",
      "export enum Role {",
      "  Admin = 'admin',",
      "}",
      "export const enum Flags { None = 0 }",
      "export async function loadUser() {}",
      "export abstract class BaseRepo {}",
      "export const DEFAULT_PORT: number = 3000;",
    ].join("\n");

    expect(parseSymbols(ts, ".ts")).toEqual([
      { name: "UserRecord", kind: "interface", line: 1 },
      { name: "UserMap", kind: "type", line: 4 },
      { name: "Role", kind: "enum", line: 5 },
      { name: "Flags", kind: "enum", line: 8 },
      { name: "loadUser", kind: "function", line: 9 },
      { name: "BaseRepo", kind: "class", line: 10 },
      { name: "DEFAULT_PORT", kind: "variable", line: 11 },
    ]);
  });

  it("extracts Go func and type symbols", () => {
    const go = [
      "package server",
      "",
      "type Config struct {",
      "  Port int",
      "}",
      "type Handler interface {",
      "  Serve()",
      "}",
      "func NewServer(cfg Config) *Server { return nil }",
      "func (s *Server) Start() error { return nil }",
      "func MapSlice[T any](items []T) []T { return items }",
    ].join("\n");

    expect(parseSymbols(go, ".go")).toEqual([
      { name: "Config", kind: "type", line: 3 },
      { name: "Handler", kind: "type", line: 6 },
      { name: "NewServer", kind: "function", line: 9 },
      { name: "Start", kind: "function", line: 10 },
      { name: "MapSlice", kind: "function", line: 11 },
    ]);
  });

  it("extracts Rust fn, struct, enum, and trait symbols", () => {
    const rs = [
      "pub struct Store {",
      "  id: u64,",
      "}",
      "pub(crate) enum State {",
      "  Ready,",
      "}",
      "pub trait Runner {",
      "  fn step(&self);",
      "}",
      "pub async fn run_server() {}",
      "impl Store {",
      "  pub fn open() -> Self { todo!() }",
      "}",
    ].join("\n");

    expect(parseSymbols(rs, ".rs")).toEqual([
      { name: "Store", kind: "struct", line: 1 },
      { name: "State", kind: "enum", line: 4 },
      { name: "Runner", kind: "trait", line: 7 },
      { name: "step", kind: "function", line: 8 },
      { name: "run_server", kind: "function", line: 10 },
      { name: "open", kind: "function", line: 12 },
    ]);
  });

  it("extracts PHP namespace, class, interface, trait, enum, and function/method symbols", () => {
    const php = [
      "<?php",
      "namespace App\\Http\\Controllers;",
      "interface Authenticatable {",
      "  public function getAuthId(): int;",
      "}",
      "trait HasTimestamps {",
      "  public function touchTimestamp(): void {}",
      "}",
      "enum Status: string {",
      "  case Active = 'active';",
      "}",
      "final class UserController {",
      "  public function __construct() {}",
      "  protected static function buildKey(): string { return 'k'; }",
      "}",
      "function helperFn(string $v): string { return $v; }",
    ].join("\n");

    expect(parseSymbols(php, ".php")).toEqual([
      { name: "App\\Http\\Controllers", kind: "namespace", line: 2 },
      { name: "Authenticatable", kind: "interface", line: 3 },
      { name: "getAuthId", kind: "function", line: 4 },
      { name: "HasTimestamps", kind: "trait", line: 6 },
      { name: "touchTimestamp", kind: "function", line: 7 },
      { name: "Status", kind: "enum", line: 9 },
      { name: "UserController", kind: "class", line: 12 },
      { name: "__construct", kind: "function", line: 13 },
      { name: "buildKey", kind: "function", line: 14 },
      { name: "helperFn", kind: "function", line: 16 },
    ]);
  });

  it("extracts Java class, record, interface, enum, and method symbols without control-flow noise", () => {
    const java = [
      "package com.example.orders;",
      "public interface OrderRepo {",
      "  Order findById(String id);",
      "}",
      "public enum OrderState { NEW, PAID }",
      "public record OrderId(String value) {}",
      "public final class OrderService {",
      "  private static final String PREFIX = makePrefix();",
      "  public OrderService(OrderRepo repo) {}",
      "  public <T> List<T> loadItems(String id) {",
      "    if (id == null) { return List.of(); }",
      "    return fetchItems();",
      "  }",
      "  void internalSync() {}",
      "}",
    ].join("\n");

    expect(parseSymbols(java, ".java")).toEqual([
      { name: "OrderRepo", kind: "interface", line: 2 },
      { name: "findById", kind: "function", line: 3 },
      { name: "OrderState", kind: "enum", line: 5 },
      { name: "OrderId", kind: "class", line: 6 },
      { name: "OrderService", kind: "class", line: 7 },
      { name: "OrderService", kind: "function", line: 9 },
      { name: "loadItems", kind: "function", line: 10 },
      { name: "internalSync", kind: "function", line: 14 },
    ]);
  });

  it("extracts Kotlin class, interface, enum, object, and fun symbols", () => {
    const kt = [
      "package com.example.users",
      "enum class Role { ADMIN, USER }",
      "interface UserStore {",
      "  suspend fun find(id: String): UserDto?",
      "}",
      "data class UserDto(val id: String)",
      "object Defaults {",
      "  fun defaultRole() = Role.USER",
      "}",
      "class Helper {",
      "  companion object {",
      "    fun create() = Helper()",
      "  }",
      "}",
      "private fun String.slugify(): String = lowercase()",
    ].join("\n");

    expect(parseSymbols(kt, ".kt")).toEqual([
      { name: "Role", kind: "enum", line: 2 },
      { name: "UserStore", kind: "interface", line: 3 },
      { name: "find", kind: "function", line: 4 },
      { name: "UserDto", kind: "class", line: 6 },
      { name: "Defaults", kind: "class", line: 7 },
      { name: "defaultRole", kind: "function", line: 8 },
      { name: "Helper", kind: "class", line: 10 },
      { name: "create", kind: "function", line: 12 },
      { name: "slugify", kind: "function", line: 15 },
    ]);
  });

  it("extracts Vue and Svelte <script> symbols with accurate line offsets and relative imports", () => {
    const vue = [
      "<template>",
      "  <div>{{ title }}</div>",
      "</template>",
      '<script setup lang="ts">',
      'import { ref } from "vue";',
      'import Badge from "./Badge.vue";',
      "export interface CardProps {",
      "  title: string;",
      "}",
      "function formatTitle(v: string) { return v; }",
      "const activeCount = ref(0);",
      "</script>",
    ].join("\n");

    expect(parseSymbols(vue, ".vue")).toEqual([
      { name: "CardProps", kind: "interface", line: 7 },
      { name: "formatTitle", kind: "function", line: 10 },
      { name: "activeCount", kind: "variable", line: 11 },
    ]);
    expect(parseImports(vue, ".vue")).toEqual(["./Badge.vue"]);

    const svelte = [
      '<script context="module" lang="ts">',
      "export type ItemKind = 'a' | 'b';",
      "</script>",
      '<script lang="ts">',
      'import { loadItem } from "./loader";',
      "export function selectItem() {}",
      "</script>",
      "<main>hi</main>",
    ].join("\n");

    expect(parseSymbols(svelte, ".svelte")).toEqual([
      { name: "ItemKind", kind: "type", line: 2 },
      { name: "selectItem", kind: "function", line: 6 },
    ]);
    expect(parseImports(svelte, ".svelte")).toEqual(["./loader"]);
  });

  it("handles </script > and </SCRIPT foo=\"bar\"> closing tags, <scripture> boundary, quoted '>' attrs, and non-JS type blocks", () => {
    const vueWithVariants = [
      "<template>",
      "  <scripture>export function ignoredBoundary() {}</scripture>",
      "</template>",
      '<script type="application/json">',
      '{"functionNotCode": "export function ignoredJson() {}"}',
      "</script>",
      '<script setup lang="ts" data-hint="a>b">',
      'import { helper } from "./helper";',
      "export function fromQuotedAttr() {}",
      "</script >",
      '<script lang="ts">',
      'import { extra } from "./extra";',
      "const upperClosed = 1;",
      '</SCRIPT foo="bar">',
    ].join("\n");

    expect(parseSymbols(vueWithVariants, ".vue")).toEqual([
      { name: "fromQuotedAttr", kind: "function", line: 9 },
      { name: "upperClosed", kind: "variable", line: 13 },
    ]);
    expect(parseImports(vueWithVariants, ".vue")).toEqual(["./helper", "./extra"]);
  });
});

it("extracts named aliases and bounded lexical references with declaration locations", () => {
  const code = [
    "import Default, {",
    "  type Thing as LocalThing,",
    "  load as localLoad,",
    '} from "./lib";',
    'export { load as publicLoad } from "./lib";',
    "const fake = `",
    'import { fake } from "./fake";',
    "`;",
    "export function start(arg: LocalThing) {",
    "  // localLoad();",
    '  const text = "localLoad";',
    "  obj. localLoad();",
    "  return localLoad() + localLoad();",
    "}",
  ].join("\n");
  expect(parseTsJsNamedImports(code)).toEqual([
    { spec: "./lib", imported: "Thing", local: "LocalThing", line: 2, reexport: false },
    { spec: "./lib", imported: "load", local: "localLoad", line: 3, reexport: false },
    { spec: "./lib", imported: "load", local: "publicLoad", line: 5, reexport: true },
  ]);
  expect(parseSymbolReferences(code, ".ts", parseSymbols(code, ".ts"))).toEqual([
    { spec: "./lib", imported: "Thing", kind: "imports_symbol", line: 2 },
    { spec: "./lib", imported: "load", kind: "imports_symbol", line: 3 },
    {
      spec: "./lib",
      imported: "load",
      kind: "imports_symbol",
      line: 5,
      fromLine: 5,
      fromName: "publicLoad",
    },
    { spec: "./lib", imported: "Thing", kind: "references", line: 9, fromLine: 9 },
    { spec: "./lib", imported: "load", kind: "references", line: 13, fromLine: 9 },
  ]);
  const large = `import { run } from "./lib";\n${"run();\n".repeat(MAX_SYMBOL_REFERENCES_PER_FILE + 10)}`;
  expect(
    parseSymbolReferences(large, ".ts", []).filter((ref) => ref.kind === "references"),
  ).toHaveLength(MAX_SYMBOL_REFERENCES_PER_FILE);
});

describe("Markdown indexing and parsing", () => {
  it("keeps CODE_EXT strictly for code and includes DOC_EXT in INDEXABLE_EXT", () => {
    expect(DOC_EXT.has(".md")).toBe(true);
    expect(DOC_EXT.has(".mdx")).toBe(true);
    expect(CODE_EXT.has(".md")).toBe(false);
    expect(CODE_EXT.has(".mdx")).toBe(false);
    expect(INDEXABLE_EXT.has(".md")).toBe(true);
    expect(INDEXABLE_EXT.has(".mdx")).toBe(true);
    expect(INDEXABLE_EXT.has(".ts")).toBe(true);
  });

  it("extracts ATX headings (#-###) outside fenced code blocks with accurate line numbers", () => {
    const md = [
      "# Overview",
      "",
      "## Getting Started ##",
      "### Deep Dive",
      "#### Ignored Level 4",
      "```md",
      "# Heading Inside Backtick Fence",
      "## Also Ignored",
      "```",
      "~~~markdown",
      "### Heading Inside Tilde Fence",
      "~~~",
      "  ### Indented Heading",
      "`````",
      "# Inside Longer Fence",
      "```",
      "## Still Inside Longer Fence",
      "`````",
      "## Final Section",
    ].join("\n");

    expect(parseSymbols(md, ".md")).toEqual([
      { name: "Overview", kind: "heading", line: 1 },
      { name: "Getting Started", kind: "heading", line: 3 },
      { name: "Deep Dive", kind: "heading", line: 4 },
      { name: "Indented Heading", kind: "heading", line: 13 },
      { name: "Final Section", kind: "heading", line: 19 },
    ]);
    expect(parseSymbols("# MDX Title\n## Part", ".mdx")).toEqual([
      { name: "MDX Title", kind: "heading", line: 1 },
      { name: "Part", kind: "heading", line: 2 },
    ]);
    expect(parseSymbolReferences(md, ".md", [])).toEqual([]);
  });

  it("extracts relative Markdown links, strips anchors, and ignores external/fenced/image links", () => {
    const md = [
      "See [guide](./guide.md#install) and [dup](./guide.md).",
      'Also check [api](../src/index.ts "API docs") and [spaced](<./my doc.md#top>).',
      "Ignore [web](https://example.com), [http](http://example.com), [mail](mailto:a@b.com),",
      "[local](#section), ![logo](./logo.png), [bare](docs/other.md), and `[code](./inline.md)`.",
      "```md",
      "[fenced](./ignored.md)",
      "```",
    ].join("\n");

    expect(parseImports(md, ".md")).toEqual(["./guide.md", "../src/index.ts", "./my doc.md"]);
    expect(parseImports("[ref](../other.mdx#sec)", ".mdx")).toEqual(["../other.mdx"]);
  });

  it("indexes, tracks freshness, and micro-reindexes Markdown documents with graph edges", async () => {
    await mkdir(join(ctx.root, "docs"), { recursive: true });
    await mkdir(join(ctx.root, "src"), { recursive: true });
    const guidePath = join(ctx.root, "docs", "guide.md");
    await writeFile(join(ctx.root, "src", "app.ts"), "export function run() {}\n");
    await writeFile(guidePath, "# Guide\n\nSee [app](../src/app.ts#run).\n");

    const rootDirs = [{ rootId: null, dir: ctx.root }];
    expect(checkGraphFreshness(ctx.dbPath, ctx.projectId, rootDirs).stale).toBe(true);

    const indexed = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(indexed.files).toBe(2);
    expect(checkGraphFreshness(ctx.dbPath, ctx.projectId, rootDirs).stale).toBe(false);

    const db = openDatabaseAt(ctx.dbPath);
    try {
      const syms = db
        .prepare(
          `SELECT s.name, s.kind, s.line FROM symbols s
           JOIN files f ON f.id = s.file_id
           WHERE s.project_id = ? AND f.path = 'docs/guide.md'`,
        )
        .all(ctx.projectId);
      expect(syms).toEqual([{ name: "Guide", kind: "heading", line: 1 }]);

      const edges = db
        .prepare(
          `SELECT f2.path AS target, e.kind FROM edges e
           JOIN files f1 ON f1.id = e.from_file_id
           JOIN files f2 ON f2.id = e.to_file_id
           WHERE e.project_id = ? AND f1.path = 'docs/guide.md'`,
        )
        .all(ctx.projectId);
      expect(edges).toEqual([{ target: "src/app.ts", kind: "imports" }]);
    } finally {
      db.close();
    }

    await writeFile(guidePath, "# Guide\n## Updated\n");
    const future = new Date(Date.now() + 5_000);
    await utimes(guidePath, future, future);

    const freshness = checkGraphFreshness(ctx.dbPath, ctx.projectId, rootDirs, { ttlMs: 0 });
    expect(freshness.stale).toBe(true);
    expect(freshness.modified_files).toEqual(["docs/guide.md"]);

    const micro = await microReindexModifiedFiles(ctx.dbPath, ctx.projectId, rootDirs);
    expect(micro.applied).toBe(true);
    expect(micro.reindexed).toBe(1);
    expect(checkGraphFreshness(ctx.dbPath, ctx.projectId, rootDirs, { ttlMs: 0 }).stale).toBe(
      false,
    );
  });
});
