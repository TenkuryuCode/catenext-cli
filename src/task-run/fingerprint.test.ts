import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGitTemplate, type GitTemplate } from "../test-helpers/git-template.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { computeCodeFingerprint } from "./fingerprint.js";

const TREE = /^[0-9a-f]{40,64}$/;

/** Every path below `dir` with its mtime, mode and content hash. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    const content = stat.isFile()
      ? createHash("sha256").update(readFileSync(path)).digest("hex")
      : "";
    out[name] = `${stat.mtimeMs} ${stat.mode} ${content}`;
  }
  return out;
}

describe("code fingerprint", () => {
  let template: GitTemplate;
  let base: string;
  let repo: string;

  beforeAll(async () => {
    template = await createGitTemplate({
      files: { "a.txt": "one\n", "dir/b.txt": "two\n", ".gitignore": "ignored/\n" },
    });
  });
  afterAll(() => template.cleanup());
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "catenext-fp-test-"));
    repo = join(base, "repo");
    await template.cloneTo(repo);
  });
  afterEach(() => rmTemp(base));

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const write = (path: string, text: string) => writeFileSync(join(repo, path), text);
  const fp = async (dir = repo) => {
    const value = await computeCodeFingerprint(dir);
    expect(value).toMatch(TREE);
    return value;
  };

  it("equals the tree of a clean HEAD, from any directory of the checkout", async () => {
    const tree = git("rev-parse", "HEAD^{tree}").trim();
    expect(await fp()).toBe(tree);
    expect(await fp(join(repo, "dir"))).toBe(tree);
  });

  it("changes with edited, staged, untracked and deleted files, but not with ignored ones", async () => {
    const seen = new Set([await fp()]);
    write("a.txt", "edited\n");
    seen.add(await fp());
    write("new.txt", "new\n");
    const untracked = await fp();
    seen.add(untracked);
    git("add", "new.txt");
    expect(await fp()).toBe(untracked);
    rmSync(join(repo, "dir/b.txt"));
    const deleted = await fp();
    seen.add(deleted);
    expect(seen.size).toBe(4);

    mkdirSync(join(repo, "ignored"));
    write("ignored/x.txt", "x");
    expect(await fp()).toBe(deleted);
  });

  it("keeps its value when the same content is committed", async () => {
    write("a.txt", "edited\n");
    write("new.txt", "new\n");
    const before = await fp();
    git("add", "-A");
    git("commit", "-m", "same content");
    expect(await fp()).toBe(before);
  });

  it("notices a same-size edit that kept the mtime tick of the index", async () => {
    const before = await fp();
    const { mtimeMs } = lstatSync(join(repo, ".git/index"));
    write("a.txt", "two\n");
    utimesSync(join(repo, "a.txt"), mtimeMs / 1000, mtimeMs / 1000);
    expect(await fp()).not.toBe(before);
  });

  it("notices edits hidden by assume-unchanged and skip-worktree", async () => {
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      const before = await fp();
      git("update-index", `--${flag}`, "a.txt");
      expect(await fp()).toBe(before);
      write("a.txt", `hidden by ${flag}\n`);
      expect(await fp()).not.toBe(before);
      git("update-index", `--no-${flag}`, "a.txt");
    }
  });

  it("never writes to the index, object store or working tree", async () => {
    write("a.txt", "edited\n");
    write("new.txt", "new\n");
    git("add", "new.txt");
    write("new.txt", "newer\n");
    const before = snapshot(repo);
    await fp();
    expect(snapshot(repo)).toEqual(before);
  });

  it("leaves out run logs and the state database, even when they are tracked", async () => {
    const before = await fp();
    mkdirSync(join(repo, ".catenext/runs/x"), { recursive: true });
    write(".catenext/runs/x/lint.log", "log");
    write(".catenext/catenext.sqlite", "db");
    expect(await fp()).toBe(before);
    git("add", "-f", ".catenext");
    expect(await fp()).toBe(before);
    write(".catenext/config.yaml", "a: 1\n");
    expect(await fp()).not.toBe(before);
  });

  it.each([".catenext/", ".catenext/runs/", ".catenext/runs"])(
    "works when .gitignore contains %s",
    async (pattern) => {
      write(".gitignore", `${pattern}\n`);
      const before = await fp();
      mkdirSync(join(repo, ".catenext/runs/x"), { recursive: true });
      write(".catenext/runs/x/lint.log", "log");
      write(".catenext/catenext.sqlite", "db");
      expect(await fp()).toBe(before);
      write("new.txt", "new\n");
      const added = await fp();
      expect(added).not.toBe(before);
      git("add", "-f", ".catenext/runs/x/lint.log");
      expect(await fp()).toBe(added);
    },
  );

  it("works without commits and returns null outside Git", async () => {
    const fresh = join(base, "fresh");
    mkdirSync(fresh);
    expect(await computeCodeFingerprint(fresh)).toBeNull();
    execFileSync("git", ["init", "-q", fresh]);
    const empty = await fp(fresh);
    writeFileSync(join(fresh, "x"), "x");
    expect(await fp(fresh)).not.toBe(empty);
  });

  it("returns null when a nested repository has uncommitted work", async () => {
    await template.cloneTo(join(repo, "nested"));
    const clean = await fp();
    writeFileSync(join(repo, "nested/a.txt"), "dirty\n");
    expect(await computeCodeFingerprint(repo)).toBeNull();
    execFileSync("git", ["commit", "-qam", "nested"], { cwd: join(repo, "nested") });
    expect(await fp()).not.toBe(clean);
  });

  it("ignores line endings that core.autocrlf converts, but not other edits", async () => {
    const tree = git("rev-parse", "HEAD^{tree}").trim();
    git("config", "core.autocrlf", "true");
    write("a.txt", "one\r\n");
    write("dir/b.txt", "two\r\n");
    expect(await fp()).toBe(tree);
    write("new.txt", "new\r\n");
    const added = await fp();
    expect(added).not.toBe(tree);
    git("config", "core.autocrlf", "false");
    expect(await fp()).not.toBe(added); // Now the CR bytes are content.
    git("config", "core.autocrlf", "true");
    write("a.txt", "one\r\nmore\r\n");
    expect(await fp()).not.toBe(added);
  });

  // POSIX only: symlinks need a privilege on Windows and Git there has core.filemode=false.
  it.skipIf(process.platform === "win32")("records symlinks and the executable bit", async () => {
    symlinkSync("a.txt", join(repo, "link"));
    const first = await fp();
    rmSync(join(repo, "link"));
    symlinkSync("missing.txt", join(repo, "link"));
    const second = await fp();
    expect(second).not.toBe(first);
    chmodSync(join(repo, "a.txt"), 0o755);
    expect(await fp()).not.toBe(second);
    expect(existsSync(join(repo, "link"))).toBe(false);
  });
});
