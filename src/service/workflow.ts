import type { DatabaseSync } from "node:sqlite";
import {
  type CatenextConfig,
  HANDOFF_LIMITS,
  type RuntimeContext,
  SYMBOL_REFERENCES_MAX_BYTES,
} from "@catenext/shared";
import type { ApprovalAction } from "../core/approval-policy.js";
import { DEFAULT_VERIFY_MAX_BYTES, hasAnsi, truncateVerifyOutput } from "../core/log-truncator.js";
import { scrubText } from "../core/scrubber.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import { queryGraphNeighbors, symbolSearch } from "../db/graph-index.js";
import { analyzeGraphImpact, summarizeProjectGraph } from "../db/graph-summary.js";
import type { NewTaskEvent } from "../db/task-events.js";
import { buildCodeMap, findFiles, querySymbolReferences } from "../graph/query.js";
import { buildInterviewSetup } from "../init/interview.js";
import { prepareReviewPullRequest } from "../review/workflow.js";
import type { EmbeddingClient } from "../search/embeddings-client.js";
import { loadCatalogSkill, saveSkill } from "../skills/index.js";
import { getProjectBoard } from "./board.js";
import { approvalPreview, pendingApprovalCards, sessionBriefFromWorkflow } from "./brief.js";
import { getProjectContext, graphFreshness, graphRootDirs, manageRoots } from "./context.js";
import { archiveDocument, getDocument, restoreDocument, saveDocument } from "./docs.js";
import { createEpic, epicSummaries } from "./epic.js";
import { listPersonas, removePersona, upsertPersona } from "./personas.js";
import { searchContext } from "./search.js";
import {
  applyElicitationDecisionInWorkflow,
  createTasks,
  manageTask,
  readyByDeps,
  readyTasks,
} from "./tasks.js";
import { fail, type Handlers, type Parsed, type WorkflowContext } from "./types.js";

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
    };
  }

  private recordEvent(event: Omit<NewTaskEvent, "created_at">): void {
    this.events.push({ ...event, created_at: this.iso });
  }

  drainEvents(): NewTaskEvent[] {
    return this.events.splice(0);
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

  reviewPullRequest({ request }: Parsed<"review_pull_request">) {
    return prepareReviewPullRequest(request, {
      project: this.project,
      tasks: this.tasks,
      repoRoot: this.root,
      repo: this.repo,
      iso: this.iso,
    });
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
    remove_persona: (input) => removePersona(this.ctx, input, (t) => t.delegation),
    get_project_board: (input) =>
      getProjectBoard(
        this.ctx,
        input,
        (t) => readyByDeps(this.ctx, t),
        (t) => t.delegation,
      ),
    get_project_context: (input) =>
      getProjectContext(this.ctx, input, (inp, lim) => readyTasks(this.ctx, inp, lim)),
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
    request_approval: () =>
      fail("elicitation_unsupported", "request_approval must be invoked via MCP server."),
  };
}
