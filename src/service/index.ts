import { existsSync } from "node:fs";
import { resolve } from "node:path";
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
import { IdSchema } from "@catenext/shared";
import type { z } from "zod";
import type { ApprovalAction } from "../core/approval-policy.js";
import { ConfigError, readConfig } from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { scrubText } from "../core/scrubber.js";
import type { LocalPermission, LocalTask } from "../core/state.js";
import { LocalStore } from "../db/store.js";
import {
  insertTaskEvents,
  type ReadTaskEventsOptions,
  type TaskEventRecord,
} from "../db/task-events.js";
import { type EpicRun, epicRunAction, previewRun, readRun, saveRun } from "../epic-run/index.js";
import type { UpsertEpicSummaryInput } from "../retention/index.js";
import {
  type ApprovalCardHeader,
  formatTestScopedCard,
  resolveTestScopedArgv,
  runTestScoped,
  type TestScopedResult,
  type TestScopedRunner,
} from "../review/test-scoped.js";
import { resolveRepoDefaultBranch } from "../review/workflow.js";
import { cleanupAfterEpicApproval } from "../worktrees/lifecycle.js";
import { approvalSnapshot, type PendingApprovalCard } from "./brief.js";
import { callServiceTool } from "./call-tool.js";
import { claimWithWorktree } from "./claim-worktree.js";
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

export interface ReviewTestScopedOptions {
  sha?: string;
  base?: string;
  cmd?: readonly string[];
  setup?: boolean;
  timeoutS?: number;
  keep?: boolean;
  runner?: TestScopedRunner;
}

