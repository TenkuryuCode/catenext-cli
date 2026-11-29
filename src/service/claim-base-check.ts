import type { ClaimWarning, McpToolOutput } from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import { resolveDefaultBaseRef, runGit } from "../worktrees/git-parsers.js";
import type { GitRunner } from "../worktrees/types.js";

type ClaimOut = McpToolOutput<"claim_task">;

export const CLAIM_BASE_CHECK_TIMEOUT_MS = 1000;
export const CLAIM_BASE_CHECK_TIMEOUT_WIN32_MS = 2500;

const SHA = /^[0-9a-f]{7,64}$/;

function defaultTimeout(): number {
  return process.platform === "win32"
    ? CLAIM_BASE_CHECK_TIMEOUT_WIN32_MS
    : CLAIM_BASE_CHECK_TIMEOUT_MS;
}

/**
 * Best-effort check run after the claim committed: is the worktree HEAD behind the
 * local default branch (e.g. an isolation worktree cut from an older origin/main)?
 * Never throws; any failure or timeout yields `undefined` (no warning).
 */
export async function checkClaimBase(
  worktreePath: string,
  options: { runner?: GitRunner; timeoutMs?: number } = {},
): Promise<ClaimWarning | undefined> {
  const timeoutMs = options.timeoutMs ?? defaultTimeout();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timedOut = new Promise<undefined>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  const run: GitRunner = options.runner ?? ((cwd, args) => runGit(cwd, args, controller.signal));
  try {
    return await Promise.race([inspectBase(run, worktreePath), timedOut]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function inspectBase(
  run: GitRunner,
  worktreePath: string,
): Promise<ClaimWarning | undefined> {
  try {
    const base = await resolveDefaultBaseRef(run, worktreePath, null);
    // Only local branches count: a remote-only default is not the "local default".
    if (!base || !base.ref.startsWith("refs/heads/")) return undefined;
    const counts = (
      await run(worktreePath, ["rev-list", "--left-right", "--count", `${base.ref}...HEAD`])
    )
      .trim()
      .split(/\s+/);
    const behind = Number(counts[0]);
    const ahead = Number(counts[1]);
    if (counts.length !== 2 || !Number.isInteger(behind) || !Number.isInteger(ahead)) {
      return undefined;
    }
    if (behind <= 0 || ahead < 0) return undefined;
    const mergeBase = (await run(worktreePath, ["merge-base", base.ref, "HEAD"])).trim();
    const head = (await run(worktreePath, ["rev-parse", "--verify", "HEAD"])).trim();
    if (!SHA.test(mergeBase) || !SHA.test(head)) return undefined;
    const name = scrubText(base.ref.slice("refs/heads/".length));
    const message = `Base worktree tertinggal ${behind} commit dari ${name} lokal (ahead ${ahead}, merge-base ${mergeBase.slice(0, 8)}). Pertimbangkan rebase/merge ${name} sebelum bekerja.`;
    return {
      code: "worktree_base_behind_default",
      message: scrubText(message).slice(0, 240),
      default_branch: name,
      default_commit: base.commit,
      merge_base: mergeBase,
      head,
      behind,
      ahead,
    };
  } catch {
    return undefined;
  }
}

/** Append the base-check warning to a claim response (no-op when there is none). */
export async function withClaimBaseWarning(
  out: ClaimOut,
  worktreePath: string,
  options?: { runner?: GitRunner; timeoutMs?: number },
): Promise<ClaimOut> {
  const warning = await checkClaimBase(worktreePath, options);
  if (!warning) return out;
  return {
    ...out,
    warnings: [...out.warnings, warning.message],
    warning_details: [...(out.warning_details ?? []), warning].slice(0, 5),
  };
}
