import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runGit } from "../core/git-parsers.js";
import { isAutoReindexDisabled } from "./auto-reindex.js";

/** Git events after which the working tree content may have changed. */
export const CATENEXT_GIT_HOOKS = ["post-commit", "post-checkout", "post-merge"] as const;
export type CatenextGitHook = (typeof CATENEXT_GIT_HOOKS)[number];

/** First-lines marker identifying a hook file written by Catenext. */
export const CATENEXT_HOOK_MARKER = "# catenext-managed-hook";
/** Suffix for a pre-existing user hook that the Catenext hook chains to. */
export const CHAINED_HOOK_SUFFIX = ".pre-catenext";
const DEFAULT_HOOK_COMMAND = "catenext";
const MAX_HOOK_READ_BYTES = 256 * 1024;

export function isCatenextGitHook(name: string): name is CatenextGitHook {
  return (CATENEXT_GIT_HOOKS as readonly string[]).includes(name);
}

/**
 * POSIX sh hook (also run by Git for Windows' bundled sh). It runs any chained user hook first and
 * keeps its exit status, then starts the reindex detached in the background with all output
 * discarded, so a missing CLI, a slow index, or a failure can never block or fail the Git command.
 */
export function renderHookScript(hook: CatenextGitHook, command = DEFAULT_HOOK_COMMAND): string {
  const probe = command.trim().split(/\s+/)[0] ?? DEFAULT_HOOK_COMMAND;
  return [
    "#!/bin/sh",
    `${CATENEXT_HOOK_MARKER}: ${hook}`,
    "# Refreshes the Catenext code graph in the background; never blocks or fails Git.",
    "# Remove with: catenext index --uninstall-hooks (restores any chained hook).",
    "catenext_status=0",
    `catenext_prev="$(dirname "$0")/${hook}${CHAINED_HOOK_SUFFIX}"`,
    'if [ -x "$catenext_prev" ]; then',
    '  "$catenext_prev" "$@"',
    "  catenext_status=$?",
    "fi",
    `case "\${CATENEXT_NO_AUTO_REINDEX:-}" in`,
    `  ""|0|[Ff][Aa][Ll][Ss][Ee])`,
    `    if command -v ${probe} >/dev/null 2>&1; then`,
    `      (${command} index --hook ${hook} </dev/null >/dev/null 2>&1 &) >/dev/null 2>&1 || true`,
    "    fi",
    "    ;;",
    "esac",
    "exit $catenext_status",
    "",
  ].join("\n");
}

/** Hooks directory Git actually runs (honours `core.hooksPath`; shared by linked worktrees). */
export async function resolveHooksDir(root: string): Promise<string> {
  const out = (await runGit(root, ["rev-parse", "--git-path", "hooks"])).trim();
  if (!out) throw new Error("git rev-parse --git-path hooks returned nothing");
  return resolve(root, out);
}

async function readHookHead(path: string): Promise<string | null> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > MAX_HOOK_READ_BYTES) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function isManagedHook(content: string | null): boolean {
  return content?.split("\n", 3).some((line) => line.startsWith(CATENEXT_HOOK_MARKER)) ?? false;
}

async function writeHook(path: string, content: string): Promise<void> {
  await writeFile(path, content, { encoding: "utf8", mode: 0o755 });
  await chmod(path, 0o755); // writeFile's mode only applies on create; no-op on Windows.
}

export type HookInstallAction = "installed" | "updated" | "unchanged" | "chained" | "conflict";
export type HookUninstallAction = "removed" | "restored" | "skipped";

export type GitHookInstallResult = {
  hooks_dir: string;
  hooks: Array<{ hook: CatenextGitHook; action: HookInstallAction }>;
};
export type GitHookUninstallResult = {
  hooks_dir: string;
  hooks: Array<{ hook: CatenextGitHook; action: HookUninstallAction }>;
};

/**
 * Install the auto-reindex hooks. An existing user hook is never overwritten: it is moved to
 * `<hook>.pre-catenext` and chained (run first, exit status preserved). If that slot is already
 * taken by something else, the hook is reported as `conflict` and left untouched.
 */
