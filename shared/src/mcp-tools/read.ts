import { z } from "zod";
import { RuntimeContextSchema, WorkspaceRootSchema } from "../brief.js";
import {
  AgentAliasSchema,
  IdSchema,
  IsoDateTimeSchema,
  RepoNameSchema,
  RoleSchema,
} from "../common.js";
import { DocumentIndexEntrySchema } from "../documents.js";
import { HandoffSummarySchema } from "../handoff.js";
import { CommitShaSchema } from "../review.js";
import {
  SKILL_LIMITS,
  SkillContentSchema,
  SkillIndexEntrySchema,
  SkillNameSchema,
  SkillSourceIdSchema,
  SkillSourceKindSchema,
} from "../skill.js";
import { TaskStatusSchema, TaskSummarySchema } from "../task.js";
import { PersonaFilter, PersonaSchema } from "./persona.js";

export const CompactHandoffSummarySchema = z.object({
  files_modified: z.array(z.string()),
  key_decisions: z.array(z.string()),
  notes_for_next_agent: z.string(),
});
export type CompactHandoffSummary = z.infer<typeof CompactHandoffSummarySchema>;

const DependencyHandoffSchema = z.object({
  task_id: IdSchema,
  title: z.string(),
  handoff_summary: HandoffSummarySchema.optional(),
  compact_handoff: CompactHandoffSummarySchema.optional(),
  integrated_commit: z.object({ branch: z.string(), sha: CommitShaSchema }).optional(),
});

// --- get_project_context ----------------------------------------------------

export const CONTEXT_SECTIONS = [
  "project",
  "directives",
  "persona",
  "epic_summary",
  "skills",
  "recent_handoffs",
  "project_repos",
  "documents",
  "workspace_roots",
  "runtime",
] as const;
export const ContextSectionSchema = z.enum(CONTEXT_SECTIONS);
export type ContextSection = z.infer<typeof ContextSectionSchema>;

