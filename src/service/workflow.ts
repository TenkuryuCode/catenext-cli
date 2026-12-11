import type { DatabaseSync } from "node:sqlite";
import {
  type CatenextConfig,
  HANDOFF_LIMITS,
  type McpToolName,
  type RuntimeContext,
  resolveLeaseMs,
  SYMBOL_REFERENCES_MAX_BYTES,
} from "@catenext/shared";
import type { z } from "zod";
import type { ApprovalAction } from "../core/approval-policy.js";
import { DEFAULT_VERIFY_MAX_BYTES, hasAnsi, truncateVerifyOutput } from "../core/log-truncator.js";
import { scrubText } from "../core/scrubber.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import { queryGraphNeighbors, symbolSearch } from "../db/graph-index.js";
import { analyzeGraphImpact, summarizeProjectGraph } from "../db/graph-summary.js";
import type { NewTaskEvent } from "../db/task-events.js";
import type { EpicRun, epicRunAction } from "../epic-run/index.js";
import { buildCodeMap, findFiles, querySymbolReferences } from "../graph/query.js";
import { buildInterviewSetup } from "../init/interview.js";
import type { EmbeddingClient } from "../search/embeddings-client.js";
import { loadCatalogSkill, saveSkill } from "../skills/index.js";
import {
  plannedOverlapsForTasks,
  readWorktreeStatus,
  snapshotWorktreeLeases,
} from "../worktrees/index.js";
import { getProjectBoard } from "./board.js";
import { approvalPreview, pendingApprovalCards, sessionBriefFromWorkflow } from "./brief.js";
import { claimTask, type PreparedEpicClaim, reviewPullRequest } from "./claim.js";
import { getProjectContext, graphFreshness, graphRootDirs, manageRoots } from "./context.js";
import { archiveDocument, getDocument, restoreDocument, saveDocument } from "./docs.js";
import { createEpic, epicSummaries } from "./epic.js";
import { advanceEpicRun, handleEpicRun, runView, startEpicRun } from "./epic-run.js";
import { leaseEnd, leaseMatches } from "./lease.js";
import { listPersonas, removePersona, upsertPersona } from "./personas.js";
import { searchContext } from "./search.js";
import {
  applyElicitationDecisionInWorkflow,
  createTasks,
  manageTask,
  readyByDeps,
  readyTasks,
  taskSummary,
} from "./tasks.js";
import {
  type EpicApproval,
  fail,
  type Handlers,
  type Parsed,
  type WorkflowContext,
} from "./types.js";

/**
 * Normalize oversized or ANSI-polluted verification evidence (`verification_output` or
 * `verification_command`) so handoff payloads stay compact, scrubbed, and high-signal.
 */
export function normalizeVerificationEvidence(
  raw: string | null | undefined,
  maxBytes: number = DEFAULT_VERIFY_MAX_BYTES,
): string | null {
  if (raw == null) return null;
  if (Buffer.byteLength(raw, "utf8") > maxBytes || hasAnsi(raw)) {
    return truncateVerifyOutput(raw, { maxBytes });
  }
  return scrubText(raw);
}

export class LocalWorkflow {
  readonly tasks: Map<string, LocalTask>;
  readonly repo: string;
  readonly iso: string;
  private readonly events: NewTaskEvent[] = [];
  private readonly runs: EpicRun[] = [];
  private epicApproval?: EpicApproval;
  private readonly ctx: WorkflowContext;

  constructor(
    readonly project: LocalProject,
    readonly config: CatenextConfig,
    readonly root: string,
    readonly db: DatabaseSync,
    readonly now: number,
    readonly dirty: () => void,
    readonly caller: "human" | "agent" = "human",
    readonly embeddingClient?: EmbeddingClient,
    readonly runtime?: RuntimeContext,
  ) {
    this.tasks = new Map(project.tasks.map((task) => [task.id, task]));
    this.repo = config.repo_name;
    this.iso = new Date(now).toISOString();
    this.ctx = {
      project: this.project,
      config: this.config,
      root: this.root,
      db: this.db,
      now: this.now,
      iso: this.iso,
      repo: this.repo,
      caller: this.caller,
      tasks: this.tasks,
      embeddingClient: this.embeddingClient,
      runtime: this.runtime,
      dirty: this.dirty,
      recordEvent: (event) => this.recordEvent(event),
      pushRun: (run) => this.runs.push(run),
      stageEpicApproval: (approval) => {
        this.epicApproval = approval;
      },
    };
  }

