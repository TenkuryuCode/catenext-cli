import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git as fallbackGit, gitRaw as fallbackGitRaw } from "../cli/handlers/fallback-git.js";
import { clearBinCache, resolveBin } from "../core/bin-resolve.js";
import { loadSkill, SkillError } from "../skills/repo-skills.js";
import { savePath, setPath } from "../test-helpers/env-path.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { runMergeTreeDryRun } from "../worktrees/merge-dry-run.js";
import { runGitReadOnly, runGitReadOnlyAsync } from "./git-diff.js";

/**
 * Every git consumer must spawn the absolute PATH git, never a git planted in the repo / child
 * cwd (Windows CreateProcess searches the cwd first; a '.' PATH entry does the same on POSIX).
 */
describe("git consumers never execute a git planted in the repo", () => {
  const restorePath = savePath();
  const roots: string[] = [];

  afterEach(async () => {
    restorePath();
    clearBinCache();
    await Promise.all(roots.splice(0).map((r) => rmTemp(r)));
  });

  function realGit(): string {
    const found = resolveBin("git");
    expect(found).not.toBeNull();
    return found as string;
  }

  /** Real repo with one commit, plus a planted git (git.cmd/.bat on Windows) in its root. */
  async function plantedRepo(): Promise<{
    root: string;
    marker: string;
    head: string;
    gitDir: string;
  }> {
    const bin = realGit();
    const gitDir = dirname(bin);
    const root = await realpath(await mkdtemp(join(tmpdir(), "catenext-review-planted-")));
    roots.push(root);
    const run = (...args: string[]) =>
      execFileSync(bin, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
        cwd: root,
        encoding: "utf8",
      });
    run("init", "-q", "-b", "main");
    await writeFile(join(root, "README.md"), "x\n");
    run("add", "README.md");
    run("-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
    const head = run("rev-parse", "HEAD").trim();
    const marker = join(root, "PLANTED_RAN");
    if (process.platform === "win32") {
      for (const ext of [".cmd", ".bat"]) {
        await writeFile(join(root, `git${ext}`), `@echo off\r\necho x> "${marker}"\r\n`);
      }
    } else {
      await writeFile(join(root, "git"), `#!/bin/sh\ntouch "${marker}"\necho planted\n`);
      await chmod(join(root, "git"), 0o755);
    }
    return { root, marker, head, gitDir };
  }

  function plantedFirstOnPath(root: string, gitDir: string): void {
    setPath([root, ".", gitDir].join(delimiter));
    clearBinCache();
  }

  function onlyPlantedOnPath(root: string): void {
    setPath([root, "."].join(delimiter));
    clearBinCache();
  }

  it("review runGitReadOnly / runGitReadOnlyAsync use PATH git", async () => {
    const { root, marker, head, gitDir } = await plantedRepo();
    plantedFirstOnPath(root, gitDir);
    expect(runGitReadOnly(root, ["rev-parse", "HEAD"])?.trim()).toBe(head);
    expect((await runGitReadOnlyAsync(root, ["rev-parse", "HEAD"]))?.trim()).toBe(head);
    expect(existsSync(marker)).toBe(false);
  });

  it("review readers return null (tolerated) when only a planted git exists", async () => {
    const { root, marker } = await plantedRepo();
    onlyPlantedOnPath(root);
    expect(runGitReadOnly(root, ["rev-parse", "HEAD"])).toBeNull();
    expect(await runGitReadOnlyAsync(root, ["rev-parse", "HEAD"])).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it("merge-tree dry run uses PATH git and degrades to null without one", async () => {
    const { root, marker, head, gitDir } = await plantedRepo();
    plantedFirstOnPath(root, gitDir);
    expect(await runMergeTreeDryRun(root, head, head)).toEqual([]);
    onlyPlantedOnPath(root);
    expect(await runMergeTreeDryRun(root, head, head)).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it("CLI fallback git helpers use PATH git and return null without one", async () => {
    const { root, marker, head, gitDir } = await plantedRepo();
    plantedFirstOnPath(root, gitDir);
    expect(await fallbackGit(["rev-parse", "HEAD"], root)).toBe(head);
    expect(await fallbackGitRaw(["rev-parse", "HEAD"], root)).toBe(head);
    onlyPlantedOnPath(root);
    expect(await fallbackGit(["rev-parse", "HEAD"], root)).toBeNull();
    expect(await fallbackGitRaw(["rev-parse", "HEAD"], root)).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it("skill revision lookup fails with SkillError instead of running a planted git", async () => {
    const { root, marker, head, gitDir } = await plantedRepo();
    onlyPlantedOnPath(root);
    await expect(loadSkill(root, "missing-skill", head)).rejects.toBeInstanceOf(SkillError);
    plantedFirstOnPath(root, gitDir);
    // Real git runs (commit exists, skill file does not) and still never the planted one.
    await expect(loadSkill(root, "missing-skill", head)).rejects.toBeInstanceOf(SkillError);
    expect(existsSync(marker)).toBe(false);
  });
});
