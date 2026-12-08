import { randomUUID } from "node:crypto";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  DEFAULT_ISOLATION_MAX_WORKTREES,
  EPIC_BRANCH_PREFIX,
  MCP_TOOLS,
  type McpToolOutput,
  resolveInplaceEpicBranch,
  resolveIsolationMode,
} from "@catenext/shared";
import { isMissingFile } from "../core/config.js";
import { unlinkWithRetry } from "../core/fs-retry.js";
import { isWithin, samePath } from "../core/paths.js";
import { assertConsistentProject, ensureProjectSeedDefaults } from "../db/consistency.js";
import { loadProject } from "../db/project-codec.js";
import { localCommit } from "../epic-run/git.js";
import {
  EPIC_CREATION_GUARD,
  ensureInplaceEpicBranch,
  epicReservationReason,
  lockEpicReservation,
  ownsEpicReservation,
  unlockEpicReservation,
} from "../worktrees/epic.js";
import { gitDir, resolveDefaultBaseRef, runGit } from "../worktrees/git-parsers.js";
import {
  assertCleanCheckout,
  assertGitVersion,
  createClaimWorktree,
  type EpicMarkerFile,
  ensureEpicWorktree,
  readGitWorktreeRegistrations,
  readManagedCheckout,
  runSetup,
  switchToBranch,
  switchToNewTaskBranch,
  WorktreeError,
} from "../worktrees/index.js";
import {
  assertEpicClaimWorktree,
  assertInplaceNoWorktree,
  type EpicClaimPlan,
  type PreparedEpicClaim,
  planEpicClaim,
  planInplaceEpicBranch,
  sameEpicClaimPlan,
} from "./claim.js";
import { withClaimBaseWarning } from "./claim-base-check.js";
import { fail, type Parsed, type ServiceContext } from "./types.js";

type ClaimOut = McpToolOutput<"claim_task">;
type ClaimInput = Parsed<"claim_task">;
type Run = (
  input: unknown,
  beforeClaim?: () => Promise<void>,
  epic?: PreparedEpicClaim,
) => Promise<ClaimOut>;

function claimState(
  ctx: ServiceContext,
  project: ReturnType<typeof loadProject>,
  db: Parameters<typeof loadProject>[0],
) {
  return {
    config: ctx.config,
    db,
    now: Date.now(),
    project,
    repo: ctx.config.repo_name,
    tasks: new Map(project.tasks.map((task) => [task.id, task])),
  };
}

async function epicInventory(ctx: ServiceContext) {
  const [primary, ...linked] = await readGitWorktreeRegistrations(ctx.repoRoot);
  if (!primary || !samePath(primary.path, ctx.repoRoot)) {
    fail("worktree_create_failed", "Epic claims require config in the primary checkout.");
  }
  const managed = await Promise.all(
    linked.map(async (tree) => {
      const checkout = await readManagedCheckout(tree.path);
      const marker = checkout?.marker;
      return marker &&
        "kind" in marker &&
        marker.project_id === ctx.config.project_id &&
        marker.repo === ctx.config.repo_name &&
        samePath(checkout.primary, primary.path)
        ? { tree, marker }
        : undefined;
    }),
  );
  return { primary, linked, managed: managed.filter((entry) => entry !== undefined) };
}

async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissingFile(error)) return true;
    throw error;
  }
}

async function newEpicPath(
  root: string,
  requested: string | undefined,
  epicId: string,
  paths: string[],
) {
  const path = resolve(
    root,
    requested ?? join(dirname(root), `${basename(root)}-catenext-epic-${epicId}`),
  );
  const parent = await realpath(dirname(path)).catch(() => {
    throw new WorktreeError("Parent folder of the epic worktree path must exist.");
  });
  const target = join(parent, basename(path));
  if (paths.some((existing) => isWithin(target, existing) || isWithin(existing, target))) {
    throw new WorktreeError("Epic checkout must be outside registered worktrees.");
  }
  for (let dir = parent; ; dir = dirname(dir)) {
    if (!(await missing(join(dir, ".git")))) {
      throw new WorktreeError("Epic checkout must be outside other Git checkouts.");
    }
    if (dir === dirname(dir)) break;
  }
  return target;
}

