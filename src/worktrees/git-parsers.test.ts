import { describe, expect, it } from "vitest";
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