export const GetProjectContextInput = z.object({
  ...PersonaFilter,
  lease_id: IdSchema.optional(),
  /** Sertakan dokumen yang sudah diarsipkan dalam indeks; default hanya dokumen aktif. */
  include_archived: z.boolean().optional(),
  /** Compact mode (default true): use compact_handoff, omit empty arrays, shorten epic_summary. */
  compact: z.boolean().optional(),
  /** Optional subset of top-level sections to include. */
  sections: z.array(ContextSectionSchema).min(1).max(10).optional(),
});
export const GetProjectContextOutput = z.object({
  project: z
    .object({
      id: IdSchema,
      name: z.string(),
      repo_name: RepoNameSchema,
      stack: z.array(z.string()),
      layout: z.enum(["monorepo", "polyrepo"]).default("polyrepo"),
    })
    .optional(),
  /** Aturan keras untuk agen (mis. jangan mengedit config MCP). Statis di atas agar ramah cache. */
  directives: z.array(z.string()).optional(),
  persona: PersonaSchema.optional(),
  epic_summary: z.string().max(1000).optional(),
  /** Tier 1: indeks skill saja, isi lengkap lewat load_skill. */
  skills: z.array(SkillIndexEntrySchema).optional(),
  skill_revision: CommitShaSchema.optional(),
  /**
   * Handoff dari dependensi langsung task aktif (dependency-scoped context). Jika belum ada
   * task aktif: handoff dependensi task yang siap diklaim (maks. 5).
   */
  recent_handoffs: z.array(DependencyHandoffSchema).optional(),
  /** Repo yang dikenal proyek, agar orchestrator tahu ke mana task bisa diarahkan. */
  project_repos: z.array(RepoNameSchema).optional(),
  /** Indeks dokumen proyek lokal (blueprint, ERD, ...); isi lewat get_document. */
  documents: z.array(DocumentIndexEntrySchema).optional(),
  /** External/extra workspace roots registered for this project. */
  workspace_roots: z.array(WorkspaceRootSchema).max(20).optional(),
  /** Session locale preference from session_prefs (when configured). */
  locale: z.string().optional(),
  /** Active repository root path served by this MCP session (for workspace mismatch detection). */
  repo_root: z.string().min(1).optional(),
  /** Active repository name served by this MCP session (for workspace mismatch detection). */
  repo_name: RepoNameSchema.optional(),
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
  /** Compact mode (default true): return minimal board payload for token-cheap reads. */
  compact: z.boolean().optional(),
  /** Include 100%-DONE epics (default false unless epic_id or task_id is set). */
  include_done_epics: z.boolean().optional(),
  /** Sertakan epic dan task yang sudah diarsipkan; default hanya yang aktif. */
  include_archived: z.boolean().optional(),
});
export const BoardTaskSchema = z.object({
  id: IdSchema,
  title: z.string(),
  epic_id: IdSchema,
  status: TaskStatusSchema,
  target_repo: RepoNameSchema.nullable().optional(),
  role: RoleSchema.nullable().optional(),
  persona: AgentAliasSchema.nullable().optional(),
  depends_on: z.array(IdSchema).optional(),
  /** TODO/REVISION_REQUESTED dengan semua dependensi DONE. */
  is_ready: z.boolean().optional(),
  is_stale: z.boolean().optional(),
  revision_count: z.number().int().min(0).optional(),
  /** Repo yang sedang memegang lease (IN_PROGRESS). */
  locked_by_repo: RepoNameSchema.nullable().optional(),
  blocker_reason: z.string().nullable().optional(),
  archived_at: IsoDateTimeSchema.nullable().optional(),
  /** Handoff lengkap; hanya diisi saat `task_id` diberikan. */
  handoff: HandoffSummarySchema.optional(),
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
  /** Count of 100%-DONE epics omitted when include_done_epics is false. */
  done_epic_count: z.number().int().min(0).optional(),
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

// --- load_skill / save_repo_skill -------------------------------------------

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

export const SaveRepoSkillInput = z.object({
  name: SkillNameSchema,
  when_to_use: z.string().min(1).max(SKILL_LIMITS.maxWhenToUseLength),
  content: SkillContentSchema,
});
export const SaveRepoSkillOutput = z.object({
  path: z.string(),
  created: z.boolean(),
});

// --- worktree_status (orchestrator) -----------------------------------------

export const WorktreeStatusInput = z.object({
  /** Run bounded read-only `git merge-tree --write-tree` conflict dry-runs between active branches/base. */
  merge_dry_run: z.boolean().optional(),
  /** Also report planned scope_files overlaps across TODO/REVISION_REQUESTED/IN_PROGRESS tasks. */
  planned: z.boolean().optional(),
});
export const WorktreeStatusLeaseSchema = z.object({
  task_id: IdSchema,
  persona: AgentAliasSchema.nullable(),
});
export const WorktreeStatusEntrySchema = z.object({
  path: z.string(),
  kind: z.enum(["epic", "task"]).optional(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  prunable: z.boolean(),
  dirty_count: z.number().int().min(0),
  modified_files: z.array(z.string()),
  ahead_count: z.number().int().min(0),
  ahead_files: z.array(z.string()),
  lease: WorktreeStatusLeaseSchema.optional(),
  /** Branch tip already merged into the local default branch; its ahead files are ignored. */
  merged: z.boolean().optional(),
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
export const PlannedScopeOverlapSchema = z.object({
  path: z.string(),
  task_ids: z.array(IdSchema),
  match: z.enum(["exact", "prefix", "glob"]).optional(),
});
export const WorktreeStatusOutput = z.object({
  worktrees: z.array(WorktreeStatusEntrySchema),
  overlaps: z.array(WorktreeFileOverlapSchema),
  merge_conflicts: z.array(WorktreeMergeConflictSchema).optional(),
  planned_overlaps: z.array(PlannedScopeOverlapSchema).max(20).optional(),
});

// --- read_symbol (graph) ----------------------------------------------------

export const READ_SYMBOL_DEFAULT_MAX_LINES = 120;
export const READ_SYMBOL_MAX_LINES = 400;
export const READ_SYMBOL_MAX_BYTES = 8192;

export const ReadSymbolInput = z.object({
  path: z.string().trim().min(1).max(500),
  symbol: z.string().trim().min(1).max(160),
  include_imports: z.boolean().default(true),
  max_lines: z
    .number()
    .int()
    .min(1)
    .max(READ_SYMBOL_MAX_LINES)
    .default(READ_SYMBOL_DEFAULT_MAX_LINES),
});
export type ReadSymbolInputType = z.infer<typeof ReadSymbolInput>;

export const ReadSymbolSuggestionSchema = z.object({
  name: z.string(),
  kind: z.string(),
  line: z.number().int().min(1),
});
export type ReadSymbolSuggestion = z.infer<typeof ReadSymbolSuggestionSchema>;

export const ReadSymbolOutput = z.object({
  found: z.boolean(),
  path: z.string(),
  symbol: z.string(),
  kind: z.string().optional(),
  start_line: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
  imports: z.string().optional(),
  code: z.string().optional(),
  truncated: z.boolean(),
  suggestions: z.array(ReadSymbolSuggestionSchema).max(10).optional(),
  error: z.string().optional(),
});
export type ReadSymbolOutputType = z.infer<typeof ReadSymbolOutput>;
