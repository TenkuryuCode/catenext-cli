import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  ApprovalCardOutcome,
  CatenextConfig,
  McpToolName,
  McpToolOutput,
  RuntimeContext,
  SetDependenciesInput,
  UpdateEpicInput,
  UpdateTaskInput,
} from "@catenext/shared";
import type { z } from "zod";
import type { ApprovalAction } from "../core/approval-policy.js";
import { ConfigError, readConfig } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { scrubText } from "../core/scrubber.js";
import type { LocalPermission, LocalTask } from "../core/state.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import { LocalStore } from "../db/store.js";
import {
  insertTaskEvents,
  type ReadTaskEventsOptions,
  type TaskEventRecord,
} from "../db/task-events.js";
import { isAutoReindexDisabled } from "../graph/auto-reindex.js";
import type { UpsertEpicSummaryInput } from "../retention/index.js";
import { approvalSnapshot, type PendingApprovalCard } from "./brief.js";
import { AUTO_REINDEX_LOCK_TIMEOUT_MS, autoReindexStaleGraph } from "./brief-hints.js";
import { callServiceTool } from "./call-tool.js";
import { ensureSeed } from "./context.js";
import {
  archiveDoneEpics,
  archiveEpic,
  createRoadmapFromIdea,
  deleteEpic,
  type FeatureRoadmapInput,
  type FeatureRoadmapResult,
  gcProjectService,
  getEpicSummary,
  type RoadmapScopeChangeInput,
  type RoadmapScopeChangeResult,
  restoreEpic,
  saveEpicSummary,
  updateEpic,
  updateRoadmapOnScopeChange,
} from "./epic.js";
import {
  grantPermission,
  listPermissions,
  revokePermission,
  setPermissions,
} from "./permissions.js";
import { cancelTask, setTaskDependencies, updateTask } from "./task-crud.js";
import {
  ensurePrivateStateFile,
  fail,
  type ServiceCapabilities,
  type ServiceContext,
} from "./types.js";
import { LocalWorkflow } from "./workflow.js";

export type {
  FeatureRoadmapInput,
  FeatureRoadmapResult,
  RoadmapScopeChangeInput,
  RoadmapScopeChangeResult,
} from "./epic.js";
export type { ReadTaskEventsOptions, TaskEventRecord };
export { LocalServiceError };

function readHandoffFreshnessHints(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): { filesModified: string[]; commitSha?: string } {
  const row = db
    .prepare("SELECT handoff_json FROM tasks WHERE project_id = ? AND id = ?")
    .get(projectId, taskId) as { handoff_json: string | null } | undefined;
  if (!row?.handoff_json) return { filesModified: [] };
  try {
    const parsed = JSON.parse(row.handoff_json) as {
      files_modified?: unknown;
      last_commit_hash?: unknown;
    };
    const filesModified = Array.isArray(parsed.files_modified)
      ? parsed.files_modified.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
        )
      : [];
    const commitSha =
      typeof parsed.last_commit_hash === "string" && parsed.last_commit_hash.trim().length > 0
        ? parsed.last_commit_hash.trim()
        : undefined;
    return { filesModified, commitSha };
  } catch {
    return { filesModified: [] };
  }
}

/** Shared local orchestration boundary for standalone CLI and MCP processes. */
export class LocalService {
  readonly stateFile: string;
  private readonly store: LocalStore;
  private readonly ctx: ServiceContext;

  /**
   * `human` = CLI lokal (default). `agent` = stdio MCP. Aksi persetujuan manusia (approve,
   * approve_plan) hanya boleh dari `human`; ini ditentukan oleh jalur pemanggil, bukan input.
   */
  constructor(
    private readonly repoRoot: string,
    private readonly config: CatenextConfig,
    private readonly caller: "human" | "agent" = "human",
    private readonly capabilities: ServiceCapabilities = {},
  ) {
    this.stateFile = resolve(repoRoot, config.state_file ?? ".catenext/catenext.sqlite");
    this.store = new LocalStore(this.stateFile, { readOnly: capabilities.readOnly });
    this.ctx = {
      repoRoot: this.repoRoot,
      config: this.config,
      caller: this.caller,
      stateFile: this.stateFile,
      store: this.store,
      capabilities: this.capabilities,
      resolveRuntime: () => this.resolveRuntime(),
    };
  }

