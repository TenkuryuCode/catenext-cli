import { z } from "zod";
import { ClaimGraphFileSchema } from "../brief.js";
import {
  AgentAliasSchema,
  IdSchema,
  IsoDateTimeSchema,
  RepoNameSchema,
  RoleSchema,
} from "../common.js";
import { IsolationModeSchema } from "../config.js";
import { HandoffSummarySchema, handoffVerifyEvidenceIssue } from "../handoff.js";
import { CommitShaSchema } from "../review.js";
import {
  BlockerCategorySchema,
  TaskDocRefsSchema,
  TaskScopeFilesSchema,
  TaskStatusSchema,
  TaskVerifyCommandSchema,
} from "../task.js";
import { PersonaSchema } from "./persona.js";
import { CompactHandoffSummarySchema } from "./read.js";

// --- claim_task -------------------------------------------------------------

const BranchNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9_./-]+$/)
  .refine((s) => s !== "HEAD" && !s.startsWith("-") && !s.includes(".."));

// --- isolation per epic (adr-isolation-per-epic) ----------------------------

/** Error codes added by isolation-per-epic claim/handoff/approve/cleanup flow. */
export const ISOLATION_ERROR_CODES = [
  "epic_busy",
  "epic_worktree_limit",
  "checkout_dirty",
  "git_op_in_progress",
  "setup_failed",
  "integration_conflict",
  "integration_moved",
  "git_too_old",
  "run_active",
] as const;
export const IsolationErrorCodeSchema = z.enum(ISOLATION_ERROR_CODES);
export type IsolationErrorCode = z.infer<typeof IsolationErrorCodeSchema>;

/** Minimum git version for `merge-tree --write-tree` (else `git_too_old`). */
export const ISOLATION_MIN_GIT_VERSION = "2.38.0";

export const WORKTREE_KINDS = ["epic", "task"] as const;
export const WorktreeKindSchema = z.enum(WORKTREE_KINDS);
export type WorktreeKind = z.infer<typeof WorktreeKindSchema>;

/** Branch prefix for epic isolation (integration + task branches). */
export const EPIC_BRANCH_PREFIX = "catenext/epic/";

/** `catenext/epic/<epic>/integration`. */
export function epicIntegrationBranch(epicId: string): string {
  return `${EPIC_BRANCH_PREFIX}${epicId}/integration`;
}

/** `catenext/epic/<epic>/<task>` or `…/<task>-r<n>` for a revision of a DONE task. */
export function epicTaskBranch(epicId: string, taskId: string, revision?: number): string {
  const suffix = revision !== undefined && revision > 0 ? `-r${revision}` : "";
  return `${EPIC_BRANCH_PREFIX}${epicId}/${taskId}${suffix}`;
}

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Result of dependency setup on claim (epic first claim / lockfile change). */
export const WorktreeSetupResultSchema = z.object({
  ran: z.boolean(),
  /** Lockfile path relative to worktree root; null when none detected. */
  lockfile: z.string().max(300).nullable(),
  /** sha256 of lockfile contents; null when none detected. */
  hash: Sha256HexSchema.nullable(),
});
export type WorktreeSetupResult = z.infer<typeof WorktreeSetupResultSchema>;

/** Worktree fields stored in lease JSON (no DDL). Optional for back-compat with legacy leases. */
export const LeaseWorktreeIsolationSchema = z.object({
  kind: WorktreeKindSchema.optional(),
  epic_id: IdSchema.optional(),
  integration_branch: BranchNameSchema.optional(),
});
export type LeaseWorktreeIsolation = z.infer<typeof LeaseWorktreeIsolationSchema>;

/** Managed worktree marker variant for epic worktrees. */
export const EpicWorktreeMarkerSchema = z.object({
  kind: z.literal("epic"),
  epic_id: IdSchema,
  integration_branch: BranchNameSchema,
  base_branch: BranchNameSchema,
  base_sha: CommitShaSchema,
});
export type EpicWorktreeMarker = z.infer<typeof EpicWorktreeMarkerSchema>;

