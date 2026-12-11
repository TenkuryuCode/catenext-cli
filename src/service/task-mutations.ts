import { existsSync } from "node:fs";
import {
  MCP_TOOLS,
  type McpCrudToolName,
  type McpToolOutput,
  resolveIsolationMode,
} from "@catenext/shared";
import { isWithin, samePath } from "../core/paths.js";
import { loadProject } from "../db/project-codec.js";
import { insertTaskEvents } from "../db/task-events.js";
import { fullSha, localCommit } from "../epic-run/git.js";
import {
  assertRunHealthy,
  readRun,
  runBranch,
  runTaskChanges,
  saveRun,
} from "../epic-run/index.js";
import { offlineReview } from "../review/workflow.js";
import {
  epicReservationReason,
  lockEpicReservation,
  ownsEpicReservation,
  parkEpicCheckout,
  unlockEpicReservation,
} from "../worktrees/epic.js";
import { gitDir } from "../worktrees/git-parsers.js";
import { readManagedCheckout } from "../worktrees/index.js";
import { updateEpic } from "./epic.js";
import { advance, endLease, epicLeaseCheckout, returnClaim } from "./lease.js";
import { cancelTask, setTaskDependencies, updateTask } from "./task-crud.js";
import { collectInplaceHandoffScopeWarnings, enrichHandoffWithSymbolDiff } from "./tasks.js";
import {
  assertHeldTask,
  ensurePrivateStateFile,
  fail,
  LocalServiceError,
  projectPersonaId,
  type ServiceContext,
  type SingleTaskMutationToolName,
} from "./types.js";

export async function callCrudTool(
  ctx: ServiceContext,
  name: McpCrudToolName,
  input: unknown,
): Promise<unknown> {
  switch (name) {
    case "update_task": {
      const { task_id, ...patch } = MCP_TOOLS.update_task.input.parse(input);
      const task = await updateTask(ctx, task_id, patch);
      return {
        task_id: task.id,
        title: task.title,
        status: task.status,
        target_repo: task.target,
        role: task.role,
        persona: task.persona,
        persona_id:
          task.persona === null ? null : projectPersonaId(ctx.config.project_id, task.persona),
        position: task.position,
        requires_approval: task.requiresApproval,
        is_stale: task.stale,
      } satisfies McpToolOutput<"update_task">;
    }
    case "update_epic": {
      const { epic_id, ...patch } = MCP_TOOLS.update_epic.input.parse(input);
      return {
        epic: await updateEpic(ctx, epic_id, patch),
      } satisfies McpToolOutput<"update_epic">;
    }
    case "set_dependencies": {
      const { task_id, ...patch } = MCP_TOOLS.set_dependencies.input.parse(input);
      return setTaskDependencies(ctx, task_id, patch);
    }
    case "cancel_task": {
      const { task_id } = MCP_TOOLS.cancel_task.input.parse(input);
      return cancelTask(ctx, task_id);
    }
  }
}

