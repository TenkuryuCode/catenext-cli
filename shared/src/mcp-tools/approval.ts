import { z } from "zod";
import { IdSchema } from "../common.js";

// --- request_approval (orchestrator, opt-in chat approval via MCP elicitation) ---

export const APPROVAL_DECISIONS = ["approve", "revise", "skip"] as const;
export const ApprovalDecisionSchema = z.enum(APPROVAL_DECISIONS);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const RequestApprovalInput = z.object({
  task_id: IdSchema.optional(),
  all: z.boolean().default(false),
});

export const ApprovalCardOutcomeSchema = z.object({
  task_id: IdSchema,
  action: z.enum(["approve_plan", "approve"]),
  status: z.enum([
    "approved",
    "revised",
    "skipped",
    "declined",
    "cancelled",
    "snapshot_changed",
    "elicitation_timeout",
    "elicitation_failed",
  ]),
  new_status: z.string().optional(),
  revision_count: z.number().int().optional(),
  unlocked_task_ids: z.array(IdSchema).optional(),
  epic_completed: z.boolean().optional(),
  epic_id: IdSchema.optional(),
  next_steps: z.array(z.string()).optional(),
  stale_task_ids: z.array(IdSchema).optional(),
  fallback_hint: z.string().optional(),
  message: z.string().optional(),
  /** Milliseconds between elicitation/create and the client response (declined/cancelled only). */
  response_ms: z.number().int().nonnegative().optional(),
});

export type ApprovalCardOutcome = z.infer<typeof ApprovalCardOutcomeSchema>;

export const RequestApprovalOutput = z.object({
  status: z.string(),
  task_id: IdSchema.optional(),
  new_status: z.string().optional(),
  fallback_hint: z.string().optional(),
  results: z.array(ApprovalCardOutcomeSchema),
  approved: z.number().int().nonnegative(),
  revised: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
