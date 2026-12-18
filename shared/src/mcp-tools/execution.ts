import { z } from "zod";
import { AgentAliasSchema, IdSchema, RoleSchema } from "../common.js";
import { HandoffSummarySchema, handoffVerifyEvidenceIssue } from "../handoff.js";
import { BlockerCategorySchema, TaskStatusSchema } from "../task.js";

// --- manage_task (orchestrator) ---------------------------------------------

/**
 * Orchestrator lifecycle actions via MCP `manage_task` (approvals stay human CLI-only).
 * Subagents never touch Catenext: the orchestrator marks `start` when it delegates, then
 * `record` (handoff -> NEEDS_REVIEW), `block`, or `reset` from the subagent's report.
 */
export const MANAGE_TASK_AGENT_ACTIONS = [
  "request_revision",
  "assign",
  "return_to_draft",
  "unblock",
  "start",
  "record",
  "block",
  "reset",
] as const;

export const MANAGE_TASK_ACTIONS = [
  ...MANAGE_TASK_AGENT_ACTIONS,
  "approve_plan",
  "approve",
] as const;

function validateManageTaskInput(
  v: {
    action: string;
    feedback?: string;
    agent_alias?: string | null;
    role?: string | null;
    handoff_summary?: z.output<typeof HandoffSummarySchema>;
    category?: string;
    reason?: string;
  },
  ctx: z.RefinementCtx,
): void {
  if (v.action === "request_revision" && !v.feedback) {
    ctx.addIssue({
      code: "custom",
      path: ["feedback"],
      message: "request_revision butuh feedback: apa yang harus diperbaiki.",
    });
  }
  if (v.action === "assign" && v.agent_alias === undefined && v.role === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["agent_alias"],
      message: "assign butuh agent_alias atau role.",
    });
  }
  if (v.action === "record") {
    if (!v.handoff_summary) {
      ctx.addIssue({
        code: "custom",
        path: ["handoff_summary"],
        message: "record needs handoff_summary from the subagent report.",
      });
    } else {
      const issue = handoffVerifyEvidenceIssue(v.handoff_summary.verification_command);
      if (issue) {
        ctx.addIssue({
          code: "custom",
          path: ["handoff_summary", "verification_command"],
          message: issue,
        });
      }
    }
  }
  if (v.action === "block" && (!v.category || !v.reason)) {
    ctx.addIssue({
      code: "custom",
      path: ["reason"],
      message: "block needs category and reason.",
    });
  }
}

export const ManageTaskInput = z
  .object({
    action: z.enum(MANAGE_TASK_ACTIONS),
    task_id: IdSchema,
    /** Wajib untuk request_revision: apa yang harus diperbaiki (feedback manusia/orchestrator). */
    feedback: z.string().trim().min(5).max(2000).optional(),
    /** Persona penanggung jawab baru. null = lepas persona (task diambil berdasarkan role). */
    agent_alias: AgentAliasSchema.nullable().optional(),
    /** Role task tanpa persona tertentu. Diabaikan bila agent_alias diisi (role ikut persona). */
    role: RoleSchema.nullable().optional(),
    /** record: handoff from the subagent report (branch, commit, files, verify evidence, notes). */
    handoff_summary: HandoffSummarySchema.optional(),
    /** block: blocker category and specific reason. */
    category: BlockerCategorySchema.optional(),
    reason: z.string().trim().min(10).max(1000).optional(),
  })
  .superRefine(validateManageTaskInput);

/** MCP tools/list schema: hide human-only approve actions from agent-visible enums. */
export const ManageTaskAgentInput = z
  .object({
    action: z.enum(MANAGE_TASK_AGENT_ACTIONS),
    task_id: IdSchema,
    feedback: z.string().trim().min(5).max(2000).optional(),
    agent_alias: AgentAliasSchema.nullable().optional(),
    role: RoleSchema.nullable().optional(),
    /** record: handoff from the subagent report (branch, commit, files, verify evidence, notes). */
    handoff_summary: HandoffSummarySchema.optional(),
    /** block: blocker category and specific reason. */
    category: BlockerCategorySchema.optional(),
    reason: z.string().trim().min(10).max(1000).optional(),
  })
  .superRefine(validateManageTaskInput);

export const ManageTaskOutput = z.object({
  task_id: IdSchema,
  status: TaskStatusSchema,
  persona: AgentAliasSchema.nullable(),
  role: RoleSchema.nullable(),
  revision_count: z.number().int().min(0),
  stale_task_ids: z.array(IdSchema),
  unlocked_task_ids: z.array(IdSchema).optional(),
  epic_completed: z.boolean().optional(),
  epic_id: IdSchema.optional(),
  next_steps: z.array(z.string()).optional(),
  cleanup_warning: z.string().optional(),
  /** record: non-blocking warnings (e.g. files outside scope_files). */
  warnings: z.array(z.string()).optional(),
});