export async function installGitHooks(options: {
  root: string;
  command?: string;
  hooksDir?: string;
}): Promise<GitHookInstallResult> {
  const hooksDir = options.hooksDir ?? (await resolveHooksDir(options.root));
  await mkdir(hooksDir, { recursive: true });
  const hooks: GitHookInstallResult["hooks"] = [];
  for (const hook of CATENEXT_GIT_HOOKS) {
    const path = join(hooksDir, hook);
    const script = renderHookScript(hook, options.command);
    const exists = await pathExists(path);
    if (!exists) {
      await writeHook(path, script);
      hooks.push({ hook, action: "installed" });
      continue;
    }
    const current = await readHookHead(path);
    if (isManagedHook(current)) {
      if (current === script) {
        hooks.push({ hook, action: "unchanged" });
      } else {
        await writeHook(path, script);
        hooks.push({ hook, action: "updated" });
      }
      continue;
    }
    const prev = `${path}${CHAINED_HOOK_SUFFIX}`;
    if (await pathExists(prev)) {
      hooks.push({ hook, action: "conflict" });
      continue;
    }
    await rename(path, prev);
    await writeHook(path, script);
    hooks.push({ hook, action: "chained" });
  }
  return { hooks_dir: hooksDir, hooks };
}

/** Remove Catenext hooks, restoring any chained user hook. Foreign hooks are never touched. */
export async function uninstallGitHooks(options: {
  root: string;
  hooksDir?: string;
}): Promise<GitHookUninstallResult> {
  const hooksDir = options.hooksDir ?? (await resolveHooksDir(options.root));
  const hooks: GitHookUninstallResult["hooks"] = [];
  for (const hook of CATENEXT_GIT_HOOKS) {
    const path = join(hooksDir, hook);
    if (!isManagedHook(await readHookHead(path))) {
      hooks.push({ hook, action: "skipped" });
      continue;
    }
    const prev = `${path}${CHAINED_HOOK_SUFFIX}`;
    if (await pathExists(prev)) {
      await rename(prev, path);
      hooks.push({ hook, action: "restored" });
    } else {
      await unlink(path);
      hooks.push({ hook, action: "removed" });
    }
  }
  return { hooks_dir: hooksDir, hooks };
}

export type HookReindexOutcome =
  | { status: "indexed"; files: number; symbols: number; edges: number }
  | { status: "skipped"; reason: "disabled" | "no_project" | "no_state" }
  | { status: "failed" };

/**
 * Body of `catenext index --hook <event>`: hash-incremental reindex of the project that owns `cwd`.
 * Never throws. Checkouts without their own `.catenext/config.yaml` and state DB (e.g. linked task
 * worktrees) are skipped, so they never rewrite the primary checkout's index from other content.
 */
export async function runHookReindex(
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<HookReindexOutcome> {
  if (isAutoReindexDisabled(options.env)) return { status: "skipped", reason: "disabled" };
  try {
    const { findProjectRoot, readConfig, stateFilePath } = await import("../core/config.js");
    const root = await findProjectRoot(options.cwd ?? process.cwd());
    if (!root) return { status: "skipped", reason: "no_project" };
    const config = await readConfig(root);
    const dbPath = stateFilePath(root, config);
    if (!existsSync(dbPath)) return { status: "skipped", reason: "no_state" };
    const [{ LocalStore }, { indexProjectGraph }] = await Promise.all([
      import("../db/store.js"),
      import("./indexer.js"),
    ]);
    // Background job: wait longer than interactive callers for a concurrent writer.
    const store = new LocalStore(dbPath, { lockTimeoutMs: 60_000 });
    const counts = await store.writeRaw((db) => indexProjectGraph(db, config.project_id, root));
    return { status: "indexed", files: counts.files, symbols: counts.symbols, edges: counts.edges };
  } catch {
    return { status: "failed" };
  }
}
