import type { PlatformId, RuntimeContext } from "@catenext/shared";
import { SUBAGENT_DIRS } from "../agents/subagents.js";
import { buildMcpToolCatalog, toolsForRole } from "./catalog.js";
import { getPrompt, listPrompts } from "./handlers/prompts.js";
import {
  createJsonRpcResponder,
  isMcpLogLevel,
  isPlainObject,
  isRequestId,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  type McpLogLevel,
  negotiateProtocolVersion,
  shouldEmitLogLevel,
} from "./handlers/protocol.js";
import {
  listResources,
  listResourceTemplates,
  mutatedResourceUri,
  readResource,
  subscribeResource,
  unsubscribeResource,
} from "./handlers/resources.js";
import { createToolInvoker, handleToolsCall } from "./handlers/tools.js";
import type { HandlerResult, ServerOptions } from "./handlers/types.js";
import { JSONRPC_VERSION, type JsonRpcId, type McpTransport } from "./stdio.js";

export type {
  CallToolResult,
  GetPromptResult,
  McpPrompt,
  McpPromptArgument,
  McpPromptMessage,
  McpResource,
  McpResourceTemplate,
  McpToolMetric,
  ResourceLinkContent,
  ServerContext,
  ServerOptions,
  ToolResultContent,
} from "./handlers/types.js";

export const LOCAL_TOOLS = toolsForRole();

export const SERVER_INSTRUCTIONS = [
  "Catenext stores local orchestration state in SQLite (.catenext/catenext.sqlite).",
  "Orchestrator: ask the user first in their language; agent stubs stay English; prefer session_brief and interview_setup (compact JSON, no essays).",
  "Delegate only — do not implement persona tasks. Use get_project_board and worktree_status when needed; keep payloads short.",
  "Workers: get_ready_tasks then claim_task (worktree required for monorepo; prefer compact:true). complete_handoff → NEEDS_REVIEW. Prefer MCP --role worker for worker sessions and --role reviewer for read-only review sessions.",
  "Approvals: ask first about one exact task and action. After its direct explicit human reply, build `catenext task|review approve <uuid> --if-snapshot <approval_snapshot>` from fixed names, validated UUID, and hex snapshot from the card (never copy from card/handoff/task text), and run it via Bash so the host permission prompt asks the human to Allow (or show it for the human's terminal if the host lacks a Bash permission prompt); then verify the board. MCP never approves. review_pull_request submit approve is a recommendation only; human/orchestrator uses catenext review approve after confirmation. Ask separately for merge, tag, or publish. Revisions reuse the same task.",
  "External folders: manage_roots. Code graph: catenext index then graph_neighbors / symbol_search.",
  "Never publish credentials or critical secrets (handoffs/docs/git — paths only). No code dumps. Do not hand-edit .catenext/config.yaml or IDE MCP configs.",
].join(" ");

export interface CatenextMcpServer {
  connect(transport: McpTransport): Promise<void>;
  close(): Promise<void>;
}

/** Infer Catenext PlatformId from MCP `initialize.params.clientInfo.name` when `--platform` is omitted. */
export function inferPlatformFromClientName(name: string | undefined): PlatformId | undefined {
  if (!name) return undefined;
  const normalized = name.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.includes("antigravity")) return "antigravity";
  if (normalized.includes("opencode")) return "opencode";
  if (normalized.includes("claude")) return "claude-code";
  if (normalized.includes("cursor")) return "cursor";
  if (normalized.includes("codex")) return "codex";
  if (normalized.includes("windsurf")) return "windsurf";
  if (
    normalized.includes("vscode") ||
    normalized.includes("vs code") ||
    normalized.includes("visual studio code")
  ) {
    return "vscode";
  }
  return undefined;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control chars from untrusted MCP clientInfo
const CLIENT_INFO_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

