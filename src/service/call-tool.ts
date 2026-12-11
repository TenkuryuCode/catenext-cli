import { existsSync } from "node:fs";
import {
  isMcpCrudTool,
  MCP_TOOLS,
  type McpToolName,
  type McpToolOutput,
  type ReviewResult,
} from "@catenext/shared";
import { requireHumanApproval, requireHumanEpicRunApproval } from "../core/approval-policy.js";
import { LocalServiceError } from "../core/errors.js";
import { DEFAULT_SCRUB_SKIP_KEYS, scrubDeep } from "../core/scrubber.js";
import { loadSessionBriefSlice } from "../db/project-codec.js";
import { insertTaskEvents } from "../db/task-events.js";
import { saveRun } from "../epic-run/index.js";
import { checkGraphFreshness } from "../graph/freshness.js";
import { microReindexModifiedFiles } from "../graph/micro-reindex.js";
import { readSymbol } from "../graph/read-symbol.js";
import { enrichReviewResult, type PreparedReviewResult } from "../review/workflow.js";
import { cleanupAfterEpicApproval } from "../worktrees/lifecycle.js";
import { formatBoardSlice } from "./board.js";
import { buildSessionBriefFromSlice } from "./brief.js";
import { sessionBriefHints } from "./brief-hints.js";
import type { PreparedEpicClaim } from "./claim.js";
import { type ClaimContextSnapshot, enrichClaimContext } from "./claim-context.js";
import { rerankClaimContextPack } from "./claim-response.js";
import { requireCrudPermission } from "./permissions.js";
import { resolveEmbeddingClient } from "./search.js";
import { callCrudTool, callSingleTaskMutation } from "./task-mutations.js";
import {
  ensurePrivateStateFile,
  fail,
  isReadOnlyMcpTool,
  isSingleTaskMutationTool,
  type ReadOnlyMcpToolName,
  type ServiceContext,
} from "./types.js";
import { LocalWorkflow } from "./workflow.js";

const AUTO_MICRO_REINDEX_TOOLS = new Set<McpToolName>([
  "code_map",
  "graph_neighbors",
  "symbol_search",
  "symbol_references",
  "graph_summary",
  "graph_impact",
  "read_symbol",
]);

function isServiceReadOnlyTool(
  name: McpToolName,
): name is ReadOnlyMcpToolName | "code_map" | "find_files" | "symbol_references" {
  return (
    isReadOnlyMcpTool(name) ||
    name === "code_map" ||
    name === "find_files" ||
    name === "symbol_references"
  );
}

function isLockContentionError(err: unknown): boolean {
  return (
    err instanceof LocalServiceError &&
    (err.code === "lock_timeout" || err.code === "busy" || err.code === "locked")
  );
}

