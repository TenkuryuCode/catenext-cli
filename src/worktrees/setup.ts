import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import {
  type CacheConfig,
  type ConfigArgv,
  DEFAULT_SETUP_TIMEOUT_S,
  DEFAULT_VERIFY_MAX_WORKERS,
  type SetupConfig,
  type VerifyConfig,
  type WorktreeSetupResult,
  WorktreeSetupResultSchema,
} from "@catenext/shared";
import { z } from "zod";
import { requireBin } from "../core/bin-resolve.js";
import { isMissingFile } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { gitDir } from "./git-parsers.js";

/**
 * Dependency setup for epic worktrees (adr-isolation-per-epic): install only when the lockfile
 * sha256 (or install argv) differs from `<git admin dir>/catenext-setup.json`.
 * execFile shell:false, absolute binary from PATH (never the checkout), allowlisted env.
 * Never symlinks dependency dirs.
 */

const exec = promisify(execFile);
const STATE_FILE = "catenext-setup.json";
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;

export interface DetectedInstall {
  /** Lockfile relative to the worktree root. */
  lockfile: string;
  argv: string[];
}

type Detector = {
  lockfile: string;
  argv: (root: string) => Promise<string[]>;
};

async function isFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

/** Yarn berry lockfiles start with a `__metadata:` block; `.yarnrc.yml` also implies berry. */
async function yarnArgv(root: string): Promise<string[]> {
  if (await isFile(join(root, ".yarnrc.yml"))) return ["yarn", "install", "--immutable"];
  try {
    const head = (await readFile(join(root, "yarn.lock"), "utf8")).slice(0, 4096);
    if (/^__metadata:/m.test(head)) return ["yarn", "install", "--immutable"];
  } catch {
    // Fall through to classic.
  }
  return ["yarn", "install", "--frozen-lockfile"];
}

const fixed = (argv: string[]) => async () => argv;

/** Priority order: first lockfile found wins. */
const DETECTORS: readonly Detector[] = [
  { lockfile: "pnpm-lock.yaml", argv: fixed(["pnpm", "install", "--frozen-lockfile"]) },
  { lockfile: "package-lock.json", argv: fixed(["npm", "ci"]) },
  { lockfile: "yarn.lock", argv: yarnArgv },
  { lockfile: "bun.lock", argv: fixed(["bun", "install", "--frozen-lockfile"]) },
  { lockfile: "bun.lockb", argv: fixed(["bun", "install", "--frozen-lockfile"]) },
  { lockfile: "uv.lock", argv: fixed(["uv", "sync", "--frozen"]) },
  { lockfile: "poetry.lock", argv: fixed(["poetry", "install"]) },
  { lockfile: "Gemfile.lock", argv: fixed(["bundle", "install"]) },
  { lockfile: "composer.lock", argv: fixed(["composer", "install"]) },
  { lockfile: "go.sum", argv: fixed(["go", "mod", "download"]) },
];

/** First detected lockfile at the worktree root (null when none). */
export async function detectLockfile(root: string): Promise<Detector | null> {
  for (const detector of DETECTORS) {
    if (await isFile(join(root, detector.lockfile))) return detector;
  }
  return null;
}

/**
 * Resolve install argv: `false` ⇒ null; argv ⇒ as configured (lockfile still detected for the
 * hash); `auto` ⇒ by lockfile, null when none.
 */
export async function detectInstallArgv(
  root: string,
  install: SetupConfig["install"] = "auto",
): Promise<{ lockfile: string | null; argv: string[] } | null> {
  if (install === false) return null;
  const detector = await detectLockfile(root);
  if (Array.isArray(install)) return { lockfile: detector?.lockfile ?? null, argv: [...install] };
  if (!detector) return null;
  return { lockfile: detector.lockfile, argv: await detector.argv(root) };
}

export async function hashLockfile(root: string, lockfile: string): Promise<string> {
  const file = join(root, lockfile);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > MAX_LOCKFILE_BYTES) {
    throw new LocalServiceError("setup_failed", "Lockfile is not a regular file or too large.", {
      lockfile,
    });
  }
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