  private recordEvent(event: Omit<NewTaskEvent, "created_at">): void {
    this.events.push({ ...event, created_at: this.iso });
  }

  drainEvents(): NewTaskEvent[] {
    return this.events.splice(0);
  }

  drainRuns(): EpicRun[] {
    return this.runs.splice(0);
  }

  drainEpicApproval(): EpicApproval | undefined {
    const approval = this.epicApproval;
    delete this.epicApproval;
    return approval;
  }

  private activeLease(task: LocalTask): LocalTask["lease"] | undefined {
    if (!task.lease) return undefined;
    return Date.parse(task.lease.expiresAt) > this.now ? task.lease : undefined;
  }

  startRun(plan: EpicRun["plan"], snapshot: string): EpicRun {
    return startEpicRun(this.ctx, plan, snapshot, (taskId) => {
      this.manageTask({ action: "approve_plan", task_id: taskId });
    });
  }

  advanceRun(
    run: EpicRun,
    options: Exclude<z.output<typeof epicRunAction>, { action: "preview" | "start" }>,
  ) {
    advanceEpicRun(this.ctx, run, options);
  }

  runView(run: EpicRun) {
    return runView(this.ctx, run);
  }

  /** Only the exact lease_id holder renews its own lease; expired leases are returned first. */
  tick(leaseId: string | undefined, name: McpToolName): void {
    for (const task of this.tasks.values()) {
      const lease = task.lease;
      if (task.review?.lease && Date.parse(task.review.lease.expiresAt) <= this.now) {
        delete task.review.lease;
        this.dirty();
      }
      if (!lease) continue;
      // Lease expired TIDAK langsung dilepas: holder yang sama masih boleh menyerahkan
      // pekerjaan (handoff terlambat) sampai ada claim baru yang menggantikannya.
      if (
        Date.parse(lease.expiresAt) > this.now &&
        name !== "claim_task" &&
        leaseId !== undefined &&
        leaseMatches(lease.id, leaseId) &&
        lease.repo === this.repo
      ) {
        lease.expiresAt = leaseEnd(this.now, resolveLeaseMs(this.config));
        this.dirty();
      }
    }
  }

  /** Normalize handoff `verification_command` and `verification_output` if oversized or ANSI-polluted. */
  normalizeHandoffVerifyEvidence<
    T extends { verification_command?: string | null; verification_output?: string | null },
  >(handoff: T): T {
    const next = { ...handoff };
    if (typeof next.verification_command === "string") {
      next.verification_command = normalizeVerificationEvidence(
        next.verification_command,
        HANDOFF_LIMITS.maxVerificationCommandLength,
      );
    }
    if (typeof next.verification_output === "string") {
      next.verification_output = normalizeVerificationEvidence(
        next.verification_output,
        DEFAULT_VERIFY_MAX_BYTES,
      );
    }
    return next;
  }

  approvalPreview(taskId: string, action: ApprovalAction) {
    return approvalPreview(this.ctx, taskId, action);
  }

  pendingApprovalCards() {
    return pendingApprovalCards(this.ctx);
  }

  sessionBrief(verbose: boolean) {
    return sessionBriefFromWorkflow(this.ctx, verbose);
  }

  reviewPullRequest(input: Parsed<"review_pull_request">) {
    return reviewPullRequest(this.ctx, input);
  }

  claim(input: Parsed<"claim_task">, prepared?: PreparedEpicClaim) {
    return claimTask(this.ctx, input, prepared);
  }

  manageTask(input: Parsed<"manage_task">, snapshot?: string) {
    return manageTask(this.ctx, input, snapshot);
  }

  applyElicitationDecision(input: {
    taskId: string;
    action: ApprovalAction;
    ifSnapshot: string;
    decision: "approve" | "revise";
    feedback?: string;
    runtime?: RuntimeContext;
  }) {
    return applyElicitationDecisionInWorkflow(this.ctx, input);
  }

