import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitTemplate, type GitTemplate } from "../test-helpers/git-template.js";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function createWorktreeTestHarness() {
  const tempDirs: string[] = [];
  let template: GitTemplate | null = null;

  return {
    async setupAll() {
      template = await createGitTemplate({
        files: {
          ".gitignore": ".catenext/\n",
          "shared.ts": "export const a = 1;\n",
          "other.ts": "export const b = 2;\n",
        },
        commitMessage: "init",
      });
    },
    async teardownEach() {
      for (const path of tempDirs.splice(0)) {
        await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    async teardownAll() {
      if (template) {
        await template.cleanup();
        template = null;
      }
    },
    trackDir(dir: string) {
      tempDirs.push(dir);
    },
    async initGitRepo(): Promise<{ dir: string; root: string }> {
      if (!template) {
        throw new Error("createWorktreeTestHarness.setupAll() must be called in beforeAll.");
      }
      const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-wt-status-")));
      tempDirs.push(dir);
      const root = join(dir, "primary");
      await template.cloneTo(root);
      return { dir, root };
    },
  };
}
