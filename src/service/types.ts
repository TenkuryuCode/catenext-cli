import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import {
  type CatenextConfig,
  GENERAL_RULES,
  type MCP_TOOLS,
  type McpCrudToolName,
  type McpToolName,
  type McpToolOutput,
  type RuntimeContext,
  type ScopeFileOverlap,
} from "@catenext/shared";
import type { z } from "zod";
import type { ApprovalAction } from "../core/approval-policy.js";
import { LocalServiceError } from "../core/errors.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import type { GraphRootDir } from "../db/graph-summary.js";
import type { LocalStore } from "../db/store.js";
import type { NewTaskEvent, ReadTaskEventsOptions, TaskEventRecord } from "../db/task-events.js";
import type { EpicRun } from "../epic-run/index.js";
import type { EmbeddingClient } from "../search/embeddings-client.js";
import type { ActiveWorktreeLease } from "../worktrees/index.js";
import { leaseMatches } from "./lease.js";

export type { ReadTaskEventsOptions, TaskEventRecord };
export { LocalServiceError };

export type SingleTaskMutationToolName = "release_task" | "report_blocker" | "complete_handoff";

export type ReadOnlyMcpToolName =
  | "get_project_board"
  | "get_project_context"
  | "get_ready_tasks"
  | "get_document"
  | "list_epics"
  | "list_personas"
  | "search_context"
  | "graph_neighbors"
  | "symbol_search"
  | "graph_summary"
  | "graph_impact"
  | "read_symbol"
  | "worktree_status"
  | "session_brief"
  | "interview_setup";

export const READ_ONLY_MCP_TOOLS = new Set<McpToolName>([
  "get_project_board",
  "get_project_context",
  "get_ready_tasks",
  "get_document",
  "list_epics",
  "list_personas",
  "search_context",
  "graph_neighbors",
  "symbol_search",
  "graph_summary",
  "graph_impact",
  "read_symbol",
  "worktree_status",
  "session_brief",
  "interview_setup",
]);

export function isReadOnlyMcpTool(name: McpToolName): name is ReadOnlyMcpToolName {
  return READ_ONLY_MCP_TOOLS.has(name);
}

export function isSingleTaskMutationTool(name: McpToolName): name is SingleTaskMutationToolName {
  return name === "release_task" || name === "report_blocker" || name === "complete_handoff";
}

export function assertHeldTask(task: LocalTask, repo: string, leaseId: string): LocalTask {
  if (task.lease?.repo !== repo || !leaseMatches(task.lease.id, leaseId)) {
    fail(
      "not_lock_holder",
      "Task ini tidak sedang Anda pegang. Ambil ulang dengan claim_task bila lease sudah habis.",
    );
  }
  return task;
}

export type Parsed<N extends McpToolName> = z.output<(typeof MCP_TOOLS)[N]["input"]>;

export type Handlers = {
  [N in Exclude<
    McpToolName,
    | McpCrudToolName
    | SingleTaskMutationToolName
    | "claim_task"
    | "session_brief"
    | "review_pull_request"
    | "read_symbol"
  >]: (input: Parsed<N>) => McpToolOutput<N> | Promise<McpToolOutput<N>>;
};

export interface EpicApproval {
  epicId: string;
  path: string;
  branch: string;
  sha: string;
  apply: () => void;
}

export interface SessionBriefHintSnapshot {
  integrationCandidates?: { taskId: string; branch: string; sha: string }[];
  graphRoots: GraphRootDir[];
  worktreeLeases?: ActiveWorktreeLease[];
  scopeOverlaps?: ScopeFileOverlap[];
  /** Planned (TODO/REVISION_REQUESTED/IN_PROGRESS) overlaps not already in `scopeOverlaps`. */
  plannedScopeOverlaps?: ScopeFileOverlap[];
}

export interface BoardTaskInput {
  id: string;
  title: string;
  epicId: string;
  status: LocalTask["status"];
  role: LocalTask["role"];
  target: LocalTask["target"];
  persona: LocalTask["persona"];
  dependencies: string[];
  isReady: boolean;
  stale: boolean;
  revision: number;
  lockedByRepo: string | null;
  blockerReason: string | null;
  archived_at?: string | null;
  handoff?: LocalTask["handoff"];
}

export interface ServiceCapabilities {
  readonly allowCrud?: boolean;
  readonly embeddingClient?: EmbeddingClient;
  readonly runtime?: RuntimeContext | (() => RuntimeContext | undefined);
  /** Preview (`--dry-run`): reads only; any database write, including a migration, is refused. */
  readonly readOnly?: boolean;
}

export interface ServiceContext {
  readonly repoRoot: string;
  readonly config: CatenextConfig;
  readonly caller: "human" | "agent";
  readonly stateFile: string;
  readonly store: LocalStore;
  readonly capabilities: ServiceCapabilities;
  resolveRuntime(): RuntimeContext | undefined;
}

export interface WorkflowContext {
  readonly project: LocalProject;
  readonly config: CatenextConfig;
  readonly root: string;
  readonly db: DatabaseSync;
  readonly now: number;
  readonly iso: string;
  readonly repo: string;
  readonly caller: "human" | "agent";
  readonly tasks: Map<string, LocalTask>;
  readonly embeddingClient?: EmbeddingClient;
  readonly runtime?: RuntimeContext;
  readonly dirty: () => void;
  recordEvent(event: Omit<NewTaskEvent, "created_at">): void;
  pushRun(run: EpicRun): void;
  stageEpicApproval?(approval: EpicApproval): void;
}

export const directives = [
  ...GENERAL_RULES,
  "Jangan edit file state Catenext langsung; gunakan tool MCP atau CLI.",
  "Satu task per sesi. Claim dengan worktree terpisah bila monorepo atau bila beberapa subagent berjalan paralel.",
  "Commit hanya di worktree/branch kerja; jangan merge default/main sebagai subagent. Serahkan via complete_handoff; orchestrator + manusia pilih PR atau merge.",
  "Selesaikan task lewat persetujuan lokal yang eksplisit. Catenext tidak memverifikasi merge PR.",
];

export function fail(code: string, message: string, details?: unknown): never {
  throw new LocalServiceError(code, message, details);
}

/** Narrows required epic_run fields whose presence is enforced by EpicRunInput.superRefine. */
export function requireEpicRunField(value: string | undefined, message: string): string {
  if (!value) fail("invalid_input", message);
  return value;
}

/** UUIDv5 with the project UUID as namespace. Alias remains the persisted identity. */
export function projectPersonaId(projectId: string, alias: string): string {
  const bytes = createHash("sha1")
    .update(Buffer.from(projectId.replaceAll("-", ""), "hex"))
    .update(`catenext:persona:${alias}`)
    .digest();
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function sameStringList(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

export function computeApprovalSnapshot(
  projectId: string,
  task: LocalTask,
  action: ApprovalAction,
  latestEventId: number | null,
): string {
  const { lease: _lease, review, ...content } = task;
  const { lease: _reviewLease, ...reviewContent } = review ?? {};
  // Ignore transient leases; membership of dependencies matters, not their read order.
  return createHash("sha256")
    .update(
      JSON.stringify([
        projectId,
        action,
        latestEventId,
        { ...content, dependencies: [...content.dependencies].sort() },
        reviewContent,
      ]),
    )
    .digest("hex");
}

export async function ensurePrivateStateFile(existed: boolean, stateFile: string): Promise<void> {
  if (!existed && process.platform !== "win32" && existsSync(stateFile)) {
    await chmod(stateFile, 0o600);
  }
}