export async function callServiceTool<K extends McpToolName>(
  ctx: ServiceContext,
  name: K,
  input: unknown,
  local?: {
    beforeClaim?: K extends "claim_task" ? (() => Promise<void>) | undefined : never;
    epicClaim?: K extends "claim_task" ? PreparedEpicClaim | undefined : never;
    approvalSnapshot?: K extends "manage_task" ? string : never;
  },
): Promise<McpToolOutput<K>> {
  const toolName: McpToolName = name as McpToolName;
  if (isMcpCrudTool(toolName)) requireCrudPermission(ctx);
  const contract = MCP_TOOLS[name];
  const parsed = contract.input.safeParse(scrubDeep(input, DEFAULT_SCRUB_SKIP_KEYS).value);
  if (!parsed.success) {
    const paths = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(root)")),
    ];
    fail("invalid_input", `Input ${name} tidak valid: ${paths.join(", ")}.`, { fields: paths });
  }
  if (isMcpCrudTool(toolName)) {
    const result = await callCrudTool(ctx, toolName, parsed.data);
    return contract.output.parse(result) as McpToolOutput<K>;
  }
  if (isSingleTaskMutationTool(toolName)) {
    const result = await callSingleTaskMutation(ctx, toolName, parsed.data);
    return contract.output.parse(result) as McpToolOutput<K>;
  }
  if (name === "manage_task") {
    requireHumanApproval(ctx.caller, MCP_TOOLS.manage_task.input.parse(parsed.data));
  }
  if (name === "epic_run") {
    requireHumanEpicRunApproval(ctx.caller, MCP_TOOLS.epic_run.input.parse(parsed.data));
  }
  const leaseId = "lease_id" in parsed.data ? parsed.data.lease_id : undefined;
  const isCodeSearch =
    toolName === "search_context" &&
    (parsed.data as { sources?: readonly string[] }).sources?.includes("code");
  if (isServiceReadOnlyTool(toolName) && leaseId === undefined && !isCodeSearch) {
    if (toolName === "list_epics") {
      const parsedInput = MCP_TOOLS.list_epics.input.parse(parsed.data);
      const epics = await ctx.store.readEpicSummaries(
        ctx.config.project_id,
        Boolean(parsedInput.include_archived),
      );
      return contract.output.parse({ epics }) as McpToolOutput<K>;
    }
    if (toolName === "get_project_board") {
      const parsedInput = MCP_TOOLS.get_project_board.input.parse(parsed.data);
      const slice = await ctx.store.readBoardSlice(ctx.config.project_id, {
        includeArchived: Boolean(parsedInput.include_archived),
        epicId: parsedInput.epic_id,
        taskId: parsedInput.task_id,
        status: parsedInput.status,
        compact: parsedInput.compact ?? true,
      });
      return contract.output.parse(formatBoardSlice(slice, parsedInput)) as McpToolOutput<K>;
    }
    if (toolName === "session_brief") {
      const { verbose } = MCP_TOOLS.session_brief.input.parse(parsed.data);
      const { out, hintSnapshot } = await ctx.store.query((db) => {
        const slice = loadSessionBriefSlice(db, ctx.config.project_id);
        const { brief, hintSnapshot } = buildSessionBriefFromSlice({
          db,
          projectId: ctx.config.project_id,
          repoRoot: ctx.repoRoot,
          repo: ctx.config.repo_name,
          runtime: ctx.resolveRuntime(),
          slice,
          nowMs: Date.now(),
          verbose: Boolean(verbose),
        });
        return { out: contract.output.parse(brief) as McpToolOutput<K>, hintSnapshot };
      });
      if (hintSnapshot) {
        const hints = await sessionBriefHints(ctx, hintSnapshot);
        if (hints.length > 0) return { ...out, hints };
      }
      return out;
    }

    const readPhase = await ctx.store.read(ctx.config.project_id, async (project, db) => {
      if (AUTO_MICRO_REINDEX_TOOLS.has(toolName) && existsSync(ctx.stateFile)) {
        const rootDirs = [
          { rootId: null, dir: ctx.repoRoot },
          ...(project.workspace_roots ?? []).map((r) => ({ rootId: r.id, dir: r.path })),
        ];
        const freshness = checkGraphFreshness(db, ctx.config.project_id, rootDirs, {
          includeStaleFiles: toolName === "code_map",
        });
        if (
          freshness.stale &&
          (freshness.reason === "modified_files" || freshness.reason === "missing_files") &&
          freshness.modified_files?.length &&
          !existsSync(`${ctx.stateFile}.lock`)
        ) {
          return {
            needsMicroReindex: true as const,
            rootDirs,
            modifiedFiles: freshness.modified_files,
          };
        }
      }
      if (toolName === "read_symbol") {
        const parsedInput = MCP_TOOLS.read_symbol.input.parse(parsed.data);
        const result = await readSymbol(ctx.repoRoot, db, parsedInput, {
          projectId: ctx.config.project_id,
          autoReindex: false,
        });
        return {
          needsMicroReindex: false as const,
          out: contract.output.parse(result) as McpToolOutput<K>,
        };
      }
      const tools = new LocalWorkflow(
        project,
        ctx.config,
        ctx.repoRoot,
        db,
        Date.now(),
        () => {
          throw new Error(`Unexpected state mutation in read-only tool: ${toolName}`);
        },
        ctx.caller,
        undefined,
        ctx.resolveRuntime(),
      );
      const run = tools.handlers[toolName] as (data: typeof parsed.data) => unknown;
      const result = await run(parsed.data);
      return {
        needsMicroReindex: false as const,
        out: contract.output.parse(result) as McpToolOutput<K>,
      };
    });

    if (!readPhase.needsMicroReindex) {
      return readPhase.out;
    }

    try {
      await ctx.store.writeRaw(async (db) => {
        await microReindexModifiedFiles(
          db,
          ctx.config.project_id,
          readPhase.rootDirs,
          readPhase.modifiedFiles,
        );
      });
    } catch (err) {
      if (!isLockContentionError(err)) throw err;
    }

    return await ctx.store.read(ctx.config.project_id, async (project, db) => {
      if (toolName === "read_symbol") {
        const parsedInput = MCP_TOOLS.read_symbol.input.parse(parsed.data);
        const result = await readSymbol(ctx.repoRoot, db, parsedInput, {
          projectId: ctx.config.project_id,
          autoReindex: false,
        });
        return contract.output.parse(result) as McpToolOutput<K>;
      }
      const tools = new LocalWorkflow(
        project,
        ctx.config,
        ctx.repoRoot,
        db,
        Date.now(),
        () => {
          throw new Error(`Unexpected state mutation in read-only tool: ${toolName}`);
        },
        ctx.caller,
        undefined,
        ctx.resolveRuntime(),
      );
      const run = tools.handlers[toolName] as (data: typeof parsed.data) => unknown;
      const result = await run(parsed.data);
      return contract.output.parse(result) as McpToolOutput<K>;
    });
  }
  const existed = existsSync(ctx.stateFile);
  const { out, hintSnapshot, claimContext, reviewContext, epicApproval } =
    await ctx.store.transaction(
      ctx.config.project_id,
      ctx.config.repo_name,
      async (project, dirty, db, afterSave) => {
        if (name === "claim_task") await local?.beforeClaim?.();
        const tools = new LocalWorkflow(
          project,
          ctx.config,
          ctx.repoRoot,
          db,
          Date.now(),
          dirty,
          ctx.caller,
          resolveEmbeddingClient(ctx),
          ctx.resolveRuntime(),
        );
        tools.tick(leaseId, name);
        if (toolName === "session_brief") {
          const { verbose } = MCP_TOOLS.session_brief.input.parse(parsed.data);
          const { brief, hintSnapshot } = tools.sessionBrief(Boolean(verbose));
          return { out: contract.output.parse(brief) as McpToolOutput<K>, hintSnapshot };
        }
        let result: unknown;
        let claimContext: ClaimContextSnapshot | undefined;
        let reviewContext: PreparedReviewResult | undefined;
        if (toolName === "claim_task") {
          ({ result, context: claimContext } = tools.claim(
            MCP_TOOLS.claim_task.input.parse(parsed.data),
            local?.epicClaim,
          ));
        } else if (toolName === "review_pull_request") {
          const prepared = tools.reviewPullRequest(
            MCP_TOOLS.review_pull_request.input.parse(parsed.data),
          );
          result = prepared.result;
          if (prepared.contextSnapshot || prepared.includeByteLength) {
            reviewContext = prepared;
          }
        } else if (name === "manage_task" && local?.approvalSnapshot !== undefined) {
          result = await tools.manageTask(
            MCP_TOOLS.manage_task.input.parse(parsed.data),
            local.approvalSnapshot,
          );
        } else if (toolName === "read_symbol") {
          result = await readSymbol(
            ctx.repoRoot,
            db,
            MCP_TOOLS.read_symbol.input.parse(parsed.data),
            { projectId: ctx.config.project_id },
          );
        } else {
          const run = tools.handlers[toolName] as (data: typeof parsed.data) => unknown;
          result = await run(parsed.data);
        }
        const validated = contract.output.parse(result) as McpToolOutput<K>;
        const events = tools.drainEvents();
        const runs = tools.drainRuns();
        if (events.length > 0 || runs.length > 0) {
          afterSave((txDb) => {
            for (const run of runs) saveRun(txDb, ctx.config.project_id, run);
            insertTaskEvents(txDb, ctx.config.project_id, events);
          });
        }
        const epicApproval = tools.drainEpicApproval();
        if (epicApproval) afterSave(epicApproval.apply);
        return { out: validated, claimContext, reviewContext, epicApproval };
      },
    );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  if (epicApproval) {
    const warning = await cleanupAfterEpicApproval(ctx.repoRoot, ctx.config, epicApproval);
    if (warning) return { ...out, cleanup_warning: warning };
  }
  if (hintSnapshot) {
    const hints = await sessionBriefHints(ctx, hintSnapshot);
    if (hints.length > 0) return { ...out, hints };
  }
  if (claimContext) {
    let pack = await enrichClaimContext(claimContext, ctx.repoRoot, ctx.config.platforms);
    if (pack) {
      const embClient = resolveEmbeddingClient(ctx);
      if (embClient) {
        const promptInstruction = (out as McpToolOutput<"claim_task">).task.prompt_instruction;
        const initialPack = pack;
        pack = await ctx.store.read(ctx.config.project_id, (_project, db) =>
          rerankClaimContextPack({
            pack: initialPack,
            promptInstruction,
            db,
            projectId: ctx.config.project_id,
            embeddingClient: embClient,
          }),
        );
      }
      return { ...out, context_pack: pack };
    }
  }
  if (reviewContext) {
    const enriched = await enrichReviewResult(
      { ...reviewContext, result: out as ReviewResult },
      ctx.repoRoot,
    );
    return contract.output.parse(enriched) as McpToolOutput<K>;
  }
  return out;
}