/** Maximum serialized UTF-8 JSON bytes for the optional claim context, including its marker. */
export const CLAIM_CONTEXT_PACK_MAX_BYTES = 6144;

export const ClaimDocHintSchema = z.object({
  slug: z.string().min(1).max(160),
  title: z.string().max(120).optional(),
  kind: z.string().max(40).optional(),
  section: z.string().max(120).optional(),
  excerpt: z.string().max(400).optional(),
});
export type ClaimDocHint = z.infer<typeof ClaimDocHintSchema>;

export const ClaimContextPackSchema = z.object({
  repo_slice: z.string().max(660).optional(),
  epic_summary: z.string().optional(),
  sync_board_excerpt: z.string().optional(),
  skills_hint: z.array(z.string()).optional(),
  doc_hints: z.array(ClaimDocHintSchema).max(5).optional(),
  graph_slice: z.array(ClaimGraphFileSchema).optional(),
  test_files: z.array(z.string()).max(10).optional(),
  symbol_diff: z.array(z.string().max(160)).max(20).optional(),
  /** Set when optional context was dropped or shortened to fit the byte budget. */
  truncated: z.literal(true).optional(),
});
export type ClaimContextPack = z.infer<typeof ClaimContextPackSchema>;

const ClaimDependencyHandoffSchema = z.object({
  task_id: IdSchema,
  title: z.string(),
  handoff_summary: HandoffSummarySchema.optional(),
  compact_handoff: CompactHandoffSummarySchema.optional(),
  integrated_commit: z.object({ branch: z.string(), sha: CommitShaSchema }).optional(),
});

export const ClaimTaskInput = z.object({
  worktree: z
    .object({
      session_id: IdSchema,
      branch: BranchNameSchema,
      worktree_path: z.string().min(1).max(1000).optional(),
      base_branch: BranchNameSchema.optional(),
    })
    .optional(),
  /**
   * Dengan `worktree`: buat checkout terkelola + branch baru (git worktree add) di `worktree_path`
   * (default: folder saudara repo utama) lalu claim; respons mengembalikan `worktree.path`.
   * Tanpa flag ini, `worktree` hanya mencatat checkout yang sudah ada.
   */
  create_worktree: z.boolean().optional(),
  /**
   * Override isolation mode (default: config `isolation.mode`, absent ⇒ `task`).
   * `epic`: `worktree` optional; if given, branch must equal the derived epic task branch.
   */
  isolation: IsolationModeSchema.optional(),
  task_id: IdSchema,
  /** Alias persona yang sedang dipakai agen. Task milik persona lain ditolak. */
  agent_alias: AgentAliasSchema.optional(),
  /** Kembalikan ringkasan delta handoff dependensi (key_decisions, files_modified, notes) alih-alih payload penuh. */
  compact: z.boolean().optional(),
  /** Sertakan context_pack 1-shot (epic_summary, sync_board_excerpt, skills_hint, graph_slice). */
  include_context: z.boolean().optional(),
});
/** Peringatan non-fatal setelah claim: base worktree tertinggal dari default branch lokal. */
export const ClaimWarningSchema = z.object({
  code: z.literal("worktree_base_behind_default"),
  message: z.string().max(240),
  default_branch: z.string(),
  default_commit: z.string(),
  merge_base: z.string(),
  head: z.string(),
  behind: z.number().int().min(0),
  ahead: z.number().int().min(0),
});
export type ClaimWarning = z.infer<typeof ClaimWarningSchema>;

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
  /** Detail terstruktur untuk peringatan claim (pesan yang sama juga ada di `warnings`). */
  warning_details: z.array(ClaimWarningSchema).max(5).optional(),
  /** Check command for this task and lease. Absent for read/verify personas or without verify_command. */
  next_step_hint: z.string().max(400).optional(),
  /** Konteks ringkas 1-shot bila include_context=true. */
  context_pack: ClaimContextPackSchema.optional(),
  /** Checkout kerja untuk claim mode worktree; `created` true bila dibuat oleh claim ini. */
  worktree: z
    .object({
      path: z.string(),
      branch: BranchNameSchema,
      base_branch: BranchNameSchema.optional(),
      session_id: IdSchema,
      created: z.boolean(),
      /** `epic` = shared epic worktree; absent on legacy outputs (= task). */
      kind: WorktreeKindSchema.optional(),
      epic_id: IdSchema.optional(),
      integration_branch: BranchNameSchema.optional(),
      setup: WorktreeSetupResultSchema.optional(),
    })
    .optional(),
});
export const ClaimTaskInputSchema = ClaimTaskInput;
export const ClaimTaskOutputSchema = ClaimTaskOutput;

