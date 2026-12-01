import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexProjectGraph, parseImports, resolveImport } from "../db/graph-index.js";
import { openDatabaseAt } from "../db/open.js";
import { createGraphContext } from "./test-helpers.js";

const ctx = createGraphContext("catenext-graph-");
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("resolveImport & parseImports", () => {
  it("resolves extensionless, index.*, and ESM .js -> .ts imports to real files", async () => {
    await mkdir(join(ctx.root, "src/dir"), { recursive: true });
    await mkdir(join(ctx.root, "src/ui"), { recursive: true });
    await writeFile(join(ctx.root, "src/a.ts"), "");
    await writeFile(join(ctx.root, "src/b.tsx"), "");
    await writeFile(join(ctx.root, "src/c.mts"), "");
    await writeFile(join(ctx.root, "src/d.js"), "");
    await writeFile(join(ctx.root, "src/dir/index.ts"), "");
    await writeFile(join(ctx.root, "src/ui/index.tsx"), "");

    const from = join(ctx.root, "src/entry.ts");
    expect(resolveImport(from, "./a", ctx.root)).toBe("src/a.ts");
    expect(resolveImport(from, "./b", ctx.root)).toBe("src/b.tsx");
    expect(resolveImport(from, "./c", ctx.root)).toBe("src/c.mts");
    expect(resolveImport(from, "./d", ctx.root)).toBe("src/d.js");
    expect(resolveImport(from, "./a.js", ctx.root)).toBe("src/a.ts");
    expect(resolveImport(from, "./dir", ctx.root)).toBe("src/dir/index.ts");
    expect(resolveImport(from, "./ui", ctx.root)).toBe("src/ui/index.tsx");
    expect(resolveImport(from, "./missing", ctx.root)).toBe("src/missing");
    expect(resolveImport(from, "../../outside", ctx.root)).toBeNull();
  });

  it("extracts static, re-export, type, require, and dynamic relative imports", () => {
    const code = `
      import { a } from "./a";
      import type { T } from "./types";
      import "./side";
      export { b } from "./b.js";
      export * from "./dir";
      const c = require("./cjs");
      const d = await import("./dyn");
      import { fs } from "node:fs";
    `;
    expect(parseImports(code)).toEqual([
      "./a",
      "./types",
      "./side",
      "./b.js",
      "./dir",
      "./cjs",
      "./dyn",
    ]);
  });

  it("populates to_file_id for extensionless and index imports when indexing", async () => {
    await mkdir(join(ctx.root, "src/utils"), { recursive: true });
    await writeFile(
      join(ctx.root, "src/main.ts"),
      `import { helper } from "./helper";\nimport { util } from "./utils";\nimport { nope } from "./nope";\n`,
    );
    await writeFile(join(ctx.root, "src/helper.tsx"), "export function helper() { return 1; }\n");
    await writeFile(join(ctx.root, "src/utils/index.ts"), "export const util = 2;\n");

    const res = await indexProjectGraph(ctx.dbPath, ctx.projectId, ctx.root);
    expect(res.files).toBe(3);
    expect(res.edges).toBe(3);

    const db = openDatabaseAt(ctx.dbPath);
    try {
      const edges = db
        .prepare(
          `SELECT e.to_file_id, e.label, f2.path AS target_path
           FROM edges e
           LEFT JOIN files f2 ON f2.id = e.to_file_id
           WHERE e.project_id = ?
             AND e.kind IN ('imports', 'reexport')
           ORDER BY e.id`,
        )
        .all(ctx.projectId) as Array<{
        to_file_id: number | null;
        label: string;
        target_path: string | null;
      }>;
      expect(edges).toEqual([
        { to_file_id: expect.any(Number), label: "src/helper.tsx", target_path: "src/helper.tsx" },
        {
          to_file_id: expect.any(Number),
          label: "src/utils/index.ts",
          target_path: "src/utils/index.ts",
        },
        { to_file_id: null, label: "src/nope", target_path: null },
      ]);
    } finally {
      db.close();
    }
  });
});
