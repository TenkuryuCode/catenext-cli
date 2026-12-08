import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabaseAt } from "../db/open.js";
import { checkGraphFreshness } from "../graph/freshness.js";
import { indexProjectGraph } from "../graph/indexer.js";
import { microReindexModifiedFiles } from "../graph/micro-reindex.js";
import { ensureProject } from "../graph/test-helpers.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  DEFAULT_MAX_FILE_BYTES,
  isGitignored,
  isSafeRegularFileSync,
  isWithinRoot,
  parseGitignore,
  readBoundedUtf8File,
  walkWorkspaceFiles,
} from "./index.js";
import {
  collectRootTargets,
  computeNestedRootExcludesSync,
  isInsideAnyDir,
  isStrictlyInsideDir,
} from "./roots.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const real = await realpath(dir);
  tempDirs.push(real);
  return real;
}

async function trySymlink(
  target: string,
  linkPath: string,
  type?: "file" | "dir" | "junction",
): Promise<boolean> {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch (error) {
    if (
      process.platform === "win32" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      return false;
    }
    throw error;
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rmTemp(dir);
    }
  }
});

describe("isWithinRoot", () => {
  it("accepts exact root and nested descendants while rejecting sibling and parent escapes", () => {
    const root = "/workspace/project";
    expect(isWithinRoot(root, root)).toBe(true);
    expect(isWithinRoot(root, "/workspace/project/src/index.ts")).toBe(true);
    expect(isWithinRoot(root, "/workspace/project-other/src/index.ts")).toBe(false);
    expect(isWithinRoot(root, "/workspace")).toBe(false);
    expect(isWithinRoot(root, "/etc/passwd")).toBe(false);
  });
});

describe("parseGitignore & isGitignored", () => {
  it("parses comments, escaped # and !, trailing spaces, leading /, dirOnly, and ** globs", () => {
    const rules = parseGitignore(
      [
        "# comment line",
        "",
        "\\#literal-hash.txt",
        "\\!literal-bang.txt",
        "trailing-space.txt   ",
        "escaped-space\\ ",
        "/root-only.log",
        "build/",
        "**/generated/*.ts",
        "a/**/b.txt",
        "docs/**",
        "[unclosed",
      ].join("\r\n"),
    );

    expect(isGitignored("#literal-hash.txt", false, rules)).toBe(true);
    expect(isGitignored("!literal-bang.txt", false, rules)).toBe(true);
    expect(isGitignored("trailing-space.txt", false, rules)).toBe(true);
    expect(isGitignored("trailing-space.txt   ", false, rules)).toBe(false);
    expect(isGitignored("escaped-space ", false, rules)).toBe(true);

    expect(isGitignored("root-only.log", false, rules)).toBe(true);
    expect(isGitignored("sub/root-only.log", false, rules)).toBe(false);

    expect(isGitignored("build", true, rules)).toBe(true);
    expect(isGitignored("build", false, rules)).toBe(false);
    expect(isGitignored("build/a.js", false, rules)).toBe(true);
    expect(isGitignored("src/build/sub/a.js", false, rules)).toBe(true);

    expect(isGitignored("generated/types.ts", false, rules)).toBe(true);
    expect(isGitignored("src/generated/types.ts", false, rules)).toBe(true);
    expect(isGitignored("a/b.txt", false, rules)).toBe(true);
    expect(isGitignored("a/x/y/b.txt", false, rules)).toBe(true);
    expect(isGitignored("docs/guide/intro.md", false, rules)).toBe(true);
  });

  it("handles nested .gitignore baseRel, negation overrides, and dirOnly ancestor checks", () => {
    const rootRules = parseGitignore(
      [
        "*.log",
        "!keep.log",
        "/dist-only/",
        "src/gen/*",
        "!src/gen/keep.ts",
        "cache/",
        "!cache/",
      ].join("\n"),
    );
    const nestedRules = parseGitignore(["*.tmp", "!local.tmp", "out/"].join("\n"), "packages/app");
    const combined = [...rootRules, ...nestedRules];

    expect(isGitignored("error.log", false, combined)).toBe(true);
    expect(isGitignored("sub/keep.log", false, combined)).toBe(false);
    expect(isGitignored("dist-only/bundle.js", false, combined)).toBe(true);
    expect(isGitignored("sub/dist-only/bundle.js", false, combined)).toBe(false);

    expect(isGitignored("src/gen/drop.ts", false, combined)).toBe(true);
    expect(isGitignored("src/gen/keep.ts", false, combined)).toBe(false);

    // Negated dirOnly rule overrides earlier dirOnly rule for that directory and its files
    expect(isGitignored("cache/entry.bin", false, combined)).toBe(false);

    // Nested .gitignore only applies under packages/app/
    expect(isGitignored("other/file.tmp", false, combined)).toBe(false);
    expect(isGitignored("packages/app/file.tmp", false, combined)).toBe(true);
    expect(isGitignored("packages/app/local.tmp", false, combined)).toBe(false);
    expect(isGitignored("packages/app/out/index.js", false, combined)).toBe(true);
  });

  it("treats [^a] as literal ^ in character class while [!a] remains negation", () => {
    const rules = parseGitignore(["file[^a].txt", "neg[!a].txt", "br[]a].txt"].join("\n"));

    expect(isGitignored("file^.txt", false, rules)).toBe(true);
    expect(isGitignored("filea.txt", false, rules)).toBe(true);
    expect(isGitignored("fileb.txt", false, rules)).toBe(false);

    expect(isGitignored("nega.txt", false, rules)).toBe(false);
    expect(isGitignored("negb.txt", false, rules)).toBe(true);
    expect(isGitignored("neg^.txt", false, rules)).toBe(true);

    expect(isGitignored("br].txt", false, rules)).toBe(true);
    expect(isGitignored("bra.txt", false, rules)).toBe(true);
    expect(isGitignored("brb.txt", false, rules)).toBe(false);
  });
});