  readonly handlers: Handlers = {
    create_epic: (input) => createEpic(this.ctx, input),
    list_epics: (input) => ({ epics: epicSummaries(this.project, input.include_archived) }),
    create_tasks: (input) => createTasks(this.ctx, input),
    manage_task: (input) => this.manageTask(input),
    list_personas: () => listPersonas(this.ctx),
    upsert_persona: (input) => upsertPersona(this.ctx, input),
    remove_persona: (input) => removePersona(this.ctx, input, (t) => this.activeLease(t)),
    get_project_board: (input) =>
      getProjectBoard(
        this.ctx,
        input,
        (t) => readyByDeps(this.ctx, t),
        (t) => this.activeLease(t),
      ),
    get_project_context: (input) =>
      getProjectContext(this.ctx, input, (inp, lim) => readyTasks(this.ctx, inp, lim)),
    get_ready_tasks: (input) => ({
      tasks: readyTasks(this.ctx, input, input.limit).map((task) => taskSummary(task)),
    }),
    get_document: (input) => getDocument(this.ctx, input),
    save_document: (input) => saveDocument(this.ctx, input),
    archive_document: (input) => archiveDocument(this.ctx, input),
    restore_document: (input) => restoreDocument(this.ctx, input),
    search_context: (input) => searchContext(this.ctx, input),
    load_skill: async ({ name, revision, source_id }) => {
      const skill = await loadCatalogSkill(this.root, name, {
        platforms: this.config.platforms,
        sourceId: source_id,
        revision,
      });
      return {
        name: skill.name,
        when_to_use: skill.when_to_use,
        content: skill.content,
        source_id: skill.source_id,
        source_kind: skill.source_kind,
        source_path: skill.source_path,
        ...(skill.collision ? { collision: true } : {}),
        ...(revision ? { revision } : {}),
      };
    },
    save_repo_skill: (input) => saveSkill(this.root, input, new Date(this.now)),
    interview_setup: (input) => buildInterviewSetup(this.root, input.step, this.config.stack ?? []),
    manage_roots: (input) => manageRoots(this.ctx, input),
    graph_neighbors: (input) =>
      queryGraphNeighbors(this.db, this.config.project_id, input, graphRootDirs(this.ctx)),
    symbol_search: (input) => {
      const rootDirs = graphRootDirs(this.ctx);
      return {
        hits: symbolSearch(this.db, this.config.project_id, input),
        ...graphFreshness(this.ctx, rootDirs),
      };
    },
    symbol_references: (input) => {
      const raw = querySymbolReferences(
        this.db,
        this.config.project_id,
        input,
        graphRootDirs(this.ctx),
      );
      const out = {
        ...raw,
        symbol: scrubText(raw.symbol),
        ...(raw.stale_reason !== undefined ? { stale_reason: scrubText(raw.stale_reason) } : {}),
        definitions: raw.definitions.map((def) => ({
          ...def,
          name: scrubText(def.name),
          path: scrubText(def.path),
        })),
        references: raw.references.map((ref) => ({
          ...ref,
          path: scrubText(ref.path),
          ...(ref.from_symbol !== undefined ? { from_symbol: scrubText(ref.from_symbol) } : {}),
          target: scrubText(ref.target),
        })),
      };
      while (Buffer.byteLength(JSON.stringify(out), "utf8") > SYMBOL_REFERENCES_MAX_BYTES) {
        out.truncated = true;
        if (out.references.length > 0) out.references.pop();
        else if (out.definitions.length > 0) out.definitions.pop();
        else break;
      }
      return out;
    },
    graph_summary: (input) =>
      summarizeProjectGraph(this.db, this.config.project_id, input, graphRootDirs(this.ctx)),
    graph_impact: (input) =>
      analyzeGraphImpact(this.db, this.config.project_id, input, graphRootDirs(this.ctx)),
    code_map: (input) =>
      buildCodeMap(this.db, this.config.project_id, input, graphRootDirs(this.ctx)),
    find_files: (input) => findFiles(this.db, this.config.project_id, input),
    worktree_status: (input) =>
      readWorktreeStatus(this.root, {
        leases: snapshotWorktreeLeases(this.project.tasks, this.config.repo_name),
        ...(input.merge_dry_run !== undefined ? { mergeDryRun: input.merge_dry_run } : {}),
        ...(input.planned
          ? { plannedOverlaps: plannedOverlapsForTasks(this.project.tasks, this.config.repo_name) }
          : {}),
      }),
    epic_run: (input) =>
      handleEpicRun(this.ctx, input, (taskId) => {
        this.manageTask({ action: "approve_plan", task_id: taskId });
      }),
    request_approval: () =>
      fail("elicitation_unsupported", "request_approval must be invoked via MCP server."),
  };
}
