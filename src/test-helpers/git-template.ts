import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTemp } from "./rm-temp.js";

export interface GitTemplateOptions {
  /** Initial branch name (default: "main"). */
  defaultBranch?: string;
  /** Initial files to commit into the template repo. */
  files?: Record<string, string>;
  /** Initial commit message (default: "init"). */
  commitMessage?: string;
  /** Optional git env; default is process.env isolated from user/system git config. */
  env?: NodeJS.ProcessEnv;
}

export interface GitTemplate {
  /** Path to the pre-seeded template directory. */
  dir: string;
  /** Copy the pre-seeded git repo into `targetDir` (creating parent dirs if needed). */
  cloneTo: (targetDir: string) => Promise<void>;
  /** Remove the template directory. */
  cleanup: () => Promise<void>;
}

/**
 * Create a pre-seeded git repository once (e.g. in `beforeAll`) and copy it
 * per test via `cp(..., { recursive: true })` to avoid repeated `git init`/`commit` spawns.
 */
export async function createGitTemplate(options: GitTemplateOptions = {}): Promise<GitTemplate> {
  const {
    defaultBranch = "main",
    files = { "README.md": "hello\n" },
    commitMessage = "init",
  } = options;

  const dir = await mkdtemp(join(tmpdir(), "catenext-git-tpl-"));
  // Empty global config lives outside `dir` so it is not copied into clones.
  const configDir = await mkdtemp(join(tmpdir(), "catenext-git-cfg-"));
  const gitConfig = join(configDir, "gitconfig");
  await writeFile(gitConfig, "");
  const env = options.env ?? {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "ignore" });

  git(["init", "-b", defaultBranch]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "core.autocrlf", "false"]);

  const hasFiles = Object.keys(files).length > 0;
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content, "utf8");
  }

  if (hasFiles) {
    git(["add", "."]);
    git(["commit", "-m", commitMessage]);
  } else {
    git(["commit", "--allow-empty", "-m", commitMessage]);
  }

  return {
    dir,
    cloneTo: async (targetDir: string) => {
      await cp(dir, targetDir, { recursive: true });
    },
    cleanup: async () => {
      await rmTemp(dir, configDir);
    },
  };
}
