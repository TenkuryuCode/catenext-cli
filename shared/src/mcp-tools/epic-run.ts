import { z } from "zod";
import { AgentAliasSchema, IdSchema, IsoDateTimeSchema } from "../common.js";
import { CommitShaSchema } from "../review.js";
import { TaskStatusSchema, TaskVerifyCommandSchema } from "../task.js";

// --- epic_run (orchestrator) ------------------------------------------------

export const EPIC_RUN_ACTIONS = ["preview", "start", "resume", "pause", "close"] as const;
export const EpicRunActionSchema = z.enum(EPIC_RUN_ACTIONS);
export type EpicRunAction = z.infer<typeof EpicRunActionSchema>;

const EpicRunSnapshotSchema = z.string().regex(/^[a-f0-9]{64}$/);
const EpicRunReasonSchema = z.string().trim().min(5).max(1000);

export const EpicRunInput = z
  .object({
    epic_id: IdSchema,
    action: EpicRunActionSchema,
    base: z.string().min(1).max(255).optional(),
    check: TaskVerifyCommandSchema.optional(),
    snapshot: EpicRunSnapshotSchema.optional(),
    reason: EpicRunReasonSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.action === "preview" || v.action === "start") {
      if (!v.base) {
        ctx.addIssue({
          code: "custom",
          path: ["base"],
          message: `${v.action} butuh base branch.`,
        });
      }
      if (!v.check) {
        ctx.addIssue({
          code: "custom",
          path: ["check"],
          message: `${v.action} butuh check command.`,
        });
      }
    }
    if (v.action === "start" && !v.snapshot) {
      ctx.addIssue({
        code: "custom",
        path: ["snapshot"],
        message: "start butuh snapshot dari preview.",
      });
    }
    if (v.action === "pause" && !v.reason) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "pause butuh reason.",
      });
    }
  });

const EpicRunPlannedTaskSchema = z.strictObject({
  id: IdSchema,
  title: z.string(),
  instruction: z.string(),
  dependencies: z.array(IdSchema).max(2),
  target: z.string().nullable(),
  persona: AgentAliasSchema,
  role: z.string().nullable(),
  position: z.number(),
  requires_approval: z.boolean(),
  scope: z.array(z.string()).min(1).max(20),
  verify: TaskVerifyCommandSchema,
  docs: z.array(z.string()).max(10),
  persona_definition: z.strictObject({
    role: z.string(),
    rules: z.array(z.string()),
    repos: z.array(z.string()),
  }),
});

const EpicRunPlanSchema = z.strictObject({
  epic_id: IdSchema,
  repo: z.string(),
  base: z.string(),
  base_sha: CommitShaSchema,
  check: TaskVerifyCommandSchema,
  tasks: z.array(EpicRunPlannedTaskSchema).min(2).max(3),
});

const EpicRunReviewSchema = z.strictObject({
  task: IdSchema,
  head: CommitShaSchema,
  reviewer: AgentAliasSchema,
  decision: z.enum(["accept", "request_changes"]),
  feedback: z.string(),
  revision: z.number().int().min(0).max(2),
  at: IsoDateTimeSchema,
});

const EpicRunVerificationSchema = z.strictObject({
  attempt: IdSchema,
  head: CommitShaSchema,
  result: z.enum(["pass", "fail"]),
  at: IsoDateTimeSchema,
});

const EpicRunTaskStateSchema = z.strictObject({
  id: IdSchema,
  status: TaskStatusSchema.nullable(),
  revision: z.number().int().nullable(),
  branch: z.string(),
  head: CommitShaSchema.nullable(),
});

export const EpicRunOutput = z.strictObject({
  plan: EpicRunPlanSchema.optional(),
  snapshot: EpicRunSnapshotSchema,
  integration_branch: z.string(),
  max_worktrees: z.number().int().optional(),
  max_revisions_per_task: z.number().int().optional(),
  authorized_at: IsoDateTimeSchema.optional(),
  status: z.enum(["RUNNING", "PAUSED", "READY_FOR_PR", "CLOSED"]).optional(),
  reason: z.string().optional(),
  reviews: z.array(EpicRunReviewSchema).max(9).optional(),
  verification: z.array(EpicRunVerificationSchema).max(3).optional(),
  ready_head: CommitShaSchema.optional(),
  host_mode: z.literal("stepped").optional(),
  unattended_supported: z.boolean().optional(),
  eligible: z.array(IdSchema).optional(),
  tasks: z.array(EpicRunTaskStateSchema).optional(),
});