export interface ReviewTestScopedReport {
  card: ApprovalCardHeader;
  result: TestScopedResult;
  approval_card: string[];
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
   * Orchestrator / human host: run `test_scoped` on the task's handoff SHA in a clean detached
   * worktree (outside SQLite locks) and format the `APPROVAL NEEDED` card with SHA, diff, and
   * test summary. Never approves or mutates task state.
   */
  async reviewTestScoped(
    taskId: string,
    opts: ReviewTestScopedOptions = {},
  ): Promise<ReviewTestScopedReport> {
    if (this.caller !== "human")
      fail("human_approval_required", "test_scoped preview requires a trusted local host.");
    if (!IdSchema.safeParse(taskId).success)
      fail("invalid_input", "task_id harus UUID task yang valid.");
    const loaded = await this.store.read(this.config.project_id, (project, db) => {
      const task =
        project.tasks.find((t) => t.id === taskId) ??
        fail("not_found", "Task tidak ditemukan di proyek ini.");
      if (task.archived_at) fail("already_archived", "Restore epic before reviewing task.");
      if (!task.handoff) {
        fail("invalid_transition", "Task belum memiliki handoff untuk menjalankan test_scoped.");
      }
      const sha = task.review?.ref.head_sha ?? task.handoff.last_commit_hash;
      if (opts.sha !== undefined && opts.sha !== sha) {
        fail("stale_commit", "SHA handoff sudah berubah; muat ulang kartu review terbaru.");
      }
      const baseBranch =
        opts.base ??
        task.review?.ref.base_branch ??
        task.handoff.pull_request?.base_branch ??
        task.branch?.base_branch ??
        resolveRepoDefaultBranch(this.repoRoot);
      const snapshot =
        task.status === "NEEDS_REVIEW"
          ? approvalSnapshot(db, this.config.project_id, task, "approve")
          : undefined;
      const card: ApprovalCardHeader = {
        task_id: task.id,
        title: task.title,
        status: task.status,
        ...(snapshot ? { snapshot } : {}),
        branch: task.handoff.git_branch,
        verification_command: task.handoff.verification_command,
      };
      return {
        card,
        sha,
        baseBranch,
        handoffFiles: [...task.handoff.files_modified],
        ...(task.scope_files ? { scopeFiles: [...task.scope_files] } : {}),
      };
    });
    const argv = resolveTestScopedArgv(this.config, opts.cmd);
    if (!argv?.length) {
      fail(
        "invalid_input",
        "Perintah test_scoped tidak ditemukan: isi project_context.commands.test_scoped atau pakai --cmd.",
      );
    }
    const result = await runTestScoped({
      repoRoot: this.repoRoot,
      sha: loaded.sha,
      baseBranch: loaded.baseBranch,
      argv,
      handoffFiles: loaded.handoffFiles,
      ...(loaded.scopeFiles ? { scopeFiles: loaded.scopeFiles } : {}),
      taskId,
      config: this.config,
      ...(opts.setup !== undefined ? { setup: opts.setup } : {}),
      ...(opts.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}),
      ...(opts.keep !== undefined ? { keep: opts.keep } : {}),
      ...(opts.runner ? { runner: opts.runner } : {}),
    });
    return {
      card: loaded.card,
      result,
      approval_card: formatTestScopedCard(loaded.card, result),
    };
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
    const { outcome, approval } = await this.store.transaction(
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
        const approval = wf.drainEpicApproval();
        if (approval) afterSave(approval.apply);
        return { outcome, approval };
      },
    );
    await ensurePrivateStateFile(existed, this.stateFile);
    const message =
      approval && (await cleanupAfterEpicApproval(this.repoRoot, freshConfig, approval));
    return message ? { ...outcome, message } : outcome;
  }

  /** Local trusted-host boundary. Deliberately not registered as an MCP tool. */
  async epicRun(epic: string, raw: z.input<typeof epicRunAction>) {
    if (this.caller !== "human")
      fail("human_approval_required", "Epic runs require a trusted local host.");
    const parsed = epicRunAction.safeParse(raw);
    if (!IdSchema.safeParse(epic).success || !parsed.success)
      fail("invalid_input", "Invalid epic run input.");
    const options = parsed.data;
    if (
      (options.action === "preview" || options.action === "start") &&
      scrubText(options.check) !== options.check
    ) {
      fail("invalid_input", "Verification command must not contain credentials.");
    }
    if (options.action === "review") options.feedback = scrubText(options.feedback);
    if (options.action === "pause") options.reason = scrubText(options.reason);
    const projectId = this.config.project_id;
    if (options.action === "preview") {
      return this.store.read(projectId, (project, db) =>
        previewRun(this.repoRoot, this.config, project, db, epic, options),
      );
    }
    return this.store.transaction(
      projectId,
      this.config.repo_name,
      (project, dirty, db, afterSave) => {
        const tools = new LocalWorkflow(
          project,
          this.config,
          this.repoRoot,
          db,
          Date.now(),
          dirty,
          this.caller,
        );
        let run = readRun(db, projectId, epic);
        if (run && run.plan.repo !== this.config.repo_name)
          fail("wrong_repo", "Run belongs to another repo.");
        const persist = (state: EpicRun) => {
          const events = tools.drainEvents();
          afterSave((tx) => {
            saveRun(tx, projectId, state);
            insertTaskEvents(tx, projectId, events);
          });
        };
        if (options.action === "start") {
          if (run) {
            if (
              run.snapshot === options.snapshot &&
              run.plan.base === options.base &&
              run.plan.check === options.check &&
              run.status !== "CLOSED"
            )
              return tools.runView(run);
            fail(
              "run_state",
              "Epic already has a local run. Start a new epic for a new authorization.",
            );
          }
          if (
            db
              .prepare("SELECT 1 FROM epic_runs WHERE project_id = ? AND repo = ? AND closed = 0")
              .get(projectId, this.config.repo_name)
          ) {
            fail("run_state", "Close the existing local run before starting another in this repo.");
          }
          const preview = previewRun(this.repoRoot, this.config, project, db, epic, options);
          if (options.snapshot !== preview.snapshot)
            fail("stale_approval", "Plan changed since preview. Request fresh confirmation.");
          run = tools.startRun(preview.plan, preview.snapshot);
          persist(run);
          return tools.runView(run);
        }
        if (!run) fail("not_found", "No local run for this epic.");
        const before = JSON.stringify(run);
        tools.advanceRun(run, options);
        if (before !== JSON.stringify(run)) persist(run);
        return tools.runView(run);
      },
    );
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
      beforeClaim?: K extends "claim_task" ? () => Promise<void> : never;
      approvalSnapshot?: K extends "manage_task" ? string : never;
    },
  ): Promise<McpToolOutput<K>> {
    if (name === "claim_task") {
      const out = await claimWithWorktree(
        this.ctx,
        input,
        local?.beforeClaim,
        (next, beforeClaim, epicClaim) =>
          callServiceTool(this.ctx, "claim_task", next, { beforeClaim, epicClaim }),
      );
      return out as McpToolOutput<K>;
    }
    return callServiceTool(this.ctx, name, input, local);
  }
}