  private resolveRuntime(): RuntimeContext | undefined {
    const rt = this.capabilities.runtime;
    return typeof rt === "function" ? rt() : rt;
  }

  getConfig(): CatenextConfig {
    return this.config;
  }

  getRepoRoot(): string {
    return this.repoRoot;
  }

  /** Read-only pre-check for `catenext task|review approve`; never registered as an MCP tool. */
  async approvalPreview(taskId: string, action: ApprovalAction) {
    if (this.caller !== "human")
      fail("human_approval_required", "Approval preview requires a trusted local host.");
    return await this.store.read(this.config.project_id, (project, db) =>
      new LocalWorkflow(
        project,
        this.config,
        this.repoRoot,
        db,
        Date.now(),
        () => {
          throw new Error("Unexpected state mutation in approval preview");
        },
        this.caller,
        undefined,
        this.resolveRuntime(),
      ).approvalPreview(taskId, action),
    );
  }

  /**
   * Re-read `.catenext/config.yaml` on every call (fail closed on ConfigError/unreadable config)
   * and enforce `approval.mode === "chat"`.
   */
  async assertChatApprovalEnabled(): Promise<CatenextConfig> {
    let freshConfig: CatenextConfig;
    try {
      freshConfig = await readConfig(this.repoRoot);
    } catch (err) {
      if (err instanceof ConfigError) fail("chat_approval_disabled", err.message);
      fail(
        "chat_approval_disabled",
        `Gagal membaca .catenext/config.yaml: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if ((freshConfig.approval?.mode ?? "terminal") !== "chat") {
      fail(
        "chat_approval_disabled",
        "Chat approval is disabled. Run `catenext approval mode chat` in your terminal, or use the 1/2/3 chat flow.",
      );
    }
    return freshConfig;
  }

  /**
   * Load pending approval card(s) for MCP elicitation after enforcing `approval.mode === "chat"`.
   * Single `taskId` validates DRAFT/NEEDS_REVIEW; `all: true` returns up to 10 pending cards.
   */
  async prepareElicitationCards(opts: {
    taskId?: string;
    all?: boolean;
  }): Promise<PendingApprovalCard[]> {
    const freshConfig = await this.assertChatApprovalEnabled();
    if (opts.taskId !== undefined) {
      const taskId = opts.taskId;
      return await this.store.read(freshConfig.project_id, (project, db) => {
        const wf = new LocalWorkflow(
          project,
          freshConfig,
          this.repoRoot,
          db,
          Date.now(),
          () => {
            throw new Error("Unexpected state mutation in elicitation card preparation");
          },
          this.caller,
          undefined,
          this.resolveRuntime(),
        );
        const task =
          wf.tasks.get(taskId) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
        if (task.archived_at) fail("already_archived", "Restore epic before approving task.");
        if (task.stale) {
          fail("snapshot_changed", "Task ditandai stale. Tinjau ulang dan minta persetujuan baru.");
        }
        const action: ApprovalAction =
          task.status === "DRAFT"
            ? "approve_plan"
            : task.status === "NEEDS_REVIEW"
              ? "approve"
              : fail(
                  "invalid_transition",
                  `Task berstatus ${task.status}; hanya DRAFT atau NEEDS_REVIEW yang dapat disetujui.`,
                );
        const h = task.handoff;
        const card: PendingApprovalCard = {
          task_id: task.id,
          title: task.title,
          status: task.status,
          action,
          snapshot: approvalSnapshot(db, freshConfig.project_id, task, action),
          summary: task.instruction,
          ...(task.verify_command ? { verify_command: task.verify_command } : {}),
          ...(h
            ? {
                handoff: {
                  branch: h.git_branch,
                  commit: h.last_commit_hash,
                  ...(h.verification_command
                    ? { verification_command: h.verification_command }
                    : {}),
                  notes: h.notes_for_next_agent,
                  files_modified: h.files_modified,
                },
              }
            : {}),
        };
        return [card];
      });
    }
    if (!opts.all) {
      fail("invalid_input", "Berikan `task_id` atau `all: true`.");
    }
    return await this.store.read(freshConfig.project_id, (project, db) =>
      new LocalWorkflow(
        project,
        freshConfig,
        this.repoRoot,
        db,
        Date.now(),
        () => {
          throw new Error("Unexpected state mutation in elicitation card queue");
        },
        this.caller,
        undefined,
        this.resolveRuntime(),
      )
        .pendingApprovalCards()
        .slice(0, 10),
    );
  }

  /**
   * Dedicated elicitation write method (separate from `manage_task` which stays agent-locked).
   * Re-reads config, enforces `approval.mode === "chat"`, and re-checks snapshot & status in SQLite.
   */
  async applyElicitationDecision(input: {
    taskId: string;
    action: ApprovalAction;
    ifSnapshot: string;
    decision: "approve" | "revise" | "skip";
    feedback?: string;
    runtime?: RuntimeContext;
  }): Promise<ApprovalCardOutcome> {
    if (input.decision === "skip") {
      return {
        task_id: input.taskId,
        action: input.action,
        status: "skipped",
      };
    }
    const freshConfig = await this.assertChatApprovalEnabled();
    return await this.runDecisionTransaction(freshConfig, { ...input, decision: input.decision });
  }

  /**
   * Local human-host decision (used by `catenext ui` on loopback with CSRF & snapshot checks).
   * Never callable from `agent` MCP context.
   */
  async applyHumanDecision(input: {
    taskId: string;
    action: ApprovalAction;
    ifSnapshot: string;
    decision: "approve" | "revise";
    feedback?: string;
    runtime?: RuntimeContext;
  }): Promise<ApprovalCardOutcome> {
    if (this.caller !== "human")
      fail("human_approval_required", "Approval requires a trusted local human host.");
    const freshConfig = await readConfig(this.repoRoot);
    return await this.runDecisionTransaction(freshConfig, input);
  }

  private async runDecisionTransaction(
    freshConfig: CatenextConfig,
    input: {
      taskId: string;
      action: ApprovalAction;
      ifSnapshot: string;
      decision: "approve" | "revise";
      feedback?: string;
      runtime?: RuntimeContext;
    },
  ): Promise<ApprovalCardOutcome> {
    const feedback =
      input.decision === "revise" ? scrubText(input.feedback?.trim() ?? "") : undefined;
    if (input.decision === "revise" && (!feedback || feedback.length < 5)) {
      fail("invalid_input", "Feedback revisi minimal 5 karakter.");
    }
    const existed = existsSync(this.stateFile);
    const outcome = await this.store.transaction(
      freshConfig.project_id,
      freshConfig.repo_name,
      async (project, dirty, db, afterSave) => {
        const wf = new LocalWorkflow(
          project,
          freshConfig,
          this.repoRoot,
          db,
          Date.now(),
          dirty,
          "human",
          undefined,
          input.runtime ?? this.resolveRuntime(),
        );
        const outcome = await wf.applyElicitationDecision({
          taskId: input.taskId,
          action: input.action,
          ifSnapshot: input.ifSnapshot,
          decision: input.decision,
          feedback,
          runtime: input.runtime ?? this.resolveRuntime(),
        });
        const events = wf.drainEvents();
        if (events.length > 0)
          afterSave((txDb) => insertTaskEvents(txDb, freshConfig.project_id, events));
        return outcome;
      },
    );
    await ensurePrivateStateFile(existed, this.stateFile);
    if (input.decision === "approve" && input.action === "approve" && !isAutoReindexDisabled()) {
      await this.tryAutoReindexAfterApprove(freshConfig, input.taskId);
    }
    return outcome;
  }

  private async tryAutoReindexAfterApprove(config: CatenextConfig, taskId: string): Promise<void> {
    if (!existsSync(this.stateFile)) return;
    try {
      const projectId = config.project_id;
      const store = new LocalStore(this.stateFile, {
        lockTimeoutMs: AUTO_REINDEX_LOCK_TIMEOUT_MS,
      });
      const check = await store.inspect((db) => {
        db.exec("PRAGMA busy_timeout = 0");
        const indexed = db
          .prepare("SELECT 1 FROM files WHERE project_id = ? LIMIT 1")
          .get(projectId);
        if (!indexed) return undefined;
        const rootRows = db
          .prepare("SELECT id, path FROM workspace_roots WHERE project_id = ? ORDER BY path, id")
          .all(projectId) as Array<{ id: string; path: string }>;
        const graphRoots = [
          { rootId: null, dir: this.repoRoot },
          ...rootRows.map((r) => ({ rootId: r.id, dir: r.path })),
        ];
        const hints = readHandoffFreshnessHints(db, projectId, taskId);
        return {
          graphRoots,
          freshness: checkGraphFreshness(db, projectId, graphRoots, {
            ttlMs: 0,
            candidateFiles: hints.filesModified,
            commitSha: hints.commitSha,
          }),
        };
      });
      if (check?.freshness.stale) {
        await autoReindexStaleGraph(
          { config, store, stateFile: this.stateFile },
          check.graphRoots,
          check.freshness,
        );
      }
    } catch {
      // Best-effort post-approval reindex: never fail an already-committed approval.
    }
  }

  /** Seed default personas/docs/permissions once (idempotent). */
  async ensureSeed(
    options: {
      platforms?: string[];
      locale?: string;
      personaSeed?: "matched" | "all" | "minimal" | "none" | "default";
      stack?: string[];
    } = {},
  ): Promise<void> {
    return ensureSeed(this.ctx, options);
  }

  /** Read task audit log entries via read-only SQLite query. */
  async readTaskEvents(options: ReadTaskEventsOptions = {}): Promise<TaskEventRecord[]> {
    return this.store.readTaskEvents(this.config.project_id, options);
  }

  async listPermissions(): Promise<LocalPermission[]> {
    return listPermissions(this.ctx);
  }

  async setPermissions(action: string, principals: string[]): Promise<LocalPermission[]> {
    return setPermissions(this.ctx, action, principals);
  }

  async grantPermission(action: string, principal: string): Promise<LocalPermission[]> {
    return grantPermission(this.ctx, action, principal);
  }

  async revokePermission(action: string, principal: string): Promise<LocalPermission[]> {
    return revokePermission(this.ctx, action, principal);
  }

  async updateEpic(epicId: string, input: z.input<typeof UpdateEpicInput>) {
    return updateEpic(this.ctx, epicId, input);
  }

  async deleteEpic(epicId: string) {
    return deleteEpic(this.ctx, epicId);
  }

  async getEpicSummary(epicId: string) {
    return getEpicSummary(this.ctx, epicId);
  }

  async saveEpicSummary(
    epicId: string,
    input: Omit<z.input<typeof UpsertEpicSummaryInput>, "epic_id"> = {},
  ) {
    return saveEpicSummary(this.ctx, epicId, input);
  }

  async archiveEpic(epicId: string, options: { dry_run?: boolean } = {}) {
    return archiveEpic(this.ctx, epicId, options);
  }

  async restoreEpic(epicId: string) {
    return restoreEpic(this.ctx, epicId);
  }

  async archiveDoneEpics(options: { keep?: number; dry_run?: boolean } = {}) {
    return archiveDoneEpics(this.ctx, options);
  }

  async gc(options: { dry_run?: boolean; compact_history?: boolean } = {}) {
    return gcProjectService(this.ctx, options);
  }

  async updateTask(taskId: string, input: z.input<typeof UpdateTaskInput>): Promise<LocalTask> {
    return updateTask(this.ctx, taskId, input);
  }

  async cancelTask(taskId: string) {
    return cancelTask(this.ctx, taskId);
  }

  async setTaskDependencies(taskId: string, input: z.input<typeof SetDependenciesInput>) {
    return setTaskDependencies(this.ctx, taskId, input);
  }

  async createRoadmapFromIdea(input: FeatureRoadmapInput): Promise<FeatureRoadmapResult> {
    return createRoadmapFromIdea(this.ctx, input);
  }

  async updateRoadmapOnScopeChange(
    input: RoadmapScopeChangeInput,
  ): Promise<RoadmapScopeChangeResult> {
    return updateRoadmapOnScopeChange(this.ctx, input);
  }

  async callTool<K extends McpToolName>(
    name: K,
    input: unknown,
    local?: {
      approvalSnapshot?: K extends "manage_task" ? string : never;
    },
  ): Promise<McpToolOutput<K>> {
    return callServiceTool(this.ctx, name, input, local);
  }
}
