import { z } from "zod";
import { ReleaseTaskInput, SetDependenciesInput, UpdateEpicInput, UpdateTaskInput } from "./api.js";
import {
  ClaimGraphFileSchema,
  GraphImpactInput,
  GraphImpactOutput,
  GraphNeighborsInput,
  GraphNeighborsOutput,
  GraphSummaryInput,
  GraphSummaryOutput,
  InterviewSetupInput,
  InterviewSetupOutput,
  ManageRootsInput,
  ManageRootsOutput,
  RuntimeContextSchema,
  SessionBriefInput,
  SessionBriefOutput,
  SymbolSearchInput,
  SymbolSearchOutput,
  WorkspaceRootSchema,
} from "./brief.js";
import {
  AgentAliasSchema,
  IdSchema,
  IsoDateTimeSchema,
  RepoNameSchema,
  RoleSchema,
} from "./common.js";
import { PlatformIdSchema } from "./config.js";
import { findCycle } from "./dag.js";
import {
  ArchiveDocumentInput,
  ArchiveDocumentOutput,
  DocumentIndexEntrySchema,
  GetDocumentInput,
  GetDocumentOutput,
  RestoreDocumentInput,
  RestoreDocumentOutput,
  SaveDocumentInput,
  SaveDocumentOutput,
} from "./documents.js";
import { HandoffSummarySchema } from "./handoff.js";
import { CommitShaSchema, ReviewInput, ReviewOutput } from "./review.js";
import { SearchContextInput, SearchContextOutput } from "./search.js";
import {
  SKILL_LIMITS,
  SkillContentSchema,
  SkillIndexEntrySchema,
  SkillNameSchema,
  SkillSourceIdSchema,
  SkillSourceKindSchema,
} from "./skill.js";
import {
  BlockerCategorySchema,
  TaskDocRefsSchema,
  TaskScopeFilesSchema,
  TaskStatusSchema,
  TaskSummarySchema,
  TaskVerifyCommandSchema,
} from "./task.js";

/**
 * Kontrak input/output untuk setiap tool MCP yang diekspos ke agen.
 *
 * Catatan guardrail: repo_name dan project_id TIDAK pernah menjadi input tool. Server MCP
 * lokal membacanya sendiri dari .catenext/config.yaml, sehingga agen tidak bisa menarik
 * atau mengunci task milik repo lain.
 */

const PersonaFilter = {
  agent_alias: AgentAliasSchema.optional(),
  role: RoleSchema.optional(),
};

/** Repo yang dipegang persona. Kosong = boleh semua repo proyek. */
export const PersonaReposSchema = z.array(RepoNameSchema).max(10);

/** Nama model non-kosong untuk override per-platform (maks 120 karakter, aman untuk YAML frontmatter). */
export const PersonaModelNameSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,119}$/, {
    message:
      "Model name must start with an alphanumeric character and only contain A-Za-z0-9._/:@- (no whitespace, control chars, or YAML-unsafe characters).",
  });

/** Override model per-platform untuk persona (kosong/tidak ada = "inherit"). */
export const PersonaPlatformModelsSchema = z.partialRecord(
  PlatformIdSchema,
  PersonaModelNameSchema,
);

export const PersonaSchema = z.object({
  alias: AgentAliasSchema,
  role: RoleSchema,
  rules: z.array(z.string().min(1).max(300)).max(30),
  repos: PersonaReposSchema.default([]),
  platform_models: PersonaPlatformModelsSchema.optional(),
});
export type Persona = z.infer<typeof PersonaSchema>;

const DependencyHandoffSchema = z.object({
  task_id: IdSchema,
  title: z.string(),
  handoff_summary: HandoffSummarySchema,
  integrated_commit: z.object({ branch: z.string(), sha: CommitShaSchema }).optional(),
});

export const CompactHandoffSummarySchema = z.object({
  files_modified: z.array(z.string()),
  key_decisions: z.array(z.string()),
  notes_for_next_agent: z.string(),
});
export type CompactHandoffSummary = z.infer<typeof CompactHandoffSummarySchema>;

