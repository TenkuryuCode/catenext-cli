import type { ClaimWarning, McpToolOutput } from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import { integrationTipStatus } from "../worktrees/epic.js";
import { resolveDefaultBaseRef, runGit } from "../worktrees/git-parsers.js";
import { assertNoSymlinkedDependencyDirs } from "../worktrees/setup.js";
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

export type EpicPreflightTrap =
  | "base_branch"
  | "dependency_symlink"
  | "handoff_head_mismatch"
  | "manual_fast_forward"
  | "stale_flag";

export interface EpicPreflightIssue {
  trap: EpicPreflightTrap;
  message: string;
  fix: string;
}

export interface EpicPreflightOptions {
  root: string;
  worktreePath: string;
  baseBranch?: string;
  expectedBaseBranch?: string;
  taskBranch?: string;
  handoffSha?: string;
  integrationBranch?: string;
  expectedIntegrationSha?: string;
  taskStale?: boolean;
  taskId?: string;
  staleCliFlags?: string[];
  runner?: GitRunner;
}

/**
 * Run epic-mode pre-flight checks before claim, handoff, or approve:
 * base branch validity, non-symlinked dependency dirs, handoff SHA == claimed HEAD,
 * integration without manual fast-forward, and stale task/CLI flags.
 */
export async function checkEpicPreflight(
  options: EpicPreflightOptions,
): Promise<EpicPreflightIssue[]> {
  const issues: EpicPreflightIssue[] = [];
  const run: GitRunner = options.runner ?? ((cwd, args) => runGit(cwd, args));

  if (
    options.expectedBaseBranch &&
    options.baseBranch &&
    options.expectedBaseBranch !== options.baseBranch
  ) {
    issues.push({
      trap: "base_branch",
      message: `Epic base branch mismatch: expected "${options.expectedBaseBranch}", got "${options.baseBranch}".`,
      fix: `Use base branch "${options.expectedBaseBranch}" or clean up the epic worktree before switching base.`,
    });
  } else if (options.baseBranch) {
    try {
      await run(options.root, [
        "rev-parse",
        "--verify",
        `refs/heads/${options.baseBranch}^{commit}`,
      ]);
    } catch {
      issues.push({
        trap: "base_branch",
        message: `Base branch "${options.baseBranch}" does not exist locally.`,
        fix: `Fetch or create it (e.g. \`git fetch origin ${options.baseBranch}:${options.baseBranch}\`) or pass a valid local --base branch.`,
      });
    }
  }

  const baseWarning = await checkClaimBase(options.worktreePath, { runner: run });
  if (baseWarning) {
    issues.push({
      trap: "base_branch",
      message: baseWarning.message,
      fix: `Rebase or merge "${baseWarning.default_branch}" into the epic branch before continuing.`,
    });
  }

  try {
    await assertNoSymlinkedDependencyDirs(options.worktreePath);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    issues.push({
      trap: "dependency_symlink",
      message: msg,
      fix: "Remove the symlinked dependency directory and re-run setup so dependencies are installed directly inside the worktree.",
    });
  }

  if (options.taskBranch && options.handoffSha !== undefined) {
    try {
      const head = (
        await run(options.worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"])
      ).trim();
      const tip = (
        await run(options.root, [
          "rev-parse",
          "--verify",
          `refs/heads/${options.taskBranch}^{commit}`,
        ])
      ).trim();
      if (
        !SHA.test(options.handoffSha) ||
        head !== options.handoffSha ||
        tip !== options.handoffSha
      ) {
        const shortHandoff = SHA.test(options.handoffSha)
          ? options.handoffSha.slice(0, 8)
          : String(options.handoffSha || "<empty>");
        issues.push({
          trap: "handoff_head_mismatch",
          message: `Handoff SHA (${shortHandoff}) does not match checkout HEAD (${head.slice(0, 8)}) and claimed branch ${options.taskBranch} tip (${tip.slice(0, 8)}).`,
          fix: `Commit your changes on ${options.taskBranch} and re-run handoff with ${head}.`,
        });
      }
    } catch {
      issues.push({
        trap: "handoff_head_mismatch",
        message: `Could not verify HEAD or branch tip for "${options.taskBranch}".`,
        fix: `Ensure "${options.taskBranch}" is checked out in the worktree and has at least one commit.`,
      });
    }
  }

  if (options.integrationBranch && options.expectedIntegrationSha) {
    try {
      const i0 = (
        await run(options.root, [
          "rev-parse",
          "--verify",
          `refs/heads/${options.integrationBranch}^{commit}`,
        ])
      ).trim();
      if (
        (await integrationTipStatus(
          options.root,
          i0,
          options.expectedIntegrationSha,
          options.handoffSha,
        )) === "moved"
      ) {
        const manualFf = options.handoffSha !== undefined && i0 === options.handoffSha;
        issues.push({
          trap: "manual_fast_forward",
          message: manualFf
            ? `Integration branch ${options.integrationBranch} was manually fast-forwarded to ${i0.slice(0, 8)} instead of using Catenext merge integration.`
            : `Integration branch ${options.integrationBranch} moved to ${i0.slice(0, 8)} (expected ${options.expectedIntegrationSha.slice(0, 8)}).`,
          fix: `Restore \`refs/heads/${options.integrationBranch}\` to ${options.expectedIntegrationSha} with \`git update-ref refs/heads/${options.integrationBranch} ${options.expectedIntegrationSha}\` and re-run approval.`,
        });
      }
    } catch {
      issues.push({
        trap: "manual_fast_forward",
        message: `Integration branch "${options.integrationBranch}" could not be verified.`,
        fix: `Inspect \`git show-ref\` and ensure "${options.integrationBranch}" exists.`,
      });
    }
  }

  if (options.taskStale) {
    const id = options.taskId ?? "<task_id>";
    issues.push({
      trap: "stale_flag",
      message: `Task ${id} has a stale flag (stale=true).`,
      fix: `Review the task and clear the stale flag with \`catenext task update ${id} --clear-stale\`.`,
    });
  }

  if (options.staleCliFlags && options.staleCliFlags.length > 0) {
    issues.push({
      trap: "stale_flag",
      message: `Stale or unsupported CLI flags in epic mode: ${options.staleCliFlags.join(", ")}.`,
      fix: `Remove ${options.staleCliFlags.join(", ")} in epic mode (use \`--isolation task\` only if manual worktrees are intended).`,
    });
  }

  return issues;
}
