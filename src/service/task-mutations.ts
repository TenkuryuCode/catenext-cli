import { existsSync } from "node:fs";
import { MCP_TOOLS, type McpCrudToolName, type McpToolOutput } from "@catenext/shared";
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
import { updateEpic } from "./epic.js";
import { advance, endLease, returnClaim } from "./lease.js";
import { cancelTask, setTaskDependencies, updateTask } from "./task-crud.js";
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
      out = await ctx.store.taskTransaction(
        projectId,
        repo,
        parsed.task_id,
        (task, dirty, db, afterSave) => {
          assertHeldTask(task, repo, parsed.lease_id);
          const handoff = parsed.handoff_summary;
          if (task.branch && task.branch.name !== handoff.git_branch) {
            fail("branch_mismatch", `Kirim handoff dari branch "${task.branch.name}".`);
          }
          const iso = new Date(Date.now()).toISOString();
          const rawRun = readRun(db, projectId, task.epicId);
          const run = rawRun?.status === "CLOSED" ? undefined : rawRun;
          if (run) {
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
          const fromStatus = task.status;
          const actor = task.lease?.alias ?? task.persona ?? ctx.caller;
          advance(task, "complete");
          task.handoff = handoff;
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
          } satisfies McpToolOutput<"complete_handoff">;
        },
      );
      break;
    }
  }
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}