const ClaimDependencyHandoffSchema = z.object({
  task_id: IdSchema,
  title: z.string(),
  handoff_summary: HandoffSummarySchema.optional(),
  compact_handoff: CompactHandoffSummarySchema.optional(),
  integrated_commit: z.object({ branch: z.string(), sha: CommitShaSchema }).optional(),
});

// --- get_project_context ----------------------------------------------------

export const GetProjectContextInput = z.object({
  ...PersonaFilter,
  lease_id: IdSchema.optional(),
  /** Sertakan dokumen yang sudah diarsipkan dalam indeks; default hanya dokumen aktif. */
  include_archived: z.boolean().optional(),
});
export const GetProjectContextOutput = z.object({
  project: z.object({
    id: IdSchema,
    name: z.string(),
    repo_name: RepoNameSchema,
    stack: z.array(z.string()),
    layout: z.enum(["monorepo", "polyrepo"]).default("polyrepo"),
  }),
  /** Aturan keras untuk agen (mis. jangan mengedit config MCP). Statis di atas agar ramah cache. */
  directives: z.array(z.string()),
  persona: PersonaSchema.optional(),
  epic_summary: z.string().max(1000).optional(),
  /** Tier 1: indeks skill saja, isi lengkap lewat load_skill. */
  skills: z.array(SkillIndexEntrySchema),
  skill_revision: CommitShaSchema.optional(),
  /**
   * Handoff dari dependensi langsung task aktif (dependency-scoped context). Jika belum ada
   * task aktif: handoff dependensi task yang siap diklaim (maks. 5).
   */
  recent_handoffs: z.array(DependencyHandoffSchema),
  /** Repo yang dikenal proyek, agar orchestrator tahu ke mana task bisa diarahkan. */
  project_repos: z.array(RepoNameSchema).default([]),
  /** Indeks dokumen proyek lokal (blueprint, ERD, ...); isi lewat get_document. */
  documents: z.array(DocumentIndexEntrySchema).default([]),
  /** External/extra workspace roots registered for this project. */
  workspace_roots: z.array(WorkspaceRootSchema).max(20).default([]),
  /** Session locale preference from session_prefs (when configured). */
  locale: z.string().optional(),
  /** Optional host IDE/CLI runtime context detected from --platform or MCP clientInfo. */
  runtime: RuntimeContextSchema.optional(),
});

// --- get_project_board (orchestrator) ---------------------------------------

/** Tampilan seluruh proyek lintas repo untuk orchestrator: siapa memegang apa, apa berikutnya. */
export const GetProjectBoardInput = z.object({
  task_id: IdSchema.optional(),
  epic_id: IdSchema.optional(),
  /** Tanpa filter: semua status. */
  status: z.array(TaskStatusSchema).max(7).optional(),
  limit: z.number().int().min(1).max(200).default(100),
  /** Include longer blocker text; default compact. */
  verbose: z.boolean().optional(),
  /** Compact mode: return minimal board payload for token-cheap reads. */
  compact: z.boolean().optional(),
  /** Sertakan epic dan task yang sudah diarsipkan; default hanya yang aktif. */
  include_archived: z.boolean().optional(),
});
export const BoardTaskSchema = z.object({
  id: IdSchema,
  title: z.string(),
  epic_id: IdSchema,
  status: TaskStatusSchema,
  target_repo: RepoNameSchema.nullable(),
  role: RoleSchema.nullable(),
  persona: AgentAliasSchema.nullable(),
  depends_on: z.array(IdSchema),
  /** TODO/REVISION_REQUESTED dengan semua dependensi DONE. */
  is_ready: z.boolean(),
  is_stale: z.boolean(),
  revision_count: z.number().int().min(0),
  /** Repo yang sedang memegang lease (IN_PROGRESS). */
  locked_by_repo: RepoNameSchema.nullable(),
  blocker_reason: z.string().nullable(),
  archived_at: IsoDateTimeSchema.nullable().optional(),
});
export const GetProjectBoardOutput = z.object({
  epics: z.array(
    z.object({
      id: IdSchema,
      title: z.string(),
      counts: z.record(z.string(), z.number().int()),
      archived_at: IsoDateTimeSchema.nullable().optional(),
    }),
  ),
  /** Repo yang dikenal proyek (dari task, skill, dan persona) beserta persona pemegangnya. */
  repos: z.array(z.object({ repo: RepoNameSchema, personas: z.array(AgentAliasSchema) })),
  personas: z.array(PersonaSchema),
  tasks: z.array(BoardTaskSchema),
  truncated: z.boolean(),
});

