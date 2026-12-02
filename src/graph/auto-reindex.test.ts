import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { checkGraphFreshness, indexProjectGraph, symbolSearch } from "../db/graph-index.js";
import { openDatabaseAt } from "../db/open.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { isAutoReindexDisabled, reindexStaleGraph } from "./auto-reindex.js";

const temps: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) await rmTemp(dir);
  }
});

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

async function indexedProject() {
  const root = await mkdtemp(join(tmpdir(), "catenext-auto-reindex-"));
  temps.push(root);
  git(root, "init", "-q", "-b", "main");
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "AutoReindex",
    repo_name: "auto-reindex",
  });
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, ".catenext", "config.yaml"), yamlStringify(config), "utf8");
  await writeFile(join(root, ".gitignore"), ".catenext/\n");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "a.ts"), "export function alpha() { return 1; }\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  await new LocalService(root, config, "human").callTool("upsert_persona", {
    alias: "be",
    role: "backend",
    repos: ["auto-reindex"],
  });
  const service = new LocalService(root, config);
  const dbPath = join(root, ".catenext", "catenext.sqlite");
  await indexProjectGraph(dbPath, config.project_id, root);
  return { root, config, dbPath, service };
}

const editA = (root: string) =>
  writeFile(
    join(root, "src", "a.ts"),
    "export function alpha() { return 1; }\nexport function briefFresh() { return 2; }\n",
  );

describe("auto-reindex", () => {
  it("reads the disable switch", () => {
    expect(isAutoReindexDisabled({})).toBe(false);
    expect(isAutoReindexDisabled({ CATENEXT_NO_AUTO_REINDEX: "0" })).toBe(false);
    expect(isAutoReindexDisabled({ CATENEXT_NO_AUTO_REINDEX: "1" })).toBe(true);
  });

  it("session_brief reindexes a stale graph incrementally instead of only hinting", async () => {
    const { root, config, dbPath, service } = await indexedProject();
    await editA(root);
    const brief = (await service.callTool("session_brief", {})) as { hints?: string[] };
    expect(brief.hints?.some((h) => h.startsWith("Code graph auto-reindexed"))).toBe(true);
    expect(brief.hints?.some((h) => h.includes("run `catenext index`"))).toBe(false);
    expect(symbolSearch(dbPath, config.project_id, "briefFresh").map((h) => h.path)).toEqual([
      "src/a.ts",
    ]);
    expect(
      checkGraphFreshness(dbPath, config.project_id, [{ rootId: null, dir: root }], { ttlMs: 0 })
        .stale,
    ).toBe(false);
  });

  it("keeps the manual hint when auto-reindex is disabled", async () => {
    const { root, config, dbPath, service } = await indexedProject();
    vi.stubEnv("CATENEXT_NO_AUTO_REINDEX", "1");
    await editA(root);
    const brief = (await service.callTool("session_brief", {})) as { hints?: string[] };
    expect(brief.hints?.some((h) => h.includes("run `catenext index`"))).toBe(true);
    expect(symbolSearch(dbPath, config.project_id, "briefFresh")).toEqual([]);
  });

  it("uses the micro path for small dirty sets and the hash walk otherwise", async () => {
    const { root, config, dbPath } = await indexedProject();
    const rootDirs = [{ rootId: null, dir: root }];
    await editA(root);
    const db = openDatabaseAt(dbPath);
    try {
      const fresh = { stale: false } as const;
      expect(await reindexStaleGraph(db, config.project_id, rootDirs, fresh)).toBeNull();
      expect(
        await reindexStaleGraph(db, config.project_id, rootDirs, {
          stale: true,
          reason: "parser_version",
        }),
      ).toBeNull();
      const micro = await reindexStaleGraph(db, config.project_id, rootDirs, {
        stale: true,
        reason: "modified_files",
        modified_files: ["src/a.ts"],
      });
      expect(micro).toMatchObject({ mode: "micro", reason: "modified_files", reindexed: 1 });
      await writeFile(join(root, "src", "b.ts"), "export const bWalk = 1;\n");
      const walk = await reindexStaleGraph(db, config.project_id, rootDirs, {
        stale: true,
        reason: "modified_files",
      });
      expect(walk).toMatchObject({ mode: "incremental", counts: { files: 2 } });
      expect(symbolSearch(db, config.project_id, "bWalk").map((h) => h.path)).toEqual(["src/b.ts"]);
    } finally {
      db.close();
    }
  });
});
