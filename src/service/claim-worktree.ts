import { MCP_TOOLS, type McpToolOutput } from "@catenext/shared";
import { createClaimWorktree, WorktreeError } from "../worktrees/index.js";
import { withClaimBaseWarning } from "./claim-base-check.js";
import { fail, type ServiceContext } from "./types.js";

type ClaimOut = McpToolOutput<"claim_task">;
type Run = (input: unknown, beforeClaim?: () => Promise<void>) => Promise<ClaimOut>;

/**
 * Worktree-aware wrapper around the claim transaction (MCP and CLI share it).
 * - `create_worktree: true`: create a managed checkout + branch (same helper as
 *   `claim --create-worktree`), claim it, then write the local marker.
 * - otherwise: attach as before (the caller made the checkout) and echo it back.
 * Either way the response reports `worktree` so the caller knows where to `cd`.
 * Worktree leases never count against the single non-worktree lease slot (see claim.ts).
 */
export async function claimWithWorktree(
  ctx: ServiceContext,
  input: unknown,
  beforeClaim: (() => Promise<void>) | undefined,
  run: Run,
): Promise<ClaimOut> {
  const parsed = MCP_TOOLS.claim_task.input.safeParse(input);
  const wt = parsed.success ? parsed.data.worktree : undefined;
  if (!parsed.success || !wt) return run(input, beforeClaim);
  if (!parsed.data.create_worktree) {
    if (!wt.worktree_path) return run(parsed.data, beforeClaim);
    const out = await run(parsed.data, beforeClaim);
    return withClaimBaseWarning(
      {
        ...out,
        worktree: {
          path: wt.worktree_path,
          branch: wt.branch,
          ...(wt.base_branch ? { base_branch: wt.base_branch } : {}),
          session_id: wt.session_id,
          created: false,
        },
      },
      wt.worktree_path,
    );
  }
  let checkout: Awaited<ReturnType<typeof createClaimWorktree>>;
  try {
    checkout = await createClaimWorktree(
      ctx.repoRoot,
      ctx.repoRoot,
      ctx.config,
      parsed.data.task_id,
      wt.session_id,
      { branch: wt.branch, base: wt.base_branch, path: wt.worktree_path },
    );
  } catch (error) {
    if (error instanceof WorktreeError) fail("worktree_create_failed", error.message);
    throw error;
  }
  const { branch, base_branch, worktree_path, session_id } = checkout.marker;
  const attached = { session_id, branch, base_branch, worktree_path };
  const mark = () =>
    checkout.mark().then(
      () => true,
      () => false,
    );
  let out: ClaimOut;
  try {
    out = await run(
      { ...parsed.data, create_worktree: undefined, worktree: attached },
      async () => {
        await checkout.validate();
        await beforeClaim?.();
      },
    );
  } catch (error) {
    // Keep the checkout (it may hold work); mark it so prune does not treat it as orphaned.
    await mark();
    if (error instanceof WorktreeError) fail("worktree_changed", error.message);
    throw error;
  }
  await mark();
  return withClaimBaseWarning(
    {
      ...out,
      worktree: { path: worktree_path, branch, base_branch, session_id, created: true },
    },
    worktree_path,
  );
}