// --- get_ready_tasks --------------------------------------------------------

export const GetReadyTasksInput = z.object({
  ...PersonaFilter,
  lease_id: IdSchema.optional(),
  limit: z.number().int().min(1).max(50).default(10),
});
export const GetReadyTasksOutput = z.object({
  tasks: z.array(TaskSummarySchema),
});

// --- claim_task -------------------------------------------------------------

const BranchNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9_./-]+$/)
  .refine((s) => s !== "HEAD" && !s.startsWith("-") && !s.includes(".."));

/** Maximum serialized UTF-8 JSON bytes for the optional claim context, including its marker. */
export const CLAIM_CONTEXT_PACK_MAX_BYTES = 4096;

export const ClaimContextPackSchema = z.object({
  epic_summary: z.string().optional(),
  sync_board_excerpt: z.string().optional(),
  skills_hint: z.array(z.string()).optional(),
  graph_slice: z.array(ClaimGraphFileSchema).optional(),
  test_files: z.array(z.string()).max(10).optional(),
  /** Set when optional context was dropped or shortened to fit the byte budget. */
  truncated: z.literal(true).optional(),
});
export type ClaimContextPack = z.infer<typeof ClaimContextPackSchema>;

export const ClaimTaskInput = z.object({
  worktree: z
    .object({
      session_id: IdSchema,
      branch: BranchNameSchema,
      worktree_path: z.string().min(1).max(1000).optional(),
      base_branch: BranchNameSchema.optional(),
    })
    .optional(),
  task_id: IdSchema,
  /** Alias persona yang sedang dipakai agen. Task milik persona lain ditolak. */
  agent_alias: AgentAliasSchema.optional(),
  /** Kembalikan ringkasan delta handoff dependensi (key_decisions, files_modified, notes) alih-alih payload penuh. */
  compact: z.boolean().optional(),
  /** Sertakan context_pack 1-shot (epic_summary, sync_board_excerpt, skills_hint, graph_slice). */
  include_context: z.boolean().optional(),
});
export const ClaimTaskOutput = z.object({
  task: z.object({
    id: IdSchema,
    title: z.string(),
    prompt_instruction: z.string(),
    status: z.literal("IN_PROGRESS"),
    role: RoleSchema.optional(),
    target_repo: RepoNameSchema.optional(),
    revision_count: z.number().int().min(0),
    scope_files: TaskScopeFilesSchema.optional(),
    verify_command: TaskVerifyCommandSchema.optional(),
    doc_refs: TaskDocRefsSchema.optional(),
  }),
  /** Persona penanggung jawab task (atau persona agen): ikuti aturan dan batas wilayahnya. */
  persona: PersonaSchema.optional(),
  /** Token lease unik per claim. Wajib dikirim ulang untuk release, handoff, blocker, dan renewal. */
  lease_id: IdSchema,
  lease_expires_at: IsoDateTimeSchema,
  dependencies: z.array(ClaimDependencyHandoffSchema),
  /** Diisi bila task diambil dari REVISION_REQUESTED. */
  revision: z
    .object({
      review_feedback: z.string(),
      previous_handoff: HandoffSummarySchema.nullable(),
    })
    .optional(),
  /** Peringatan bila branch lokal berbeda dari git_branch handoff dependensi. */
  warnings: z.array(z.string()).default([]),
  /** Konteks ringkas 1-shot bila include_context=true. */
  context_pack: ClaimContextPackSchema.optional(),
});