const SetupStateSchema = z.strictObject({
  lockfile: z.string().nullable(),
  hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  argv: z.array(z.string()),
});
type SetupState = z.output<typeof SetupStateSchema>;

async function readState(file: string): Promise<SetupState | null> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const parsed = SetupStateSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function writeState(file: string, state: SetupState) {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
  await rename(temp, file);
}

/**
 * Inherited env names forwarded to installers/verify (case-insensitive). Everything else in the
 * service env (API keys, tokens, cloud creds, GIT_*) is dropped: install scripts and verify
 * commands run code from unapproved task branches.
 */
const INHERITED_ENV_ALLOW = [
  /^PATH$/i,
  /^HOME$/i,
  /^USER$/i,
  /^LOGNAME$/i,
  /^SHELL$/i,
  /^LANG$/i,
  /^LANGUAGE$/i,
  /^LC_[A-Z_]+$/i,
  /^TZ$/i,
  /^TERM$/i,
  /^TMPDIR$/i,
  /^TMP$/i,
  /^TEMP$/i,
  /^CATENEXT_[A-Z0-9_]+$/i,
  // Non-secret proxy bypass and CA bundle paths (HTTP(S)_PROXY is excluded: URLs may embed credentials).
  /^NO_PROXY$/i,
  /^NODE_EXTRA_CA_CERTS$/i,
  /^SSL_CERT_FILE$/i,
  /^SSL_CERT_DIR$/i,
  // Windows process essentials (no secrets): program lookup, profile dirs, system root.
  /^PATHEXT$/i,
  /^SYSTEMROOT$/i,
  /^SYSTEMDRIVE$/i,
  /^WINDIR$/i,
  /^COMSPEC$/i,
  /^USERPROFILE$/i,
  /^APPDATA$/i,
  /^LOCALAPPDATA$/i,
  /^PROGRAMDATA$/i,
  /^PROGRAMFILES$/i,
  /^PROGRAMFILES\(X86\)$/i,
];

/** Secret-shaped names are never forwarded, even when allowlisted or set in cache.env. */
const SECRET_ENV =
  /(^|_)(KEY|KEYS)$|_KEY_|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|COOKIE|SESSION/i;

export function isForwardableEnvName(name: string, inherited = true): boolean {
  if (SECRET_ENV.test(name) || /^GIT_/i.test(name)) return false;
  return !inherited || INHERITED_ENV_ALLOW.some((pattern) => pattern.test(name));
}

/** Allowlisted inherited env + cache.env + CATENEXT_VERIFY_MAX_WORKERS (never GIT_* or secrets). */
export function setupEnv(
  cache?: Pick<CacheConfig, "env">,
  verify?: Pick<VerifyConfig, "max_workers">,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && isForwardableEnvName(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(cache?.env ?? {})) {
    if (isForwardableEnvName(key, false)) env[key] = value;
  }
  env.CATENEXT_VERIFY_MAX_WORKERS = String(verify?.max_workers ?? DEFAULT_VERIFY_MAX_WORKERS);
  return env;
}

export interface RunSetupOptions {
  setup?: Partial<Pick<SetupConfig, "install" | "timeout_s">>;
  cache?: Pick<CacheConfig, "env">;
  verify?: Pick<VerifyConfig, "max_workers">;
  /** Override git admin dir holding `catenext-setup.json` (default: worktree's absolute git dir). */
  adminDir?: string;
}

/** Absolute program path: configured absolute path as-is, else PATH lookup excluding the checkout. */
function resolveProgram(root: string, program: string, env: NodeJS.ProcessEnv): string {
  if (isAbsolute(program)) return program;
  try {
    return requireBin(program, { cwd: root, env, exclude: [root] });
  } catch {
    throw new LocalServiceError("setup_failed", `Install program not found on PATH: ${program}`, {
      program,
    });
  }
}