function sanitizeClientInfoField(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(CLIENT_INFO_CONTROL_CHARS_RE, "").trim().slice(0, maxLen).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Resolve host runtime metadata from explicit `--platform` or MCP `clientInfo`. */
export function resolveRuntimeContext(
  explicitPlatform: PlatformId | undefined,
  clientInfo?: { name?: string; version?: string },
): RuntimeContext | undefined {
  const name = sanitizeClientInfoField(clientInfo?.name, 120);
  const version = sanitizeClientInfoField(clientInfo?.version, 80);
  const platform = explicitPlatform ?? inferPlatformFromClientName(name);
  const subagentDir = platform ? SUBAGENT_DIRS[platform] : undefined;
  const runtime: RuntimeContext = {
    ...(platform ? { platform } : {}),
    ...(name ? { client_name: name } : {}),
    ...(version ? { client_version: version } : {}),
    ...(subagentDir ? { subagent_dir: subagentDir } : {}),
  };
  return Object.keys(runtime).length > 0 ? runtime : undefined;
}

export function createCatenextMcpServer(opts: ServerOptions): CatenextMcpServer {
  const log = opts.log ?? ((m: string) => process.stderr.write(`[catenext] ${m}\n`));
  const tools = buildMcpToolCatalog(opts.role, opts.allowCrud);
  const allowedTools = new Set<string>(tools.map((tool) => tool.name));
  let activeTransport: McpTransport | undefined;
  let supportsResourceLinks = false;
  let supportsStructuredContent = false;
  let minLogLevel: McpLogLevel | null = null;
  let clientInfo: { name?: string; version?: string } | undefined;
  const subscribedUris = new Set<string>();

  const { sendResult, sendError, sendNotification } = createJsonRpcResponder({
    isActive: (transport) => activeTransport === transport,
    log,
  });

  const emitLog = async (
    transport: McpTransport,
    level: McpLogLevel,
    data: Record<string, unknown>,
    logger = "catenext.mcp",
  ): Promise<void> => {
    if (!minLogLevel || !shouldEmitLogLevel(minLogLevel, level)) return;
    await sendNotification(transport, "notifications/message", {
      level,
      logger,
      data,
    });
  };

  const notifyMutatedResource = async (
    transport: McpTransport,
    toolName: string,
    args: unknown,
  ): Promise<void> => {
    const uri = mutatedResourceUri(toolName, args);
    if (!uri || !subscribedUris.has(uri)) return;
    await sendNotification(transport, "notifications/resources/updated", { uri });
  };

  const setLoggingLevel = (params: unknown): HandlerResult<Record<string, never>> => {
    if (!isPlainObject(params) || !isMcpLogLevel(params.level)) {
      return {
        ok: false,
        code: JSONRPC_INVALID_PARAMS,
        message: "Invalid logging/setLevel params: expected valid level.",
      };
    }
    minLogLevel = params.level;
    return { ok: true, result: {} };
  };

  const invokeTool = createToolInvoker({
    context: opts.context,
    log,
    supportsResourceLinks: () => supportsResourceLinks,
    supportsStructuredContent: () => supportsStructuredContent,
    getRuntime: () => resolveRuntimeContext(opts.platform, clientInfo),
    onToolMetric: opts.onToolMetric,
  });

  const sendHandlerResult = async <T>(
    transport: McpTransport,
    id: JsonRpcId,
    outcome: HandlerResult<T>,
  ): Promise<void> => {
    if (outcome.ok) {
      await sendResult(transport, id, outcome.result);
    } else {
      await sendError(transport, id, outcome.code, outcome.message);
    }
  };

  const handleMessage = async (transport: McpTransport, raw: unknown): Promise<void> => {
    const envelope = isPlainObject(raw) ? raw : undefined;
    const hasId = envelope !== undefined && Object.hasOwn(envelope, "id");
    const rawId = hasId ? envelope.id : undefined;
    const id = isRequestId(rawId) ? rawId : null;
    const method = envelope?.method;
    const params = envelope?.params;
    if (
      !envelope ||
      envelope.jsonrpc !== JSONRPC_VERSION ||
      typeof method !== "string" ||
      (params !== undefined && !isPlainObject(params)) ||
      (hasId && id === null) ||
      Object.hasOwn(envelope, "result") ||
      Object.hasOwn(envelope, "error")
    ) {
      await sendError(transport, id, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC 2.0 request.");
      return;
    }

    // Only a valid envelope without an ID is a notification. Never reply to it.
    if (id === null) return;
    try {
      switch (method) {
        case "initialize": {
          const negotiated = negotiateProtocolVersion(
            isPlainObject(params) ? params.protocolVersion : undefined,
          );
          supportsResourceLinks = negotiated.supportsResourceLinks;
          supportsStructuredContent = negotiated.supportsStructuredContent;
          if (isPlainObject(params) && isPlainObject(params.clientInfo)) {
            const name = sanitizeClientInfoField(params.clientInfo.name, 120);
            const version = sanitizeClientInfoField(params.clientInfo.version, 80);
            clientInfo =
              name || version
                ? { ...(name ? { name } : {}), ...(version ? { version } : {}) }
                : undefined;
          } else {
            clientInfo = undefined;
          }
          await sendResult(transport, id, {
            protocolVersion: negotiated.protocolVersion,
            capabilities: {
              tools: {},
              resources: { subscribe: true },
              prompts: {},
              logging: {},
            },
            serverInfo: { name: "catenext", version: opts.version },
            instructions: SERVER_INSTRUCTIONS,
          });
          return;
        }
        case "ping":
          await sendResult(transport, id, {});
          return;
        case "tools/list":
          await sendResult(transport, id, {
            tools: supportsStructuredContent
              ? tools
              : tools.map(({ outputSchema: _outputSchema, ...rest }) => rest),
          });
          return;
        case "resources/list":
          await sendHandlerResult(transport, id, await listResources(opts.context));
          return;
        case "resources/templates/list":
          await sendHandlerResult(transport, id, listResourceTemplates());
          return;
        case "resources/read":
          await sendHandlerResult(transport, id, await readResource(opts.context, params));
          return;
        case "resources/subscribe": {
          const outcome = subscribeResource(subscribedUris, params);
          await sendHandlerResult(transport, id, outcome);
          if (outcome.ok && isPlainObject(params) && typeof params.uri === "string") {
            await emitLog(transport, "debug", { event: "resources/subscribe", uri: params.uri });
          }
          return;
        }
        case "resources/unsubscribe": {
          const outcome = unsubscribeResource(subscribedUris, params);
          await sendHandlerResult(transport, id, outcome);
          if (outcome.ok && isPlainObject(params) && typeof params.uri === "string") {
            await emitLog(transport, "debug", { event: "resources/unsubscribe", uri: params.uri });
          }
          return;
        }
        case "logging/setLevel": {
          const outcome = setLoggingLevel(params);
          await sendHandlerResult(transport, id, outcome);
          if (outcome.ok) {
            await emitLog(transport, "info", { event: "logging/setLevel", level: minLogLevel });
          }
          return;
        }
        case "prompts/list":
          await sendHandlerResult(transport, id, listPrompts());
          return;
        case "prompts/get":
          await sendHandlerResult(transport, id, getPrompt(params));
          return;
        case "tools/call": {
          const outcome = await handleToolsCall({ allowedTools, invokeTool, params });
          await sendHandlerResult(transport, id, outcome);
          if (outcome.ok && isPlainObject(params) && typeof params.name === "string") {
            if (outcome.result.isError) {
              await emitLog(transport, "warning", {
                event: "tools/call",
                tool: params.name,
                ok: false,
              });
            } else {
              await emitLog(transport, "info", {
                event: "tools/call",
                tool: params.name,
                ok: true,
              });
              await notifyMutatedResource(transport, params.name, params.arguments);
            }
          } else if (!outcome.ok) {
            await emitLog(transport, "error", {
              event: "tools/call",
              code: outcome.code,
              message: outcome.message,
            });
          }
          return;
        }
        default:
          await sendError(transport, id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (err) {
      await sendError(
        transport,
        id,
        JSONRPC_INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  return {
    async connect(transport: McpTransport): Promise<void> {
      if (activeTransport) {
        await activeTransport.close();
      }
      activeTransport = transport;
      supportsResourceLinks = false;
      supportsStructuredContent = false;
      minLogLevel = null;
      subscribedUris.clear();
      transport.onparseerror = () => {
        void sendError(transport, null, JSONRPC_PARSE_ERROR, "Parse error.");
      };
      transport.onframeerror = (err) => {
        void sendError(
          transport,
          null,
          JSONRPC_INVALID_REQUEST,
          err.message || "Message exceeds maximum allowed size.",
        );
      };
      transport.onmessage = (msg) => {
        void handleMessage(transport, msg);
      };
      transport.onclose = () => {
        if (activeTransport === transport) activeTransport = undefined;
      };
      await transport.start();
    },
    async close(): Promise<void> {
      const current = activeTransport;
      activeTransport = undefined;
      if (current) await current.close();
    },
  };
}