/** True when `requested` (resolved from root) is a direct child of the primary's parent folder. */
async function siblingOfRepo(root: string, requested: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const [parent, repoParent] = await Promise.all([
    real(dirname(resolve(root, requested))),
    real(dirname(root)),
  ]);
  return samePath(parent, repoParent);
}

// Separate from SQLite: setup can run for minutes. Git's lock also protects against prune.
// Never infer a stale reservation from a missing lease: setup runs before the lease commit.

async function claimEpic(
  ctx: ServiceContext,
  input: ClaimInput,
  plan: EpicClaimPlan,
  beforeClaim: (() => Promise<void>) | undefined,
  run: Run,
): Promise<ClaimOut> {
  const root = ctx.repoRoot;
  await assertGitVersion(root);
  const session_id = input.worktree?.session_id ?? randomUUID();
  const branch = plan.branch;
  const cap = ctx.config.isolation?.max_worktrees ?? DEFAULT_ISOLATION_MAX_WORKTREES;
  let locked: string | undefined;
  let marker: EpicMarkerFile | undefined;
  const common = await gitDir(root, "--git-common-dir");
  const reason = epicReservationReason("claim");
  try {
    // Serializes cap/discovery and creating new reservations with the state writers. Do not
    // hold this lock during branch setup. The repo guard also survives an interrupted create.
    const checkout = await ctx.store.inspect(
      async (db) => {
        const project = loadProject(db, ctx.config.project_id);
        assertConsistentProject(project);
        ensureProjectSeedDefaults(project);
        const state = claimState(ctx, project, db);
        if (!sameEpicClaimPlan(plan, planEpicClaim(state, input))) {
          fail("worktree_changed", "Epic task reservation changed before checkout setup.");
        }
        const creationGuard = join(common, EPIC_CREATION_GUARD);
        // A process can die while Git is still writing the checkout. Fail closed until a human
        // inspects that reservation; do not reclaim the guard based on lease or PID alone.
        await writeFile(creationGuard, `${process.pid}\n`, { flag: "wx", mode: 0o600 }).catch(
          (error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") {
              fail(
                "epic_busy",
                "Epic checkout creation guard already exists. Inspect it before retrying.",
              );
            }
            throw error;
          },
        );
        try {
          const inventory = await epicInventory(ctx);
          const matches = inventory.managed.filter(({ marker }) => marker.epic_id === plan.epicId);
          if (matches.length > 1) fail("epic_busy", "Multiple managed checkouts match this epic.");
          const existing = matches[0];
          if (existing?.tree.locked) fail("epic_busy", "Epic checkout is locked.");
          if (
            existing?.tree.branch &&
            !existing.tree.branch.startsWith(`${EPIC_BRANCH_PREFIX}${plan.epicId}/`)
          ) {
            fail("checkout_dirty", "Epic checkout HEAD is outside its branch namespace.");
          }
          if (!existing && inventory.managed.length >= cap) {
            fail("epic_worktree_limit", `Epic worktree limit reached (${cap}).`);
          }
          const requested = input.worktree?.worktree_path;
          // F4: a caller-chosen epic path must sit next to the primary checkout.
          if (requested && !(await siblingOfRepo(root, requested))) {
            throw new WorktreeError(
              "Epic worktree_path must be a direct child of the repository's parent folder.",
            );
          }
          const path =
            existing?.tree.path ??
            (await newEpicPath(
              root,
              requested ?? plan.reservedPath,
              plan.epicId,
              [inventory.primary, ...inventory.linked].map(({ path }) => path),
            ));
          if (
            path.length > 1000 ||
            isWithin(path, root) ||
            isWithin(root, path) ||
            (requested && !samePath(resolve(root, requested), path)) ||
            (plan.reservedPath && !samePath(plan.reservedPath, path))
          ) {
            fail("worktree_changed", "Epic checkout path does not match its reservation.");
          }
          // F2: the marker (or, on first claim, the resolved default branch) is authoritative;
          // a caller base_branch may only restate it.
          const baseBranch =
            existing?.marker.base_branch ??
            (await resolveDefaultBaseRef(runGit, root, inventory.primary.branch))?.ref.replace(
              /^refs\/heads\//,
              "",
            );
          if (!baseBranch) throw new WorktreeError("Could not resolve a local base branch.");
          if (input.worktree?.base_branch && baseBranch !== input.worktree.base_branch) {
            fail(
              "worktree_changed",
              existing
                ? "Epic checkout base branch does not match its marker."
                : "Epic base branch must be the repository default branch.",
            );
          }
          assertEpicClaimWorktree(state, input.task_id, {
            session_id,
            branch,
            worktree_path: path,
          });
          // Revisions clear integrated_commit on the task; the committed approval event survives.
          const evidence = !existing
            ? db
                .prepare(`
            SELECT json_extract(e.detail_json, '$.integrated_commit.sha') AS sha
            FROM task_events e JOIN tasks t ON t.project_id = e.project_id AND t.id = e.task_id
            WHERE e.project_id = ? AND t.epic_id = ? AND e.event = 'approve'
              AND CASE WHEN json_valid(e.detail_json) THEN json_extract(e.detail_json, '$.integrated_commit.branch') END = ?
            ORDER BY e.id DESC LIMIT 1
          `)
                .get(ctx.config.project_id, plan.epicId, plan.integrationBranch)
            : undefined;
          const ensured = await ensureEpicWorktree(root, {
            config: ctx.config,
            epicId: plan.epicId,
            baseBranch,
            path,
            claimLockReason: reason,
            ...(typeof evidence?.sha === "string" ? { retainedIntegrationSha: evidence.sha } : {}),
          });
          if (!ensured.created) {
            await lockEpicReservation(root, ensured.path, reason);
          }
          locked = ensured.path;
          marker = ensured.marker;
          return { ...ensured, integrationSha: localCommit(root, ensured.integrationBranch) };
        } finally {
          await unlinkWithRetry(creationGuard);
        }
      },
      { lock: true },
    );
    if (!checkout) fail("not_found", "No existing project state for epic claim.");
    const { path, integrationBranch, integrationSha, created } = checkout;
    let taskSha: string;
    const existingTaskSha = await runGit(root, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ]).then(
      (out) => out.trim(),
      (error: unknown) => {
        if ((error as { code?: unknown }).code === 1) return undefined;
        throw error;
      },
    );
    if (plan.reserved || existingTaskSha === integrationSha) {
      // A failed claim may have left an unchanged branch. Never reuse an unreserved branch
      // that contains work or move its ref to make it match integration.
      taskSha = await switchToBranch(path, { branch, fromBranch: checkout.branch });
      if (!plan.reserved && taskSha !== integrationSha) {
        fail("worktree_changed", "Unreserved task branch changed during checkout.");
      }
    } else {
      taskSha = await switchToNewTaskBranch(path, {
        taskBranch: branch,
        integrationBranch,
        fromBranch: checkout.branch,
        integrationSha,
      });
    }
    const setup = await runSetup(path, {
      setup: ctx.config.setup,
      cache: ctx.config.cache,
      verify: ctx.config.verify,
    });
    const base_branch = checkout.marker.base_branch;
    const prepared: PreparedEpicClaim = {
      plan,
      worktree: {
        path,
        branch,
        base_branch,
        session_id,
        created,
        kind: "epic",
        epic_id: plan.epicId,
        integration_branch: integrationBranch,
        setup,
      },
    };
    return await run(
      {
        ...input,
        create_worktree: undefined,
        worktree: { branch, session_id, base_branch, worktree_path: path },
      },
      async () => {
        await beforeClaim?.();
        const inventory = await epicInventory(ctx);
        const matches = inventory.managed.filter(({ marker }) => marker.epic_id === plan.epicId);
        const entry = matches[0];
        if (
          matches.length !== 1 ||
          !entry?.tree.locked ||
          !samePath(entry.tree.path, path) ||
          JSON.stringify(entry.marker) !== JSON.stringify(checkout.marker) ||
          !(await ownsEpicReservation(path, common, reason))
        ) {
          fail("worktree_changed", "Epic checkout reservation changed during setup.");
        }
        if (inventory.managed.length > cap)
          fail("epic_worktree_limit", `Epic worktree limit exceeded (${cap}).`);
        await assertCleanCheckout(path, branch);
        if (localCommit(root, integrationBranch) !== integrationSha) {
          fail("integration_moved", "Integration branch moved during checkout setup.");
        }
        if (localCommit(root, branch) !== taskSha) {
          fail("worktree_changed", "Task branch moved during checkout setup.");
        }
      },
      prepared,
    );
  } catch (error) {
    if (error instanceof WorktreeError) fail("worktree_create_failed", error.message);
    throw error;
  } finally {
    if (locked && marker) {
      const checkout = await readManagedCheckout(locked);
      if (
        checkout &&
        samePath(checkout.primary, root) &&
        JSON.stringify(checkout.marker) === JSON.stringify(marker)
      ) {
        // Claim may already be committed. Never hide its lease token behind an unlock error.
        // A failed unlock remains fail-closed and requires manual inspection.
        await unlockEpicReservation(root, locked, common, reason);
      }
    }
  }
}

