import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GRAPH_PARSER_VERSION,
  getGraphIndexFastPathState,
  graphNeighbors,
  indexProjectGraph,
  loadWorkspacePackages,
  parseSymbols,
  queryGraphNeighbors,
  resolveImport,
  symbolSearch,
} from "../db/graph-index.js";
import { openDatabaseAt } from "../db/open.js";
import { createGraphContext, ensureProject } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("workspace package, tsconfig alias, barrel re-export & freshness", () => {
  it("resolves monorepo workspace package ctx.root and subpath imports including @catenext/shared pattern", async () => {
    await mkdir(join(ctx.root, "apps/web/src"), { recursive: true });
    await mkdir(join(ctx.root, "packages/shared/src/utils"), { recursive: true });
    await mkdir(join(ctx.root, "packages/shared/dist"), { recursive: true });
    await mkdir(join(ctx.root, "packages/legacy/src"), { recursive: true });

    await writeFile(
      join(ctx.root, "pnpm-workspace.yaml"),
      ["packages:", '  - "apps/*"', '  - "packages/*"', ""].join("\n"),
    );
    await writeFile(
      join(ctx.root, "packages/shared/package.json"),
      JSON.stringify({
        name: "@acme/shared",
        type: "module",
        main: "./dist/index.js",
        types: "./dist/index.d.ts",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            import: "./dist/index.js",
            default: "./dist/index.js",
          },
          "./*": {
            types: "./dist/*.d.ts",
            import: "./dist/*.js",
          },
        },
      }),
    );
    await writeFile(
      join(ctx.root, "packages/shared/src/index.ts"),
      "export const SHARED_VERSION = 1;\n",
    );
    await writeFile(
      join(ctx.root, "packages/shared/src/utils/format.ts"),
      "export function formatId(id: string) { return id; }\n",
    );
    // Even if built dist/ artifacts exist on disk, resolver maps back to src/
    await writeFile(
      join(ctx.root, "packages/shared/dist/index.js"),
      "export const SHARED_VERSION = 1;\n",
    );

    await writeFile(
      join(ctx.root, "packages/legacy/package.json"),
      JSON.stringify({
        name: "@acme/legacy",
        main: "./dist/entry.js",
      }),
    );
    await writeFile(
      join(ctx.root, "packages/legacy/src/entry.ts"),
      "export const legacyReady = true;\n",
    );

    const webEntry = join(ctx.root, "apps/web/src/index.ts");
    await writeFile(
      webEntry,
      [
        'import { SHARED_VERSION } from "@acme/shared";',
        'import { formatId } from "@acme/shared/utils/format";',
        'import { legacyReady } from "@acme/legacy";',
        'import { z } from "zod";',
        "export function boot() { return SHARED_VERSION + formatId('a').length + Number(legacyReady) + Number(Boolean(z)); }",
      ].join("\n"),
    );

    expect(loadWorkspacePackages(ctx.root).map((p) => p.name)).toEqual([
      "@acme/legacy",
      "@acme/shared",
    ]);
    expect(resolveImport(webEntry, "@acme/shared", ctx.root)).toBe("packages/shared/src/index.ts");
    expect(resolveImport(webEntry, "@acme/shared/utils/format", ctx.root)).toBe(
      "packages/shared/src/utils/format.ts",
    );
    expect(resolveImport(webEntry, "@acme/legacy", ctx.root)).toBe("packages/legacy/src/entry.ts");
    expect(resolveImport(webEntry, "zod", ctx.root)).toBeNull();

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(4);
    expect(res.edges).toBe(3);

    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "apps/web/src/index.ts", 10, 1)).toEqual([
      {
        kind: "imports",
        from: "apps/web/src/index.ts",
        to: "packages/shared/src/index.ts",
        label: "packages/shared/src/index.ts",
      },
      {
        kind: "imports",
        from: "apps/web/src/index.ts",
        to: "packages/shared/src/utils/format.ts",
        label: "packages/shared/src/utils/format.ts",
      },
      {
        kind: "imports",
        from: "apps/web/src/index.ts",
        to: "packages/legacy/src/entry.ts",
        label: "packages/legacy/src/entry.ts",
      },
    ]);

    // Verify against this repo's actual @catenext/shared import in both monorepo and mirror layouts
    const monorepoRoot = resolve(import.meta.dirname, "../../../..");
    const mirrorRoot = resolve(import.meta.dirname, "../..");
    if (existsSync(join(monorepoRoot, "packages/shared/src/index.ts"))) {
      expect(
        resolveImport(
          join(monorepoRoot, "apps/cli/src/local-service.ts"),
          "@catenext/shared",
          monorepoRoot,
        ),
      ).toBe("packages/shared/src/index.ts");
    } else {
      expect(
        resolveImport(join(mirrorRoot, "src/local-service.ts"), "@catenext/shared", mirrorRoot),
      ).toBe("shared/src/index.ts");
    }
  });

  it("resolves tsconfig.json baseUrl & paths aliases while rejecting targets escaping realRoot", async () => {
    const outside = await mkdtemp(join(tmpdir(), "catenext-tsconfig-outside-"));
    try {
      await mkdir(join(ctx.root, "apps/app/src/components"), { recursive: true });
      await mkdir(join(ctx.root, "apps/app/src/lib"), { recursive: true });
      await writeFile(join(outside, "secret.ts"), "export const secret = 42;\n");

      // Root base tsconfig (JSONC with comments & trailing commas)
      await writeFile(
        join(ctx.root, "tsconfig.base.json"),
        [
          "{",
          "  // base config",
          '  "compilerOptions": {',
          '    "strict": true,',
          "  },",
          "}",
        ].join("\n"),
      );

      await writeFile(
        join(ctx.root, "apps/app/tsconfig.json"),
        [
          "{",
          '  "extends": "../../tsconfig.base.json",',
          '  "compilerOptions": {',
          '    "baseUrl": ".",',
          '    "paths": {',
          '      "@/*": ["src/*"],',
          '      "@special": ["src/lib/special.ts"],',
          '      "@escape/*": ["../../../' +
            `${outside.split("/").pop()}` +
            '/*", "../../../../outside/*"],',
          "    },",
          "  },",
          "}",
        ].join("\n"),
      );

      // Nested tsconfig with escaping baseUrl must not resolve outside realRoot
      await mkdir(join(ctx.root, "apps/escaped/src"), { recursive: true });
      await writeFile(
        join(ctx.root, "apps/escaped/tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            baseUrl: "../../..",
            paths: {
              "@leak/*": ["*"],
            },
          },
        }),
      );

      const pageFile = join(ctx.root, "apps/app/src/page.ts");
      await writeFile(
        pageFile,
        [
          'import { Button } from "@/components/Button";',
          'import { helper } from "src/lib/helper";',
          'import { special } from "@special";',
          'import { secret } from "@escape/secret";',
          "export function renderPage() { return [Button, helper, special, secret]; }",
        ].join("\n"),
      );
      await writeFile(
        join(ctx.root, "apps/app/src/components/Button.tsx"),
        "export function Button() { return null; }\n",
      );
      await writeFile(join(ctx.root, "apps/app/src/lib/helper.ts"), "export const helper = 1;\n");
      await writeFile(join(ctx.root, "apps/app/src/lib/special.ts"), "export const special = 2;\n");

      const escapedEntry = join(ctx.root, "apps/escaped/src/entry.ts");
      await writeFile(escapedEntry, "export const x = 1;\n");

      let hasSymlink = false;
      try {
        await symlink(join(outside, "secret.ts"), join(ctx.root, "apps/app/src/linked-secret.ts"));
        hasSymlink = true;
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

      expect(resolveImport(pageFile, "@/components/Button", ctx.root)).toBe(
        "apps/app/src/components/Button.tsx",
      );
      expect(resolveImport(pageFile, "src/lib/helper", ctx.root)).toBe(
        "apps/app/src/lib/helper.ts",
      );
      expect(resolveImport(pageFile, "@special", ctx.root)).toBe("apps/app/src/lib/special.ts");
      expect(resolveImport(pageFile, "@escape/secret", ctx.root)).toBeNull();
      expect(resolveImport(pageFile, `@escape/${outside.split("/").pop()}`, ctx.root)).toBeNull();
      expect(
        resolveImport(escapedEntry, `@leak/${outside.split("/").pop()}/secret`, ctx.root),
      ).toBeNull();
      if (hasSymlink) {
        expect(resolveImport(pageFile, "@/linked-secret", ctx.root)).toBeNull();
      }

      const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
      expect(res.files).toBe(5);
      expect(graphNeighbors(ctx.dbPath, ctx.projectId, "apps/app/src/page.ts", 10, 1)).toEqual([
        {
          kind: "imports",
          from: "apps/app/src/page.ts",
          to: "apps/app/src/components/Button.tsx",
          label: "apps/app/src/components/Button.tsx",
        },
        {
          kind: "imports",
          from: "apps/app/src/page.ts",
          to: "apps/app/src/lib/helper.ts",
          label: "apps/app/src/lib/helper.ts",
        },
        {
          kind: "imports",
          from: "apps/app/src/page.ts",
          to: "apps/app/src/lib/special.ts",
          label: "apps/app/src/lib/special.ts",
        },
      ]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("extracts barrel export * and export { a, b as c } symbols and reexport edges", async () => {
    const barrelCode = [
      'export * from "./star";',
      'export * as ns from "./ns";',
      'export { alpha, beta as renamedBeta, type MyType } from "./named";',
      '// export * from "./commented";',
      "export function localHelper() {}",
    ].join("\n");

    expect(parseSymbols(barrelCode, ".ts")).toEqual([
      { name: "* (./star)", kind: "reexport", line: 1 },
      { name: "ns", kind: "reexport", line: 2 },
      { name: "alpha", kind: "reexport", line: 3 },
      { name: "renamedBeta", kind: "reexport", line: 3 },
      { name: "MyType", kind: "reexport", line: 3 },
      { name: "localHelper", kind: "function", line: 5 },
    ]);

    await mkdir(join(ctx.root, "src"), { recursive: true });
    await writeFile(join(ctx.root, "src/index.ts"), barrelCode);
    await writeFile(join(ctx.root, "src/star.ts"), "export const starVal = 1;\n");
    await writeFile(join(ctx.root, "src/ns.ts"), "export const nsVal = 2;\n");
    await writeFile(
      join(ctx.root, "src/named.ts"),
      "export const alpha = 1;\nexport const beta = 2;\nexport type MyType = string;\n",
    );

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(4);
    expect(res.edges).toBe(3);

    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "src/index.ts", 10, 1)).toEqual([
      { kind: "reexport", from: "src/index.ts", to: "src/star.ts", label: "src/star.ts" },
      { kind: "reexport", from: "src/index.ts", to: "src/ns.ts", label: "src/ns.ts" },
      { kind: "reexport", from: "src/index.ts", to: "src/named.ts", label: "src/named.ts" },
    ]);

    expect(symbolSearch(ctx.dbPath, ctx.projectId, "renamedBeta", 10)).toEqual([
      { name: "renamedBeta", kind: "reexport", path: "src/index.ts", line: 3 },
    ]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "*", 10)).toEqual([
      { name: "* (./star)", kind: "reexport", path: "src/index.ts", line: 1 },
    ]);
  });

  it("refreshes parser versions independently for projects sharing a DB with a legacy global marker", async () => {
    const otherProjectId = randomUUID();
    const firstRoot = join(ctx.root, "first");
    const otherRoot = join(ctx.root, "other");
    const db = openDatabaseAt(ctx.dbPath);
    try {
      ensureProject(db, otherProjectId);
      for (const [id, dir] of [
        [ctx.projectId, firstRoot],
        [otherProjectId, otherRoot],
      ] as const) {
        await mkdir(dir);
        await writeFile(join(dir, "star.ts"), "export const starVal = 1;\n");
        await writeFile(join(dir, "index.ts"), 'export * from "./star";\n');
        await indexProjectGraph(db, id, dir);
        // Legacy symbols can exist even if the files' mtime and hash are unchanged.
        db.prepare(
          "UPDATE symbols SET name = '*' WHERE project_id = ? AND name = '* (./star)'",
        ).run(id);
      }
      db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(
        String(GRAPH_PARSER_VERSION - 1),
        `graph_parser_version:${ctx.projectId}`,
      );
      db.prepare("DELETE FROM meta WHERE key = ?").run(`graph_parser_version:${otherProjectId}`);
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('graph_parser_version', ?)").run(
        String(GRAPH_PARSER_VERSION),
      );
    } finally {
      db.close();
    }

    const stale = { indexed_files: 2, stale: true, reason: "parser_version" };
    const fresh = { indexed_files: 2, stale: false };
    const firstDirs = [{ rootId: null, dir: firstRoot }];
    const otherDirs = [{ rootId: null, dir: otherRoot }];
    const query = { path: "index.ts", include_symbols: true };
    expect(getGraphIndexFastPathState(ctx.dbPath, ctx.projectId, firstDirs)).toEqual(stale);
    expect(getGraphIndexFastPathState(ctx.dbPath, otherProjectId, otherDirs)).toEqual(stale);

    await indexProjectGraph(ctx.dbPath, ctx.projectId, firstRoot);
    expect(getGraphIndexFastPathState(ctx.dbPath, ctx.projectId, firstDirs)).toEqual(fresh);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "*", 10).map((hit) => hit.name)).toEqual([
      "* (./star)",
    ]);
    expect(getGraphIndexFastPathState(ctx.dbPath, otherProjectId, otherDirs)).toEqual(stale);
    expect(queryGraphNeighbors(ctx.dbPath, otherProjectId, query, otherDirs)).toMatchObject({
      stale: true,
      stale_reason: "parser_version",
      files: [{ symbols: ["*"] }],
    });

    await indexProjectGraph(ctx.dbPath, otherProjectId, otherRoot);
    expect(getGraphIndexFastPathState(ctx.dbPath, otherProjectId, otherDirs)).toEqual(fresh);
    const refreshed = queryGraphNeighbors(ctx.dbPath, otherProjectId, query, otherDirs);
    expect(refreshed.stale).toBeUndefined();
    expect(refreshed.files).toMatchObject([{ symbols: ["* (./star)"] }]);
  });

  it("rolls back graph writes and the parser marker when refreshing fails", async () => {
    const barrel = join(ctx.root, "index.ts");
    await writeFile(barrel, 'export * from "./old";\n');
    await writeFile(join(ctx.root, "old.ts"), "export const oldValue = 1;\n");
    await writeFile(join(ctx.root, "new.ts"), "export const newValue = 2;\n");
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    const oldEdges = graphNeighbors(ctx.dbPath, ctx.projectId, "index.ts", 10, 1);
    const markerKey = `graph_parser_version:${ctx.projectId}`;
    const db = openDatabaseAt(ctx.dbPath);
    try {
      db.prepare("DELETE FROM meta WHERE key = ?").run(markerKey);
      db.exec(`
        CREATE TRIGGER fail_parser_refresh AFTER INSERT ON meta
        WHEN NEW.key LIKE 'graph_parser_version:%'
        BEGIN
          SELECT RAISE(FAIL, 'parser marker write failed');
        END;
      `);
    } finally {
      db.close();
    }
    await writeFile(barrel, 'export * from "./new";\n');
    const changed = new Date(Date.now() + 10_000);
    await utimes(barrel, changed, changed);

    await expect(indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root)).rejects.toThrow(
      "parser marker write failed",
    );
    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "index.ts", 10, 1)).toEqual(oldEdges);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "*", 10).map((hit) => hit.name)).toEqual([
      "* (./old)",
    ]);
    const rootDirs = [{ rootId: null, dir: ctx.root }];
    expect(getGraphIndexFastPathState(ctx.dbPath, ctx.projectId, rootDirs)).toEqual({
      indexed_files: 3,
      stale: true,
      reason: "parser_version",
    });

    const retryDb = openDatabaseAt(ctx.dbPath);
    try {
      expect(
        retryDb.prepare("SELECT value FROM meta WHERE key = ?").get(markerKey),
      ).toBeUndefined();
      retryDb.exec("DROP TRIGGER fail_parser_refresh");
    } finally {
      retryDb.close();
    }
    await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(graphNeighbors(ctx.dbPath, ctx.projectId, "index.ts", 10, 1)).toMatchObject([
      { to: "new.ts" },
    ]);
    expect(symbolSearch(ctx.dbPath, ctx.projectId, "*", 10).map((hit) => hit.name)).toEqual([
      "* (./new)",
    ]);
    expect(getGraphIndexFastPathState(ctx.dbPath, ctx.projectId, rootDirs)).toEqual({
      indexed_files: 3,
      stale: false,
    });
  });

  it("resolves tsconfig.json references[] safely across cycles and ignores outside roots", async () => {
    const outside = await mkdtemp(join(tmpdir(), "catenext-tsconfig-outside-"));
    try {
      await mkdir(join(ctx.root, "packages/core/src"), { recursive: true });
      await mkdir(join(ctx.root, "apps/web/src"), { recursive: true });

      await writeFile(
        join(outside, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: { "@leak/*": ["./*"] },
          },
        }),
      );
      await writeFile(join(outside, "secret.ts"), "export const secret = 1;\n");

      await writeFile(
        join(ctx.root, "tsconfig.json"),
        JSON.stringify({
          references: [
            { path: "./packages/core" },
            { path: "./tsconfig.app.json" },
            { path: outside },
          ],
        }),
      );
      await writeFile(
        join(ctx.root, "packages/core/tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: { "@core/*": ["src/*"] },
          },
          references: [{ path: "../../tsconfig.json" }],
        }),
      );
      await writeFile(
        join(ctx.root, "tsconfig.app.json"),
        JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: { "@app/*": ["apps/web/src/*"] },
          },
        }),
      );

      await writeFile(join(ctx.root, "packages/core/src/util.ts"), "export const util = 1;\n");
      const mainFile = join(ctx.root, "apps/web/src/main.ts");
      await writeFile(
        mainFile,
        [
          'import { util } from "@core/util";',
          'import { helper } from "@app/helper";',
          'import { secret } from "@leak/secret";',
          "export const main = [util, helper, secret];",
        ].join("\n"),
      );
      await writeFile(join(ctx.root, "apps/web/src/helper.ts"), "export const helper = 2;\n");

      expect(resolveImport(mainFile, "@core/util", ctx.root)).toBe("packages/core/src/util.ts");
      expect(resolveImport(mainFile, "@app/helper", ctx.root)).toBe("apps/web/src/helper.ts");
      expect(resolveImport(mainFile, "@leak/secret", ctx.root)).toBeNull();

      const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
      expect(res.files).toBe(3);
      expect(graphNeighbors(ctx.dbPath, ctx.projectId, "apps/web/src/main.ts", 10, 1)).toEqual([
        {
          kind: "imports",
          from: "apps/web/src/main.ts",
          to: "packages/core/src/util.ts",
          label: "packages/core/src/util.ts",
        },
        {
          kind: "imports",
          from: "apps/web/src/main.ts",
          to: "apps/web/src/helper.ts",
          label: "apps/web/src/helper.ts",
        },
      ]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