// --- complete_handoff -------------------------------------------------------

export const CompleteHandoffInput = z
  .object({
    lease_id: IdSchema,
    task_id: IdSchema,
    handoff_summary: HandoffSummarySchema,
  })
  .superRefine((input, ctx) => {
    // Handoff wajib bukti verifikasi: ringkasan test nyata, bukan kosong atau nama perintah saja.
    const issue = handoffVerifyEvidenceIssue(input.handoff_summary.verification_command);
    if (issue) {
      ctx.addIssue({
        code: "custom",
        path: ["handoff_summary", "verification_command"],
        message: issue,
      });
    }
  });
export const CompleteHandoffOutput = z.object({
  task_id: IdSchema,
  status: z.literal("NEEDS_REVIEW"),
  unlocked_task_ids: z.array(IdSchema),
  /** Mis. saran mereset sesi chat (1 Task = 1 Fresh Session). */
  next_step_hint: z.string(),
  /** Peringatan non-blocking saat handoff (mis. perubahan di luar scope_files pada mode inplace). */
  warnings: z.array(z.string()).optional(),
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

/** Actions agents may request via MCP `manage_task` (approvals stay human CLI-only). */
export const MANAGE_TASK_AGENT_ACTIONS = [
  "request_revision",
  "assign",
  "return_to_draft",
  "unblock",
  "release_stale",
  "force_release",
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
    expected_lease_expires_at?: string;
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
  if (
    (v.action === "release_stale" || v.action === "force_release") &&
    v.expected_lease_expires_at === undefined
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["expected_lease_expires_at"],
      message: `${v.action} butuh expected_lease_expires_at (lease_expires_at dari session_brief).`,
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
    /** Wajib untuk release_stale / force_release: expiresAt lease yang dibaca; berubah (diperpanjang) = lease_changed. */
    expected_lease_expires_at: IsoDateTimeSchema.optional(),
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
    /** Wajib untuk release_stale / force_release: expiresAt lease yang dibaca; berubah (diperpanjang) = lease_changed. */
    expected_lease_expires_at: IsoDateTimeSchema.optional(),
  })
  .superRefine(validateManageTaskInput);

export const STALE_LEASE_REASONS = ["lease_expired", "worktree_missing"] as const;
export const StaleLeaseReasonSchema = z.enum(STALE_LEASE_REASONS);
export type StaleLeaseReason = z.infer<typeof StaleLeaseReasonSchema>;

/** Info lease yang dilepas orchestrator; tidak pernah memuat token/hash. */
export const ReleasedLeaseSchema = z.object({
  stale_reasons: z.array(StaleLeaseReasonSchema).min(1).max(2),
  alias: AgentAliasSchema.nullable(),
  lease_expires_at: IsoDateTimeSchema,
  session_id: IdSchema.nullable(),
});

export const ManageTaskOutput = z.object({
  task_id: IdSchema,
  status: TaskStatusSchema,
  persona: AgentAliasSchema.nullable(),
  role: RoleSchema.nullable(),
  revision_count: z.number().int().min(0),
  stale_task_ids: z.array(IdSchema),
  unlocked_task_ids: z.array(IdSchema).optional(),
  cleanup_warning: z.string().optional(),
  released_lease: ReleasedLeaseSchema.optional(),
});
