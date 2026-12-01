import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { cleanGitEnv, customMergeDrivers, git, runGit, SAFE_GIT_ARGS } from "./git-parsers.js";
import {
  parseGitDiffNameOnly,
  parseGitStatusPorcelain,
  parseMergeTreeConflicts,
  parseWorktreeListPorcelain,
} from "./index.js";

describe("parseWorktreeListPorcelain", () => {
  it("parses -z output with spaced, newline and non-ASCII paths", () => {
    const H1 = "1".repeat(40);
    const H2 = "2".repeat(40);
    const raw = [
      "worktree C:/Users/Jo Doe/My Repo",
      `HEAD ${H1}`,
      "branch refs/heads/main",
      "",
      "worktree /tmp/line\nbreak/Ünï côdé",
      `HEAD ${H2}`,
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
      "",
    ].join("\0");
    expect(parseWorktreeListPorcelain(raw)).toEqual([
      { path: "C:/Users/Jo Doe/My Repo", head: H1, branch: "main", bare: false, prunable: false },
      { path: "/tmp/line\nbreak/Ünï côdé", head: H2, branch: null, bare: false, prunable: true },
    ]);
  });

  it("parses normal, detached, bare, and prunable stanzas", () => {
    const parsed = parseWorktreeListPorcelain(
      [
        "worktree /repo/main",
        "HEAD 1111111111111111111111111111111111111111",
        "branch refs/heads/main",
        "",
        "worktree /repo/detached",
        "HEAD 2222222222222222222222222222222222222222",
        "detached",
        "",
        "worktree /repo/missing",
        "HEAD 3333333333333333333333333333333333333333",
        "branch refs/heads/feat/gone",
        "prunable gitdir file points to non-existent location",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      {
        path: "/repo/main",
        head: "1111111111111111111111111111111111111111",
        branch: "main",
        bare: false,
        prunable: false,
      },
      {
        path: "/repo/detached",
        head: "2222222222222222222222222222222222222222",
        branch: null,
        bare: false,
        prunable: false,
      },
      {
        path: "/repo/missing",
        head: "3333333333333333333333333333333333333333",
        branch: "feat/gone",
        bare: false,
        prunable: true,
      },
    ]);
  });
});

describe("parseGitStatusPorcelain", () => {
  it("parses NUL-delimited porcelain entries including renames and untracked files", () => {
    const raw =
      " M apps/cli/src/index.ts\0R  apps/cli/src/new.ts\0apps/cli/src/old.ts\0?? untracked.txt\0";
    expect(parseGitStatusPorcelain(raw)).toEqual([
      "apps/cli/src/index.ts",
      "apps/cli/src/new.ts",
      "untracked.txt",
    ]);
  });

  it("parses newline-delimited porcelain entries fallback", () => {
    const raw = " M src/a.ts\nR  src/old.ts -> src/new.ts\n?? src/c.ts\n";
    expect(parseGitStatusPorcelain(raw)).toEqual(["src/a.ts", "src/new.ts", "src/c.ts"]);
  });
});

describe("parseGitDiffNameOnly", () => {
  it("parses NUL-delimited and newline-delimited diff paths with deduplication", () => {
    expect(parseGitDiffNameOnly("src/a.ts\0src/b.ts\0src/a.ts\0")).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(parseGitDiffNameOnly("src/a.ts\nsrc/c.ts\n")).toEqual(["src/a.ts", "src/c.ts"]);
    expect(parseGitDiffNameOnly("")).toEqual([]);
  });
});

describe("parseMergeTreeConflicts", () => {
  it("parses NUL-delimited and newline-delimited merge-tree conflict output", () => {
    const sha = "a".repeat(40);
    expect(parseMergeTreeConflicts(`${sha}\0src/a.ts\0src/b.ts\0src/a.ts\0`)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(parseMergeTreeConflicts(`${sha}\nsrc/a.ts\nsrc/c.ts\n`)).toEqual([
      "src/a.ts",
      "src/c.ts",
    ]);
    expect(parseMergeTreeConflicts(`${sha}\0`)).toEqual([]);
    expect(parseMergeTreeConflicts("")).toEqual([]);
  });
});

describe("cleanGitEnv", () => {
  it("drops GIT_* case-insensitively", () => {
    process.env.git_dir_case_test = "x";
    process.env.Git_Config_Case_Test = "x";
    try {
      const env = cleanGitEnv();
      expect(Object.keys(env).some((key) => /^GIT_/i.test(key))).toBe(false);
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.git_dir_case_test;
      delete process.env.Git_Config_Case_Test;
    }
  });
});

describe("service git hardening", () => {
  it("disables fsmonitor on every service git call", () => {
    expect(SAFE_GIT_ARGS).toEqual(["--no-optional-locks", "-c", "core.fsmonitor=false"]);
  });

  it.skipIf(process.platform === "win32")(
    "shared git() and runGit never run a repo-configured fsmonitor hook",
    async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-fsmonitor-")));
      try {
        const repo = join(dir, "repo");
        const ran = join(dir, "fsmonitor-ran");
        const hook = join(dir, "hook.sh");
        await writeFile(hook, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 1\n`);
        await chmod(hook, 0o755);
        const raw = (...args: string[]) =>
          execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        raw("init", "-q", "-b", "main", repo);
        await writeFile(join(repo, "a.txt"), "a\n");
        raw("-C", repo, "add", "a.txt");
        raw("-C", repo, "config", "core.fsmonitor", hook);
        // Control: plain Git runs the hook, so the fixture is effective.
        raw("-C", repo, "status", "--porcelain");
        expect(existsSync(ran)).toBe(true);
        await rmTemp(ran);
        await git(repo, "status", "--porcelain");
        await runGit(repo, ["status", "--porcelain"]);
        expect(existsSync(ran)).toBe(false);
      } finally {
        await rmTemp(dir);
      }
    },
  );

  it("lists custom merge drivers; exit 1 means none; other errors propagate", async () => {
    const calls: string[][] = [];
    const found = await customMergeDrivers(async (_cwd, args) => {
      calls.push(args);
      return "merge.evil.driver\0merge.x.driver\0";
    }, "/repo");
    expect(found).toEqual(["merge.evil.driver", "merge.x.driver"]);
    expect(calls[0]).toContain("--get-regexp");
    await expect(
      customMergeDrivers(async () => {
        throw Object.assign(new Error("none"), { code: 1 });
      }, "/repo"),
    ).resolves.toEqual([]);
    await expect(
      customMergeDrivers(async () => {
        throw Object.assign(new Error("bad"), { code: 128 });
      }, "/repo"),
    ).rejects.toThrow("bad");
  });
});