// --- complete_handoff -------------------------------------------------------

export const CompleteHandoffInput = z.object({
  lease_id: IdSchema,
  task_id: IdSchema,
  handoff_summary: HandoffSummarySchema,
});
export const CompleteHandoffOutput = z.object({
  task_id: IdSchema,
  status: z.literal("NEEDS_REVIEW"),
  unlocked_task_ids: z.array(IdSchema),
  /** Mis. saran mereset sesi chat (1 Task = 1 Fresh Session). */
  next_step_hint: z.string(),
});

// --- report_blocker ---------------------------------------------------------

export const ReportBlockerInput = z.object({
  lease_id: IdSchema,
  task_id: IdSchema,
  category: BlockerCategorySchema,
  reason: z.string().min(10).max(1000),
});
export const ReportBlockerOutput = z.object({
  task_id: IdSchema,
  status: z.literal("BLOCKED"),
});

// --- manage_task (orchestrator) ---------------------------------------------

/**
 * Aksi orchestrator (agen utama sesi) atas task yang sudah ada. Revisi tidak membuat task
 * baru: task dipindah ke REVISION_REQUESTED dan diambil lagi oleh persona penanggung jawab.
 */
/** Actions agents may request via MCP `manage_task` (approvals stay human CLI-only). */
export const MANAGE_TASK_AGENT_ACTIONS = [
  "request_revision",
  "assign",
  "return_to_draft",
  "unblock",
] as const;

export const MANAGE_TASK_ACTIONS = [
  ...MANAGE_TASK_AGENT_ACTIONS,
  "approve_plan",
  "approve",
] as const;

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
  })
  .superRefine((v, ctx) => {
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
  });

/** MCP tools/list schema: hide human-only approve actions from agent-visible enums. */
export const ManageTaskAgentInput = z
  .object({
    action: z.enum(MANAGE_TASK_AGENT_ACTIONS),
    task_id: IdSchema,
    feedback: z.string().trim().min(5).max(2000).optional(),
    agent_alias: AgentAliasSchema.nullable().optional(),
    role: RoleSchema.nullable().optional(),
  })
  .superRefine((v, ctx) => {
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
  });

export const ManageTaskOutput = z.object({
  task_id: IdSchema,
  status: TaskStatusSchema,
  persona: AgentAliasSchema.nullable(),
  role: RoleSchema.nullable(),
  revision_count: z.number().int().min(0),
  stale_task_ids: z.array(IdSchema),
  unlocked_task_ids: z.array(IdSchema).optional(),
});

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
});

// --- load_skill -------------------------------------------------------------

export const LoadSkillInput = z.object({
  name: SkillNameSchema,
  revision: CommitShaSchema.optional(),
  source_id: SkillSourceIdSchema.optional(),
});
export const LoadSkillOutput = z.object({
  name: SkillNameSchema,
  revision: CommitShaSchema.optional(),
  when_to_use: z.string(),
  content: z.string(),
  source_id: SkillSourceIdSchema.optional(),
  source_kind: SkillSourceKindSchema.optional(),
  source_path: z.string().optional(),
  collision: z.boolean().optional(),
});

// --- save_repo_skill --------------------------------------------------------

