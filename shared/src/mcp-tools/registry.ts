import { z } from "zod";
import { ReleaseTaskInput } from "../api.js";
import {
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
  request_approval: tool(
    "Orchestrator-only: request human approval or revision for pending DRAFT/NEEDS_REVIEW cards via MCP elicitation (when approval.mode=chat).",
    RequestApprovalInput,
    RequestApprovalOutput,
  ),
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;
export const MCP_TOOL_NAMES = Object.keys(MCP_TOOLS) as McpToolName[];

export type McpToolInput<N extends McpToolName> = z.input<(typeof MCP_TOOLS)[N]["input"]>;
export type McpToolOutput<N extends McpToolName> = z.output<(typeof MCP_TOOLS)[N]["output"]>;
