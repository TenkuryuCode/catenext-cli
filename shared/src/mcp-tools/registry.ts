import { z } from "zod";
import { ReleaseTaskInput } from "../api.js";
import {
  CodeMapInput,
  CodeMapOutput,
  FindFilesInput,
  FindFilesOutput,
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
  SessionBriefInput,
  SessionBriefOutput,
  SymbolReferencesInput,
  SymbolReferencesOutput,
  SymbolSearchInput,
  SymbolSearchOutput,
} from "../brief.js";
import { IdSchema } from "../common.js";
import {
  ArchiveDocumentInput,
  ArchiveDocumentOutput,
  GetDocumentInput,
  GetDocumentOutput,
  RestoreDocumentInput,
  RestoreDocumentOutput,
  SaveDocumentInput,
  SaveDocumentOutput,
} from "../documents.js";
import { ReviewInput, ReviewOutput } from "../review.js";
import { SearchContextInput, SearchContextOutput } from "../search.js";
import { RequestApprovalInput, RequestApprovalOutput } from "./approval.js";
import { EpicRunInput, EpicRunOutput } from "./epic-run.js";
import {
  ClaimTaskInput,
  ClaimTaskOutput,
  CompleteHandoffInput,
  CompleteHandoffOutput,
  ManageTaskInput,
  ManageTaskOutput,
  ReportBlockerInput,
  ReportBlockerOutput,
} from "./execution.js";
import {
  ListPersonasInput,
  ListPersonasOutput,
  RemovePersonaInput,
  RemovePersonaOutput,
  UpsertPersonaInput,
  UpsertPersonaOutput,
} from "./persona.js";
import {
  CancelTaskToolInput,
  CancelTaskToolOutput,
  CreateEpicToolInput,
  CreateEpicToolOutput,
  CreateTasksInput,
  CreateTasksOutput,
  ListEpicsInput,
  ListEpicsOutput,
  SetDependenciesToolInput,
  SetDependenciesToolOutput,
  UpdateEpicToolInput,
  UpdateEpicToolOutput,
  UpdateTaskToolInput,
  UpdateTaskToolOutput,
} from "./planning.js";
import {
  GetProjectBoardInput,
  GetProjectBoardOutput,
  GetProjectContextInput,
  GetProjectContextOutput,
  GetReadyTasksInput,
  GetReadyTasksOutput,
  LoadSkillInput,
  LoadSkillOutput,
  ReadSymbolInput,
  ReadSymbolOutput,
  SaveRepoSkillInput,
  SaveRepoSkillOutput,
  WorktreeStatusInput,
  WorktreeStatusOutput,
} from "./read.js";

/**
 * Kontrak input/output untuk setiap tool MCP yang diekspos ke agen.
 *
 * Catatan guardrail: repo_name dan project_id TIDAK pernah menjadi input tool. Server MCP
 * lokal membacanya sendiri dari .catenext/config.yaml, sehingga agen tidak bisa menarik
 * atau mengunci task milik repo lain.
 */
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
    "Khusus orchestrator: papan proyek lintas repo (epic, task, status, persona, repo, dependensi).",
    GetProjectBoardInput,
    GetProjectBoardOutput,
  ),
  search_context: tool(
    "Cari kata kunci di dokumen, indeks skill, task lokal, dan kode. Pakai sebelum get_document/baca file buta.",
    SearchContextInput,
    SearchContextOutput,
  ),
  get_document: tool(
    "Baca dokumen proyek lokal (blueprint, ERD, arsitektur, kontrak API) per slug; outline/section opsional.",
    GetDocumentInput,
    GetDocumentOutput,
  ),
  save_document: tool(
    "Simpan Markdown utuh atau section (replace/append/archive). Kirim expected_version (0 = baru); tanpa secret.",
    SaveDocumentInput,
    SaveDocumentOutput,
  ),
  archive_document: tool(
    "Arsipkan dokumen proyek (soft-archive); disembunyikan dari indeks default kecuali include_archived.",
    ArchiveDocumentInput,
    ArchiveDocumentOutput,
  ),
  restore_document: tool(
    "Pulihkan dokumen yang diarsipkan (hapus archived_at) agar kembali terlihat di indeks default.",
    RestoreDocumentInput,
    RestoreDocumentOutput,
  ),
  manage_task: tool(
    "Khusus orchestrator: revisi, assign, return_to_draft, unblock, release stale. MCP tidak bisa approve; pakai CLI.",
    ManageTaskInput,
    ManageTaskOutput,
  ),
  review_pull_request: tool(
    "Antrean, claim, dan keputusan review PR dari handoff. Hanya state lokal; tidak cek host atau merge.",
    z.object({ request: ReviewInput }),
    ReviewOutput,
  ),
  get_project_context: tool(
    "Baca konteks proyek: identitas repo, aturan persona, indeks skill, dan handoff dependensi langsung.",
    GetProjectContextInput,
    GetProjectContextOutput,
  ),
  get_ready_tasks: tool(
    "Task siap dikerjakan untuk repo ini (dependensi DONE); agent_alias memfilter ke persona/role itu.",
    GetReadyTasksInput,
    GetReadyTasksOutput,
  ),
  claim_task: tool(
    "Kunci task (lease 30 menit) dan ambil instruksi, handoff dependensi, aturan persona. Simpan lease_id.",
    ClaimTaskInput,
    ClaimTaskOutput,
  ),
  complete_handoff: tool(
    "Serahkan handoff terstruktur dengan commit lokal; status NEEDS_REVIEW sampai approve manusia eksplisit.",
    CompleteHandoffInput,
    CompleteHandoffOutput,
  ),
  report_blocker: tool(
    "Lepas lock dan tandai task BLOCKED dengan alasan spesifik bila tidak bisa dilanjutkan.",
    ReportBlockerInput,
    ReportBlockerOutput,
  ),
  create_tasks: tool(
    "Ajukan rencana task berdependensi untuk epic sebagai DRAFT; persetujuan manusia lewat CLI, bukan MCP.",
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
    "Hapus persona proyek; ditolak bila alias masih punya lease aktif atau workspace root miliknya.",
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
    "Compact setup option cards (platform, personas, locale). Present options; wait for user choice.",
    InterviewSetupInput,
    InterviewSetupOutput,
  ),
  session_brief: tool(
    "Token-cheap session summary: counts, next pending approval card, short next-ask lines.",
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
  symbol_references: tool(
    "List indexed import and reference locations for a symbol. Read-only.",
    SymbolReferencesInput,
    SymbolReferencesOutput,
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
  code_map: tool(
    "One-shot code map: symbols, import edges, impact counts, tests, and doc/code hits for paths, symbols, or query.",
    CodeMapInput,
    CodeMapOutput,
  ),
  find_files: tool(
    "List indexed repo files by path prefix, glob/substring pattern, or extension with symbol counts.",
    FindFilesInput,
    FindFilesOutput,
  ),
  read_symbol: tool(
    "Read one indexed symbol body plus optional leading imports within a strict byte/line cap.",
    ReadSymbolInput,
    ReadSymbolOutput,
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
  request_approval: tool(
    "Orchestrator-only: ask human to approve/revise one pending card via MCP elicitation (approval.mode=chat).",
    RequestApprovalInput,
    RequestApprovalOutput,
  ),
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;
export const MCP_TOOL_NAMES = Object.keys(MCP_TOOLS) as McpToolName[];

export type McpToolInput<N extends McpToolName> = z.input<(typeof MCP_TOOLS)[N]["input"]>;
export type McpToolOutput<N extends McpToolName> = z.output<(typeof MCP_TOOLS)[N]["output"]>;