describe("readBoundedUtf8File & isSafeRegularFileSync", () => {
  it("reads valid UTF-8 regular files within size cap and rejects invalid inputs, symlinks, and binaries", async () => {
    const root = await makeTempDir("catenext-walk-read-");
    const outside = await makeTempDir("catenext-walk-outside-");

    const okPath = join(root, "ok.txt");
    const emptyPath = join(root, "empty.txt");
    const bigPath = join(root, "big.txt");
    const nulPath = join(root, "binary.bin");
    const badUtf8Path = join(root, "invalid-utf8.bin");
    const outsidePath = join(outside, "secret.txt");
    const escapedLink = join(root, "escaped.txt");
    const insideLink = join(root, "inside-link.txt");
    const subDir = join(root, "sub");

    await mkdir(subDir, { recursive: true });
    await writeFile(okPath, "halo dunia ✓", "utf8");
    await writeFile(emptyPath, "", "utf8");
    await writeFile(bigPath, "0123456789", "utf8");
    await writeFile(nulPath, Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(badUtf8Path, Buffer.from([0xff, 0xfe, 0x80]));
    await writeFile(outsidePath, "leak", "utf8");

    const hasEscapedLink = await trySymlink(outsidePath, escapedLink);
    const hasInsideLink = await trySymlink(okPath, insideLink);

    expect(await readBoundedUtf8File(okPath, root)).toBe("halo dunia ✓");
    expect(await readBoundedUtf8File(emptyPath, root)).toBe("");
    expect(await readBoundedUtf8File(bigPath, root, 10)).toBe("0123456789");
    expect(await readBoundedUtf8File(bigPath, root, 9)).toBeNull();
    expect(await readBoundedUtf8File(okPath, root, 0)).toBeNull();
    expect(await readBoundedUtf8File(okPath, root, -5)).toBeNull();
    expect(await readBoundedUtf8File(okPath, root, Number.NaN)).toBeNull();
    expect(await readBoundedUtf8File(okPath, root, Number.POSITIVE_INFINITY)).toBeNull();

    expect(await readBoundedUtf8File(nulPath, root)).toBeNull();
    expect(await readBoundedUtf8File(badUtf8Path, root)).toBeNull();
    expect(await readBoundedUtf8File(outsidePath, root)).toBeNull();
    expect(await readBoundedUtf8File(subDir, root)).toBeNull();
    expect(await readBoundedUtf8File(join(root, "missing.txt"), root)).toBeNull();

    if (hasEscapedLink) {
      expect(await readBoundedUtf8File(escapedLink, root)).toBeNull();
      expect(isSafeRegularFileSync(root, escapedLink)).toBe(false);
    }
    if (hasInsideLink) {
      expect(await readBoundedUtf8File(insideLink, root)).toBeNull();
      expect(isSafeRegularFileSync(root, insideLink)).toBe(false);
    }

    expect(isSafeRegularFileSync(root, okPath)).toBe(true);
    expect(isSafeRegularFileSync(root, outsidePath)).toBe(false);
    expect(isSafeRegularFileSync(root, subDir)).toBe(false);
    expect(isSafeRegularFileSync(root, join(root, "missing.txt"))).toBe(false);
  });
});

describe("walkWorkspaceFiles", () => {
  it("walks deterministically, honors skipDirs, skipDotEntries, extensions, and nested .gitignore", async () => {
    const root = await makeTempDir("catenext-walk-tree-");
    await mkdir(join(root, "src/z-dir"), { recursive: true });
    await mkdir(join(root, "src/a-dir"), { recursive: true });
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await mkdir(join(root, ".hidden"), { recursive: true });

    await writeFile(join(root, ".gitignore"), "*.gen.ts\nsrc/ignored/\n");
    await mkdir(join(root, "src/ignored"), { recursive: true });
    await writeFile(join(root, "src/ignored/drop.ts"), "export const x = 1;\n");
    await writeFile(join(root, "src/a-dir/.gitignore"), "skip.ts\n");
    await writeFile(join(root, "src/a-dir/skip.ts"), "export const s = 1;\n");
    await writeFile(join(root, "src/a-dir/keep.ts"), "export const k = 1;\n");
    await writeFile(join(root, "src/z-dir/zeta.ts"), "export const z = 1;\n");
    await writeFile(join(root, "src/b.gen.ts"), "export const g = 1;\n");
    await writeFile(join(root, "src/readme.md"), "# docs\n");
    await writeFile(join(root, "node_modules/pkg/index.ts"), "export const nm = 1;\n");
    await writeFile(join(root, ".hidden/secret.ts"), "export const h = 1;\n");

    const walked = await walkWorkspaceFiles(root, {
      extensions: new Set([".ts"]),
      skipDotEntries: true,
    });

    expect(walked.realRoot).toBe(root);
    expect(walked.files.map((f) => f.rel)).toEqual(["src/a-dir/keep.ts", "src/z-dir/zeta.ts"]);
    expect(walked.files.every((f) => f.ext === ".ts" && f.size > 0)).toBe(true);
  });

  it("validates maxFileBytes and skips symlink escapes and symlink loops", async () => {
    const root = await makeTempDir("catenext-walk-sec-");
    const outside = await makeTempDir("catenext-walk-sec-out-");

    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/ok.ts"), "export const ok = 1;\n");
    await writeFile(join(outside, "leak.ts"), "export const leak = 1;\n");

    await trySymlink(join(outside, "leak.ts"), join(root, "src/escape.ts"));
    await trySymlink(outside, join(root, "src/escape-dir"), "junction");
    await trySymlink(join(root, "src"), join(root, "src/loop"), "junction");

    const normal = await walkWorkspaceFiles(root, {
      extensions: new Set([".ts"]),
      maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    });
    expect(normal.files.map((f) => f.rel)).toEqual(["src/ok.ts"]);

    const nanFallback = await walkWorkspaceFiles(root, {
      extensions: new Set([".ts"]),
      maxFileBytes: Number.NaN,
    });
    expect(nanFallback.files.map((f) => f.rel)).toEqual(["src/ok.ts"]);

    const zeroMax = await walkWorkspaceFiles(root, {
      extensions: new Set([".ts"]),
      maxFileBytes: 0,
    });
    expect(zeroMax.files).toEqual([]);

    const negMax = await walkWorkspaceFiles(root, {
      extensions: new Set([".ts"]),
      maxFileBytes: -10,
    });
    expect(negMax.files).toEqual([]);

    const missing = await walkWorkspaceFiles(join(root, "does-not-exist"));
    expect(missing.files).toEqual([]);
  });
});

const BACKEND_ID = "11111111-1111-4111-8111-111111111111";
const WEB_ID = "22222222-2222-4222-8222-222222222222";

async function makeNestedMonorepo(): Promise<string> {
  const root = await makeTempDir("catenext-nested-roots-");
  await mkdir(join(root, "backend", "src"), { recursive: true });
  await mkdir(join(root, "web", "app"), { recursive: true });
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "backend", "src", "api.ts"), "export function backendApi() {}\n");
  await writeFile(join(root, "web", "app", "page.ts"), "export function webPage() {}\n");
  await writeFile(join(root, "scripts", "build.ts"), "export function buildAll() {}\n");
  return root;
}