/**
 * Worktree-aware wrapper around the claim transaction (MCP and CLI share it).
 * - `inplace` mode: plain sequential claim on the root checkout's current branch; refuses worktree flags.
 * - `epic` mode: service-managed shared epic worktree.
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
  if (!parsed.success) return run(input, beforeClaim);
  const wt = parsed.data.worktree;
  const mode = parsed.data.isolation ?? resolveIsolationMode(ctx.config);
  if (mode === "inplace") {
    assertInplaceNoWorktree(mode, parsed.data);
    if (resolveInplaceEpicBranch(ctx.config)) {
      const plan = await ctx.store.read(ctx.config.project_id, (project, db) =>
        planInplaceEpicBranch(claimState(ctx, project, db), parsed.data),
      );
      if (plan) {
        return run(parsed.data, async () => {
          await beforeClaim?.();
          await ensureInplaceEpicBranch(ctx.repoRoot, plan.epicId);
        });
      }
    }
    return run(parsed.data, beforeClaim);
  }
  if (mode === "epic" || parsed.data.create_worktree) {
    const plan = await ctx.store.read(ctx.config.project_id, (project, db) =>
      planEpicClaim(claimState(ctx, project, db), parsed.data),
    );
    if (plan) return claimEpic(ctx, parsed.data, plan, beforeClaim, run);
  }
  if (!wt) return run(parsed.data, beforeClaim);
  if (wt.branch.startsWith(EPIC_BRANCH_PREFIX)) {
    fail("reserved_branch", "Epic task branches require service-managed epic checkout setup.");
  }
  if (!parsed.data.create_worktree) {
    const worktreePath = wt.worktree_path;
    if (!worktreePath) return run(parsed.data, beforeClaim);
    const out = await run(parsed.data, async () => {
      await beforeClaim?.();
      const checkout = await readManagedCheckout(resolve(ctx.repoRoot, worktreePath));
      if (checkout && "kind" in checkout.marker) {
        fail("reserved_branch", "Task-mode claims cannot attach to an epic checkout.");
      }
    });
    return withClaimBaseWarning(
      {
        ...out,
        worktree: {
          path: worktreePath,
          branch: wt.branch,
          ...(wt.base_branch ? { base_branch: wt.base_branch } : {}),
          session_id: wt.session_id,
          created: false,
        },
      },
      worktreePath,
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
