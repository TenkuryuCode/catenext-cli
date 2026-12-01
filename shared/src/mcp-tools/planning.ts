import { z } from "zod";
import { SetDependenciesInput, UpdateEpicInput, UpdateTaskInput } from "../api.js";
import {
  AgentAliasSchema,
  IdSchema,
  IsoDateTimeSchema,
  RepoNameSchema,
  RoleSchema,
} from "../common.js";
import { findCycle } from "../dag.js";
import {
  TaskDocRefsSchema,
  TaskScopeFilesSchema,
  TaskStatusSchema,
  TaskVerifyCommandSchema,
} from "../task.js";

// --- create_tasks -----------------------------------------------------------

export const MAX_TASKS_PER_PLAN = 30;

/** Referensi lokal di dalam satu rencana, mis. "t1", "db-schema". */
const PlanRefSchema = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "ref harus huruf kecil, angka, '-' atau '_'");

export const PlannedTaskSchema = z.object({
  ref: PlanRefSchema,
  title: z.string().min(1).max(200),
  prompt_instruction: z.string().min(1).max(8000),
  /** Berisi ref task lain dalam rencana ini, atau UUID task yang sudah ada. */
  depends_on: z
    .array(z.union([PlanRefSchema, IdSchema]))
    .max(10)
    .default([]),
  target_repo: RepoNameSchema.optional(),
  role: RoleSchema.optional(),
  /** Alias persona penanggung jawab (lihat list_personas). Role task mengikuti persona ini. */
  persona: AgentAliasSchema.optional(),
  requires_approval: z.boolean().default(false),
  scope_files: TaskScopeFilesSchema.optional(),
  verify_command: TaskVerifyCommandSchema.optional(),
  doc_refs: TaskDocRefsSchema.optional(),
});

export const CreateTasksInput = z
  .object({
    epic_id: IdSchema,
    tasks: z.array(PlannedTaskSchema).min(1).max(MAX_TASKS_PER_PLAN),
  })
  .superRefine((plan, ctx) => {
    const refs = new Set<string>();
    plan.tasks.forEach((t, i) => {
      if (refs.has(t.ref)) {
        ctx.addIssue({
          code: "custom",
          message: `ref "${t.ref}" duplikat`,
          path: ["tasks", i, "ref"],
        });
      }
      refs.add(t.ref);
    });

    const isUuid = (v: string) => IdSchema.safeParse(v).success;
    plan.tasks.forEach((t, i) => {
      t.depends_on.forEach((dep, j) => {
        if (dep === t.ref) {
          ctx.addIssue({
            code: "custom",
            message: "Task tidak boleh bergantung pada dirinya sendiri",
            path: ["tasks", i, "depends_on", j],
          });
        } else if (!isUuid(dep) && !refs.has(dep)) {
          ctx.addIssue({
            code: "custom",
            message: `depends_on "${dep}" bukan ref di rencana ini maupun UUID task`,
            path: ["tasks", i, "depends_on", j],
          });
        }
      });
    });

    const edges = plan.tasks.flatMap((t) =>
      t.depends_on.filter((d) => refs.has(d)).map((d) => ({ task: t.ref, dependsOn: d })),
    );
    const cycle = findCycle(edges);
    if (cycle) {
      ctx.addIssue({
        code: "custom",
        message: `Dependensi melingkar: ${cycle.join(" -> ")}`,
        path: ["tasks"],
      });
    }
  });

export const CreateTasksOutput = z.object({
  created: z.array(
    z.object({
      ref: z.string(),
      task_id: IdSchema,
      status: TaskStatusSchema,
    }),
  ),
  warnings: z.array(z.string()).optional(),
});

// --- list_epics / create_epic -----------------------------------------------

const EpicSummarySchema = z.object({
  id: IdSchema,
  title: z.string(),
  description: z.string().nullable(),
  /** Jumlah task per status, mis. { DRAFT: 3, TODO: 1 }. */
  task_counts: z.record(z.string(), z.number().int().min(0)),
  archived_at: IsoDateTimeSchema.nullable().optional(),
  summary_version: z.number().int().min(1).optional(),
  summary_updated_at: IsoDateTimeSchema.nullable().optional(),
});

export const ListEpicsInput = z.object({
  /** Sertakan epic yang sudah diarsipkan; default hanya epic aktif. */
  include_archived: z.boolean().optional(),
});
export const ListEpicsOutput = z.object({
  epics: z.array(EpicSummarySchema),
});

export const CreateEpicToolInput = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional(),
});
export const CreateEpicToolOutput = z.object({
  epic: EpicSummarySchema,
});

// --- opt-in planning CRUD ---------------------------------------------------

export const MCP_CRUD_TOOLS = [
  "update_task",
  "update_epic",
  "set_dependencies",
  "cancel_task",
] as const;
export type McpCrudToolName = (typeof MCP_CRUD_TOOLS)[number];

export function isMcpCrudTool(name: string): name is McpCrudToolName {
  return MCP_CRUD_TOOLS.some((toolName) => toolName === name);
}

export const UpdateTaskToolInput = UpdateTaskInput.extend({ task_id: IdSchema });
export const UpdateTaskToolOutput = z.object({
  task_id: IdSchema,
  title: z.string(),
  status: TaskStatusSchema,
  target_repo: RepoNameSchema.nullable(),
  role: RoleSchema.nullable(),
  persona: AgentAliasSchema.nullable(),
  persona_id: IdSchema.nullable(),
  position: z.number().finite(),
  requires_approval: z.boolean(),
  is_stale: z.boolean(),
});
export const UpdateEpicToolInput = UpdateEpicInput.omit({ template_used: true }).extend({
  epic_id: IdSchema,
});
export const UpdateEpicToolOutput = CreateEpicToolOutput;
export const SetDependenciesToolInput = SetDependenciesInput.extend({ task_id: IdSchema });
export const SetDependenciesToolOutput = SetDependenciesToolInput;
export const CancelTaskToolInput = z.object({ task_id: IdSchema });
export const CancelTaskToolOutput = z.object({
  task_id: IdSchema,
  title: z.string(),
  previous_status: TaskStatusSchema,
  cancelled: z.literal(true),
});