describe("nested workspace_roots dedupe", () => {
  it("detects strict nesting without matching siblings, equal paths or prefixes", () => {
    expect(isStrictlyInsideDir("/w/p", "/w/p/backend")).toBe(true);
    expect(isStrictlyInsideDir("/w/p", "/w/p")).toBe(false);
    expect(isStrictlyInsideDir("/w/p", "/w/p-other")).toBe(false);
    expect(isStrictlyInsideDir("/w/p/backend", "/w/p")).toBe(false);
    expect(isInsideAnyDir("/w/p/backend/src/a.ts", ["/w/p/backend"])).toBe(true);
    expect(isInsideAnyDir("/w/p/backend", ["/w/p/backend"])).toBe(true);
    expect(isInsideAnyDir("/w/p/backend-old/a.ts", ["/w/p/backend"])).toBe(false);
  });

  it("collectRootTargets gives parent roots excludeDirs for nested child roots only", async () => {
    const root = await makeNestedMonorepo();
    const targets = await collectRootTargets(root, [
      { id: BACKEND_ID, path: join(root, "backend"), label: "backend" },
      { id: WEB_ID, path: join(root, "web"), label: "web" },
    ]);
    expect(targets.map((t) => [t.prefix, t.excludeDirs])).toEqual([
      ["", [join(root, "backend"), join(root, "web")]],
      ["@backend", []],
      ["@web", []],
    ]);
    const sync = computeNestedRootExcludesSync(
      targets.map((t) => ({ rootId: t.rootId, dir: t.absRoot })),
    );
    expect(sync.get(null)).toEqual([join(root, "backend"), join(root, "web")]);
    expect(sync.get(BACKEND_ID)).toEqual([]);
  });

  it("walkWorkspaceFiles skips excludeAbsDirs", async () => {
    const root = await makeNestedMonorepo();
    const walked = await walkWorkspaceFiles(root, { excludeAbsDirs: [join(root, "backend")] });
    expect(walked.files.map((f) => f.rel)).toEqual(["scripts/build.ts", "web/app/page.ts"]);
  });

  it("indexes each nested sub-root file exactly once and reindex removes old duplicates", async () => {
    const root = await makeNestedMonorepo();
    const dbPath = join(root, ".catenext", "state.sqlite");
    await mkdir(join(root, ".catenext"), { recursive: true });
    const projectId = "33333333-3333-4333-8333-333333333333";
    const readPaths = () => {
      const db = openDatabaseAt(dbPath);
      try {
        return db
          .prepare("SELECT path, root_id FROM files WHERE project_id = ? ORDER BY path")
          .all(projectId) as Array<{ path: string; root_id: string | null }>;
      } finally {
        db.close();
      }
    };

    {
      const db = openDatabaseAt(dbPath);
      try {
        ensureProject(db, projectId);
      } finally {
        db.close();
      }
    }

    // Legacy state: indexed before the sub-roots were registered.
    await indexProjectGraph(dbPath, projectId, root);
    expect(readPaths().map((r) => r.path)).toEqual([
      "backend/src/api.ts",
      "scripts/build.ts",
      "web/app/page.ts",
    ]);

    {
      const db = openDatabaseAt(dbPath);
      try {
        const insert = db.prepare(
          "INSERT INTO workspace_roots (id, project_id, path, owner_persona, label) VALUES (?, ?, ?, ?, ?)",
        );
        insert.run(BACKEND_ID, projectId, join(root, "backend"), "be", "backend");
        insert.run(WEB_ID, projectId, join(root, "web"), "fe", "web");
      } finally {
        db.close();
      }
    }
    const rootDirs = [
      { rootId: null, dir: root },
      { rootId: BACKEND_ID, dir: join(root, "backend") },
      { rootId: WEB_ID, dir: join(root, "web") },
    ];

    // Legacy parent-root duplicates are reported stale once sub-roots own them.
    expect(checkGraphFreshness(dbPath, projectId, rootDirs, { ttlMs: 0 }).stale).toBe(true);

    // Micro reindex drops a legacy duplicate and ignores parent-root candidates in sub-roots.
    await writeFile(join(root, "web", "app", "extra.ts"), "export const extra = 1;\n");
    const micro = await microReindexModifiedFiles(dbPath, projectId, rootDirs, [
      "backend/src/api.ts",
      "web/app/extra.ts",
    ]);
    expect(micro.applied).toBe(true);
    expect(readPaths().map((r) => r.path)).toEqual(["scripts/build.ts", "web/app/page.ts"]);

    const res = await indexProjectGraph(dbPath, projectId, root);
    expect(res.files).toBe(4);
    expect(readPaths()).toEqual([
      { path: "@backend/src/api.ts", root_id: BACKEND_ID },
      { path: "@web/app/extra.ts", root_id: WEB_ID },
      { path: "@web/app/page.ts", root_id: WEB_ID },
      { path: "scripts/build.ts", root_id: null },
    ]);
    expect(checkGraphFreshness(dbPath, projectId, rootDirs, { ttlMs: 0 })).toEqual({
      stale: false,
      checked_files: 4,
    });

    // Git porcelain candidates inside a sub-root surface only under that root's prefix.
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "backend", "src", "fresh.ts"), "export const fresh = 1;\n");
    const gitFresh = checkGraphFreshness(dbPath, projectId, rootDirs, { ttlMs: 0 });
    expect(gitFresh.stale).toBe(true);
    expect(gitFresh.modified_files).toEqual(["@backend/src/fresh.ts"]);
  });
});