export async function callSingleTaskMutation(
  ctx: ServiceContext,
  name: SingleTaskMutationToolName,
  input: unknown,
): Promise<unknown> {
  const repo = ctx.config.repo_name;
  const projectId = ctx.config.project_id;
  const existed = existsSync(ctx.stateFile);
  let out: unknown;
  switch (name) {
    case "release_task": {
      const parsed = MCP_TOOLS.release_task.input.parse(input);
      out = await ctx.store.taskTransaction(
        projectId,
        repo,
        parsed.task_id,
        (task, dirty, _db, afterSave) => {
          assertHeldTask(task, repo, parsed.lease_id);
          const fromStatus = task.status;
          const actor = task.lease?.alias ?? task.persona ?? ctx.caller;
          const status = returnClaim(task);
          const iso = new Date(Date.now()).toISOString();
          dirty();
          afterSave((txDb) => {
            insertTaskEvents(txDb, projectId, [
              {
                task_id: task.id,
                event: "release",
                actor,
                detail: { from: fromStatus, to: status, repo },
                created_at: iso,
              },
            ]);
          });
          return { status, task_id: task.id } satisfies McpToolOutput<"release_task">;
        },
      );
      break;
    }
    case "report_blocker": {
      const parsed = MCP_TOOLS.report_blocker.input.parse(input);
      out = await ctx.store.taskTransaction(
        projectId,
        repo,
        parsed.task_id,
        (task, dirty, _db, afterSave) => {
          assertHeldTask(task, repo, parsed.lease_id);
          const fromStatus = task.status;
          const actor = task.lease?.alias ?? task.persona ?? ctx.caller;
          advance(task, "report_blocker");
          task.blocker = { category: parsed.category, reason: parsed.reason };
          endLease(task);
          const iso = new Date(Date.now()).toISOString();
          dirty();
          afterSave((txDb) => {
            insertTaskEvents(txDb, projectId, [
              {
                task_id: task.id,
                event: "blocker",
                actor,
                note: `[${parsed.category}] ${parsed.reason}`,
                detail: {
                  from: fromStatus,
                  to: task.status,
                  category: parsed.category,
                  reason: parsed.reason,
                },
                created_at: iso,
              },
            ]);
          });
          return {
            status: "BLOCKED",
            task_id: task.id,
          } satisfies McpToolOutput<"report_blocker">;
        },
      );
      break;
    }
    case "complete_handoff": {
      const parsed = MCP_TOOLS.complete_handoff.input.parse(input);
      let reservation: { path: string; common: string; reason: string } | undefined;
      let switchAttempted = false;
      let committed = false;
      try {
        out = await ctx.store.taskTransaction(
          projectId,
          repo,
          parsed.task_id,
          async (task, dirty, db, afterSave) => {
            assertHeldTask(task, repo, parsed.lease_id);
            const handoff = parsed.handoff_summary;
            if (task.branch && task.branch.name !== handoff.git_branch) {
              fail("branch_mismatch", `Kirim handoff dari branch "${task.branch.name}".`);
            }
            const epic = epicLeaseCheckout(task, repo);
            const iso = new Date(Date.now()).toISOString();
            const rawRun = readRun(db, projectId, task.epicId);
            const run = rawRun?.status === "CLOSED" ? undefined : rawRun;
            if (run) {
              if (epic)
                fail("run_active", "Cannot park an epic checkout during an active epic run.");
              const project = loadProject(db, projectId);
              assertRunHealthy(run, project, db, projectId);
              if (
                handoff.pull_request ||
                !fullSha.test(handoff.last_commit_hash) ||
                localCommit(ctx.repoRoot, runBranch(task.epicId, task.id)) !==
                  handoff.last_commit_hash
              ) {
                fail(
                  "run_handoff",
                  "Run handoff needs the current local branch tip (full SHA), without PR metadata.",
                );
              }
              try {
                runTaskChanges(ctx.repoRoot, run, project, task, handoff.last_commit_hash);
              } catch (error) {
                if (
                  !(error instanceof LocalServiceError) ||
                  !["run_scope", "run_risk"].includes(error.code)
                ) {
                  throw error;
                }
                run.status = "PAUSED";
                run.reason = error.message;
                delete run.ready_head;
                afterSave((txDb) => {
                  saveRun(txDb, projectId, run);
                });
              }
            }
            if (epic) {
              const { path, branch, integrationBranch } = epic;
              const root = ctx.repoRoot;
              const checkout = await readManagedCheckout(path);
              const marker = checkout?.marker;
              if (
                !marker ||
                !("kind" in marker) ||
                marker.project_id !== projectId ||
                marker.repo !== repo ||
                marker.epic_id !== task.epicId ||
                marker.integration_branch !== integrationBranch ||
                !samePath(checkout.primary, root) ||
                isWithin(path, root) ||
                isWithin(root, path)
              ) {
                fail("worktree_changed", "Epic checkout marker does not match the lease.");
              }
              const common = await gitDir(root, "--git-common-dir");
              const reason = epicReservationReason("handoff");
              // File lock in taskTransaction serializes ownership through Git and DB commit.
              // release_stale and release_task use the same state lock, and claim also takes
              // this Git reservation before switching outside its short state-lock section.
              await lockEpicReservation(root, path, reason);
              reservation = { path, common, reason };
              await parkEpicCheckout(path, {
                taskBranch: branch,
                handoffSha: handoff.last_commit_hash,
                integrationBranch,
                beforeSwitch: async () => {
                  if (!(await ownsEpicReservation(path, common, reason))) {
                    fail("worktree_changed", "Epic checkout reservation changed before parking.");
                  }
                  switchAttempted = true;
                },
              });
              if (!(await ownsEpicReservation(path, common, reason))) {
                fail("worktree_changed", "Epic checkout reservation changed while parking.");
              }
            }
            const scopeWarnings =
              resolveIsolationMode(ctx.config) === "inplace" && !task.lease?.worktree
                ? await collectInplaceHandoffScopeWarnings(ctx.repoRoot, task.scope_files, handoff)
                : [];
            const enrichedHandoff = await enrichHandoffWithSymbolDiff(ctx.repoRoot, handoff);
            const fromStatus = task.status;
            const actor = task.lease?.alias ?? task.persona ?? ctx.caller;
            advance(task, "complete");
            task.handoff = enrichedHandoff;
            if (handoff.pull_request) {
              task.review = {
                ref: handoff.pull_request,
                repo,
                author: task.lease?.alias ?? null,
                updatedAt: iso,
                approvedLocally: false,
              };
            } else {
              delete task.review;
            }
            endLease(task);
            dirty();
            afterSave((txDb) => {
              insertTaskEvents(txDb, projectId, [
                {
                  task_id: task.id,
                  event: "handoff",
                  actor,
                  note: handoff.notes_for_next_agent,
                  detail: {
                    from: fromStatus,
                    to: task.status,
                    git_branch: handoff.git_branch,
                    last_commit_hash: handoff.last_commit_hash,
                    files_count: handoff.files_modified.length,
                    ...(handoff.pull_request?.url ? { pr_url: handoff.pull_request.url } : {}),
                  },
                  created_at: iso,
                },
              ]);
            });
            return {
              task_id: task.id,
              status: "NEEDS_REVIEW",
              unlocked_task_ids: [],
              next_step_hint: `Handoff dicatat. Task hilir menunggu approve lokal.${handoff.pull_request ? ` ${offlineReview}` : ""}`,
              ...(scopeWarnings.length > 0 ? { warnings: scopeWarnings } : {}),
            } satisfies McpToolOutput<"complete_handoff">;
          },
        );
        committed = true;
      } finally {
        // If Git may have switched but state did not commit, retain the guard. An expired
        // holder can release the lease, but neither claim nor handoff may reclaim that tree
        // until a human inspects the mismatch. Do not roll back refs or checkout contents.
        if (reservation && (committed || !switchAttempted)) {
          const { path, common, reason } = reservation;
          await unlockEpicReservation(ctx.repoRoot, path, common, reason);
        }
      }
      break;
    }
  }
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}
