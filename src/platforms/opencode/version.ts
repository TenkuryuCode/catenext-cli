import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { promisify } from "node:util";
import { resolveBin } from "../../core/bin-resolve.js";

const EXEC = promisify(execFile);

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Env override: skips the probe (`1` or `2`, or a full version such as `2.0.1`). */
export const OPENCODE_VERSION_ENV = "CATENEXT_OPENCODE_VERSION";

/**
 * Installed OpenCode version (e.g. `1.19.6`): `CATENEXT_OPENCODE_VERSION` when set, else
 * `opencode --version`. `undefined` when the binary is missing, lives inside the repo, times out,
 * or prints no version. Never throws: callers fall back to the V1 frontmatter.
 */
export async function detectInstalledOpenCodeVersion(
  root: string,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<string | undefined> {
  const override = (opts.env ?? process.env)[OPENCODE_VERSION_ENV]?.trim();
  if (override) return override;
  try {
    const env = opts.env ?? process.env;
    const bin = resolveBin("opencode", { cwd: root, exclude: [root], env, noCache: true });
    if (!bin) return undefined;
    const repoRoot = await realpath(root);
    if (isInside(repoRoot, await realpath(bin))) return undefined;
    const { stdout } = await EXEC(bin, ["--version"], {
      cwd: root,
      timeout: opts.timeoutMs ?? 3000,
      shell: false,
      windowsHide: true,
      env,
    });
    return /v?(\d+\.\d+(?:\.\d+)?)/.exec(String(stdout))?.[1];
  } catch {
    return undefined;
  }
}