export const SaveRepoSkillInput = z.object({
  name: SkillNameSchema,
  when_to_use: z.string().min(1).max(SKILL_LIMITS.maxWhenToUseLength),
  content: SkillContentSchema,
});
export const SaveRepoSkillOutput = z.object({
  path: z.string(),
  created: z.boolean(),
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

// --- list_personas / upsert_persona -----------------------------------------

export const ListPersonasInput = z.object({});
export const ListPersonasOutput = z.object({
  personas: z.array(
    PersonaSchema.extend({
      /** Stable UUID for this alias within this project. */
      id: IdSchema,
      /** Persona tersimpan per proyek. */
      scope: z.literal("project"),
    }),
  ),
});

/** Agen hanya boleh membuat/mengubah persona proyek ini. */
export const UpsertPersonaInput = PersonaSchema.extend({
  /**
   * Tidak dikirim = aturan dipertahankan pada persona yang sudah ada.
   */
  rules: z.array(z.string().trim().min(1).max(300)).max(30).optional(),
  /** Tidak dikirim = repo persona yang ada dipertahankan. */
  repos: PersonaReposSchema.optional(),
  /**
   * Tidak dikirim = override model per-platform yang ada dipertahankan.
   * Nilai "inherit" atau "" menghapus override untuk platform tersebut.
   */
  platform_models: z
    .partialRecord(PlatformIdSchema, z.union([z.literal(""), PersonaModelNameSchema]))
    .optional(),
});
export const UpsertPersonaOutput = z.object({
  persona: PersonaSchema,
  created: z.boolean(),
});

export const RemovePersonaInput = z.object({ alias: AgentAliasSchema });
export const RemovePersonaOutput = z.object({
  alias: AgentAliasSchema,
  removed: z.literal(true),
});

// --- worktree_status (orchestrator) -----------------------------------------

export const WorktreeStatusInput = z.object({
  /** Run bounded read-only `git merge-tree --write-tree` conflict dry-runs between active branches/base. */
  merge_dry_run: z.boolean().optional(),
});
export const WorktreeStatusLeaseSchema = z.object({
  task_id: IdSchema,
  persona: AgentAliasSchema.nullable(),
});
export const WorktreeStatusEntrySchema = z.object({
  path: z.string(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  prunable: z.boolean(),
  dirty_count: z.number().int().min(0),
  modified_files: z.array(z.string()),
  ahead_count: z.number().int().min(0),
  ahead_files: z.array(z.string()),
  lease: WorktreeStatusLeaseSchema.optional(),
});
export const WorktreeFileOverlapSchema = z.object({
  file: z.string(),
  worktrees: z.array(z.string()),
});
export const WorktreeMergeConflictSchema = z.object({
  source: z.string(),
  target: z.string(),
  conflicts: z.array(z.string()),
  conflict_count: z.number().int().min(1),
});
export const WorktreeStatusOutput = z.object({
  worktrees: z.array(WorktreeStatusEntrySchema),
  overlaps: z.array(WorktreeFileOverlapSchema),
  merge_conflicts: z.array(WorktreeMergeConflictSchema).optional(),
});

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

// --- Registry ---------------------------------------------------------------

export interface McpToolContract<I extends z.ZodType, O extends z.ZodType> {
  description: string;
  input: I;
  output: O;
}

function tool<I extends z.ZodType, O extends z.ZodType>(
  description: string,
  input: I,
  output: O,
): McpToolContract<I, O> {
  return { description, input, output };
}

export const MCP_TOOLS = {
  release_task: tool(
    "Lepas lease task (lease_id dari claim_task wajib) supaya sesi lain bisa mengambilnya.",
    ReleaseTaskInput,
    z.object({ task_id: IdSchema, status: z.enum(["TODO", "REVISION_REQUESTED"]) }),
  ),
  get_project_board: tool(
    "Khusus orchestrator: papan seluruh proyek lintas repo (epic, task, status, persona, repo, dependensi) untuk membagi, melanjutkan, dan menyerahkan task.",
    GetProjectBoardInput,
    GetProjectBoardOutput,
  ),
  search_context: tool(
    "Cari kata kunci di dokumen proyek, indeks skill, task lokal, dan kode (sources: code). Pakai sebelum load_skill/get_document/baca file buta.",
    SearchContextInput,
    SearchContextOutput,
  ),
  get_document: tool(
    "Baca isi dokumen proyek lokal (blueprint, ERD, arsitektur, kontrak API, keputusan) berdasarkan slug dari get_project_context.",
    GetDocumentInput,
    GetDocumentOutput,
  ),
  save_document: tool(
    "Buat/perbarui dokumen proyek lokal agar sesi/IDE/CLI lain tidak kehilangan konteks. Markdown ringkas, tanpa code dump atau secret. Kirim expected_version dari versi yang Anda baca (0 = baru).",
    SaveDocumentInput,
    SaveDocumentOutput,
  ),
  archive_document: tool(
    "Arsipkan dokumen proyek (soft-archive: set archived_at). Dokumen terarsip tidak muncul di indeks get_project_context, search_context, atau doc list kecuali include_archived.",
    ArchiveDocumentInput,
    ArchiveDocumentOutput,
  ),
  restore_document: tool(
    "Pulihkan dokumen yang diarsipkan (hapus archived_at) agar kembali terlihat di indeks default.",
    RestoreDocumentInput,
    RestoreDocumentOutput,
  ),
  manage_task: tool(
    "Khusus orchestrator (agen utama, bukan subagent persona): request_revision memindahkan task NEEDS_REVIEW/DONE ke kolom Revisi dengan feedback; assign mengatur persona/role; return_to_draft menarik kembali TODO; unblock mengembalikan BLOCKED -> TODO. MCP tidak dapat menyetujui. Setelah persetujuan eksplisit manusia, gunakan CLI bersyarat atau minta manusia menjalankan: `catenext task approve <id>` atau `catenext review approve <id>`.",
    ManageTaskInput,
    ManageTaskOutput,
  ),
  review_pull_request: tool(
    "Antrean, claim dan keputusan review berdasarkan PR yang dicatat di handoff. Refresh hanya membaca state lokal; tidak mengecek host atau merge.",
    z.object({ request: ReviewInput }),
    ReviewOutput,
  ),
  get_project_context: tool(
    "Baca konteks proyek: identitas repo, aturan persona, indeks skill, dan handoff dependensi langsung.",
    GetProjectContextInput,
    GetProjectContextOutput,
  ),
  get_ready_tasks: tool(
    "Daftar ringkas task siap dikerjakan untuk repo ini (semua dependensi DONE). Dengan agent_alias, hanya task milik persona itu (dan task tanpa penanggung jawab yang role-nya cocok).",
    GetReadyTasksInput,
    GetReadyTasksOutput,
  ),
  claim_task: tool(
    "Kunci task (lease 30 menit, lease_id unik) dan ambil instruksi lengkap, handoff dependensi, serta aturan persona. Simpan lease_id: release_task, complete_handoff, dan report_blocker wajib mengirimnya. Bila project.layout=monorepo, kirim worktree (branch + session_id). Polyrepo: worktree opsional. Kirim agent_alias bila bekerja sebagai persona tertentu.",
    ClaimTaskInput,
    ClaimTaskOutput,
  ),
  complete_handoff: tool(
    "Serahkan handoff terstruktur dengan commit lokal. pull_request opsional. Status NEEDS_REVIEW sampai approve lokal yang eksplisit; tidak ada verifikasi merge.",
    CompleteHandoffInput,
    CompleteHandoffOutput,
  ),
  report_blocker: tool(
    "Lepas lock dan tandai task BLOCKED dengan alasan spesifik bila tidak bisa dilanjutkan.",
    ReportBlockerInput,
    ReportBlockerOutput,
  ),
  create_tasks: tool(
    "Ajukan rencana task berdependensi untuk sebuah epic (masuk sebagai DRAFT; persetujuan manusia diproses lewat CLI `catenext task approve`, bukan MCP).",
    CreateTasksInput,
    CreateTasksOutput,
  ),
  list_epics: tool(
    "Daftar epic di proyek ini beserta jumlah task per status. Pakai epic_id-nya untuk create_tasks.",
    ListEpicsInput,
    ListEpicsOutput,
  ),
  create_epic: tool(
    "Buat epic baru di proyek ini (mis. 'Fitur login'), lalu pecah dengan create_tasks.",
    CreateEpicToolInput,
    CreateEpicToolOutput,
  ),
  update_task: tool(
    "Edit task fields. Requires opt-in MCP CRUD; cannot approve tasks.",
    UpdateTaskToolInput,
    UpdateTaskToolOutput,
  ),
  update_epic: tool(
    "Edit epic title or description. Requires opt-in MCP CRUD.",
    UpdateEpicToolInput,
    UpdateEpicToolOutput,
  ),
  set_dependencies: tool(
    "Replace task dependencies. Requires opt-in MCP CRUD.",
    SetDependenciesToolInput,
    SetDependenciesToolOutput,
  ),
  cancel_task: tool(
    "Remove a task without active lease or dependents. Requires opt-in MCP CRUD.",
    CancelTaskToolInput,
    CancelTaskToolOutput,
  ),
  list_personas: tool(
    "Daftar persona agen (alias, role, aturan) yang berlaku untuk proyek ini.",
    ListPersonasInput,
    ListPersonasOutput,
  ),
  upsert_persona: tool(
    "Buat atau perbarui persona proyek ini (alias unik, role, aturan, repo yang dipegang).",
    UpsertPersonaInput,
    UpsertPersonaOutput,
  ),
  remove_persona: tool(
    "Hapus persona proyek ini. Ditolak bila masih ada lease aktif pada task milik alias atau workspace root dengan owner_persona = alias.",
    RemovePersonaInput,
    RemovePersonaOutput,
  ),
  load_skill: tool(
    "Muat isi lengkap skill repo dari .catenext/skills/<name>.md saat relevan dengan task aktif.",
    LoadSkillInput,
    LoadSkillOutput,
  ),
  save_repo_skill: tool(
    "Buat atau perbarui skill repo (maks. 500 kata, tanpa code dump) di .catenext/skills/<name>.md.",
    SaveRepoSkillInput,
    SaveRepoSkillOutput,
  ),
  interview_setup: tool(
    "Compact setup option cards for orchestrator interviews (platform, personas, locale). Present options; wait for user choice before writing setup.",
    InterviewSetupInput,
    InterviewSetupOutput,
  ),
  session_brief: tool(
    "Token-cheap session summary: ready/blocked/draft counts and short next-ask lines. Prefer this over dumping the full board.",
    SessionBriefInput,
    SessionBriefOutput,
  ),
  manage_roots: tool(
    "List/add/remove external workspace roots owned by a persona. Paths may be outside the primary repo.",
    ManageRootsInput,
    ManageRootsOutput,
  ),
  graph_neighbors: tool(
    "Compact code-graph neighbors for a file path (imports/defines). Hard-limited fan-out.",
    GraphNeighborsInput,
    GraphNeighborsOutput,
  ),
  symbol_search: tool(
    "Search indexed symbols in the local SQLite code graph. Compact hits only.",
    SymbolSearchInput,
    SymbolSearchOutput,
  ),
  graph_summary: tool(
    "Compact SQLite code-graph architecture map: module groups, inter-module edges, top hub files, and Mermaid diagram.",
    GraphSummaryInput,
    GraphSummaryOutput,
  ),
  graph_impact: tool(
    "Trace reverse transitive dependents of a file before editing or refactoring.",
    GraphImpactInput,
    GraphImpactOutput,
  ),
  worktree_status: tool(
    "Read-only snapshot of local git worktrees, dirty/ahead counts, active task leases, and file overlaps.",
    WorktreeStatusInput,
    WorktreeStatusOutput,
  ),
  epic_run: tool(
    "Orchestrate a local stepped epic run (preview, start, resume, pause, close).",
    EpicRunInput,
    EpicRunOutput,
  ),
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;
export const MCP_TOOL_NAMES = Object.keys(MCP_TOOLS) as McpToolName[];

export type McpToolInput<N extends McpToolName> = z.input<(typeof MCP_TOOLS)[N]["input"]>;
export type McpToolOutput<N extends McpToolName> = z.output<(typeof MCP_TOOLS)[N]["output"]>;
