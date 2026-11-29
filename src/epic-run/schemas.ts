import { AgentAliasSchema, IdSchema, TaskVerifyCommandSchema } from "@catenext/shared";
import { z } from "zod";
import { ApprovalSnapshotSchema } from "../core/approval-policy.js";
import { fullSha } from "./git.js";

const sha = z.string().regex(fullSha);
const planOptions = z.strictObject({
  base: z.string().min(1).max(255),
  check: TaskVerifyCommandSchema,
});
export type PlanOptions = z.output<typeof planOptions>;
const start = planOptions.extend({ snapshot: ApprovalSnapshotSchema });
const feedback = z.string().trim().min(5).max(1000);
export const epicRunAction = z.discriminatedUnion("action", [
  planOptions.extend({ action: z.literal("preview") }),
  start.extend({ action: z.literal("start") }),
  z.strictObject({ action: z.literal("resume") }),
  z.strictObject({ action: z.literal("close") }),
  z.strictObject({ action: z.literal("pause"), reason: feedback }),
  z.strictObject({
    action: z.literal("review"),
    task: IdSchema,
    head: sha,
    reviewer: AgentAliasSchema,
    decision: z.enum(["accept", "request_changes"]),
    feedback,
  }),
  z.strictObject({
    action: z.literal("verify"),
    head: sha,
    path: z.string().max(1000),
    attempt: IdSchema,
    result: z.enum(["pass", "fail"]),
  }),
]);

export const plannedTask = z.strictObject({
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
  persona_definition: z.object({
    role: z.string(),
    rules: z.array(z.string()),
    repos: z.array(z.string()),
  }),
});
export const planSchema = z.strictObject({
  epic_id: IdSchema,
  repo: z.string(),
  base: z.string(),
  base_sha: sha,
  check: TaskVerifyCommandSchema,
  tasks: z.array(plannedTask).min(2).max(3),
});
export type RunPlan = z.output<typeof planSchema>;
export const reviewSchema = z.strictObject({
  task: IdSchema,
  head: sha,
  reviewer: AgentAliasSchema,
  decision: z.enum(["accept", "request_changes"]),
  feedback,
  revision: z.number().int().min(0).max(2),
  at: z.iso.datetime(),
});
export const runSchema = z.strictObject({
  plan: planSchema,
  snapshot: ApprovalSnapshotSchema,
  authorized_at: z.iso.datetime(),
  status: z.enum(["RUNNING", "PAUSED", "READY_FOR_PR", "CLOSED"]),
  reason: z.string().optional(),
  reviews: z.array(reviewSchema).max(9),
  verification: z
    .array(
      z.strictObject({
        attempt: IdSchema,
        head: sha,
        result: z.enum(["pass", "fail"]),
        at: z.iso.datetime(),
      }),
    )
    .max(3),
  ready_head: sha.optional(),
});
export type EpicRun = z.output<typeof runSchema>;
export type RunReview = z.output<typeof reviewSchema>;
export const runPrefix = (epic: string) => `catenext/run/${epic}`;
export const runBranch = (epic: string, task: string) => `${runPrefix(epic)}/${task}`;
export const integrationBranch = (epic: string) => `${runPrefix(epic)}/integration`;
