import { existsSync } from "node:fs";
import {
  isMcpCrudTool,
  MCP_TOOLS,
  type McpToolName,
  type McpToolOutput,
  type ReviewResult,
} from "@catenext/shared";
import { requireHumanApproval } from "../core/approval-policy.js";
import { LocalServiceError } from "../core/errors.js";
import { DEFAULT_SCRUB_SKIP_KEYS, scrubDeep } from "../core/scrubber.js";
import { loadSessionBriefSlice } from "../db/project-codec.js";
import { LocalStore } from "../db/store.js";
import { insertTaskEvents } from "../db/task-events.js";
import { isAutoReindexDisabled } from "../graph/auto-reindex.js";
import { checkGraphFreshness } from "../graph/freshness.js";
import { microReindexModifiedFiles } from "../graph/micro-reindex.js";
import { readSymbol } from "../graph/read-symbol.js";
import { enrichReviewResult, type PreparedReviewResult } from "../review/workflow.js";
import { formatBoardSlice } from "./board.js";
import { buildSessionBriefFromSlice } from "./brief.js";
import { AUTO_REINDEX_LOCK_TIMEOUT_MS, sessionBriefHints } from "./brief-hints.js";
import { requireCrudPermission } from "./permissions.js";
import { resolveEmbeddingClient } from "./search.js";
import { callCrudTool } from "./task-mutations.js";
import {
  ensurePrivateStateFile,
  fail,
  isReadOnlyMcpTool,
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
    (err.code === "state_busy" ||
      err.code === "preview_read_only" ||
      err.code === "lock_timeout" ||
      err.code === "busy" ||
      err.code === "locked")
  );
}

export async function callServiceTool<K extends McpToolName>(
  ctx: ServiceContext,
  name: K,
  input: unknown,
  local?: {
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
  if (name === "manage_task") {
    requireHumanApproval(ctx.caller, MCP_TOOLS.manage_task.input.parse(parsed.data));
  }
  const isCodeSearch =
    toolName === "search_context" &&
    (parsed.data as { sources?: readonly string[] }).sources?.includes("code");
  if (isServiceReadOnlyTool(toolName) && !isCodeSearch) {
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
      if (
        AUTO_MICRO_REINDEX_TOOLS.has(toolName) &&
        !isAutoReindexDisabled() &&
        existsSync(ctx.stateFile)
      ) {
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
      const store = new LocalStore(ctx.stateFile, {
        lockTimeoutMs: AUTO_REINDEX_LOCK_TIMEOUT_MS,
        readOnly: ctx.capabilities.readOnly,
      });
      await store.writeRaw(async (db) => {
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
  const { out, reviewContext } = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    async (project, dirty, db, afterSave) => {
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
      let result: unknown;
      let reviewContext: PreparedReviewResult | undefined;
      if (toolName === "review_pull_request") {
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
      } else {
        const run = tools.handlers[toolName] as (data: typeof parsed.data) => unknown;
        result = await run(parsed.data);
      }
      const validated = contract.output.parse(result) as McpToolOutput<K>;
      const events = tools.drainEvents();
      if (events.length > 0) {
        afterSave((txDb) => {
          insertTaskEvents(txDb, ctx.config.project_id, events);
        });
      }
      return { out: validated, reviewContext };
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  if (reviewContext) {
    const enriched = await enrichReviewResult(
      { ...reviewContext, result: out as ReviewResult },
      ctx.repoRoot,
    );
    return contract.output.parse(enriched) as McpToolOutput<K>;
  }
  return out;
}