const DEPENDENCY_DIRS = ["node_modules", "vendor"] as const;
const WORKSPACE_PARENTS = ["apps", "packages"] as const;

async function checkDependencyDirNotSymlink(root: string, candidate: string): Promise<void> {
  try {
    const stat = await lstat(candidate);
    if (stat.isSymbolicLink()) {
      const rel = relative(root, candidate).replace(/\\/g, "/");
      throw new LocalServiceError(
        "setup_failed",
        `Dependency directory "${rel}" in worktree is a symlink, which breaks tests and module resolution. Remove the symlink (\`rm ${rel}\`) and re-run setup so dependencies are installed directly inside the worktree.`,
        { path: rel, kind: "symlink_dependency_dir" },
      );
    }
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
}

/**
 * Reject symlinked dependency directories (`node_modules`, `vendor`) at the worktree root or
 * first-level workspace packages so tests never resolve modules across worktree boundaries.
 */
export async function assertNoSymlinkedDependencyDirs(root: string): Promise<void> {
  for (const dir of DEPENDENCY_DIRS) {
    await checkDependencyDirNotSymlink(root, join(root, dir));
  }
  for (const parent of WORKSPACE_PARENTS) {
    const parentPath = join(root, parent);
    try {
      const parentStat = await lstat(parentPath);
      if (!parentStat.isDirectory()) continue;
      const entries = await readdir(parentPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        for (const dir of DEPENDENCY_DIRS) {
          await checkDependencyDirNotSymlink(root, join(parentPath, entry.name, dir));
        }
      }
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
  }
}

/**
 * Run dependency install in `root` when the lockfile hash (or argv) changed since the last
 * successful run. Failure ⇒ `setup_failed`; state is written only after success.
 */
export async function runSetup(
  root: string,
  options: RunSetupOptions = {},
): Promise<WorktreeSetupResult> {
  await assertNoSymlinkedDependencyDirs(root);
  const detected = await detectInstallArgv(root, options.setup?.install ?? "auto");
  if (!detected) {
    const lock = await detectLockfile(root);
    return WorktreeSetupResultSchema.parse({
      ran: false,
      lockfile: lock?.lockfile ?? null,
      hash: lock ? await hashLockfile(root, lock.lockfile) : null,
    });
  }
  const hash = detected.lockfile ? await hashLockfile(root, detected.lockfile) : null;
  const admin = options.adminDir ?? (await gitDir(root, "--absolute-git-dir"));
  const stateFile = join(admin, STATE_FILE);
  const previous = await readState(stateFile);
  const result = { lockfile: detected.lockfile, hash };
  if (
    previous &&
    previous.hash === hash &&
    previous.lockfile === detected.lockfile &&
    JSON.stringify(previous.argv) === JSON.stringify(detected.argv)
  ) {
    return WorktreeSetupResultSchema.parse({ ran: false, ...result });
  }

  const env = setupEnv(options.cache, options.verify);
  const [program, ...args] = detected.argv as ConfigArgv;
  const binary = resolveProgram(root, program as string, env);
  const timeoutS = options.setup?.timeout_s ?? DEFAULT_SETUP_TIMEOUT_S;
  try {
    const child = exec(binary, args, {
      cwd: root,
      env,
      shell: false,
      encoding: "utf8",
      timeout: timeoutS * 1000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    child.child.stdin?.end();
    await child;
  } catch (error) {
    const failed = error as { code?: unknown; killed?: boolean; signal?: unknown };
    throw new LocalServiceError(
      "setup_failed",
      failed.killed
        ? `Dependency setup timed out after ${timeoutS}s.`
        : "Dependency setup failed; run the install command in the worktree to inspect.",
      {
        argv: detected.argv,
        lockfile: detected.lockfile,
        exit_code: typeof failed.code === "number" ? failed.code : null,
      },
    );
  }
  await writeState(stateFile, { lockfile: detected.lockfile, hash, argv: detected.argv });
  return WorktreeSetupResultSchema.parse({ ran: true, ...result });
}
