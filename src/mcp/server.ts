import { randomUUID } from "node:crypto";
import type { McpConfig, PlatformId, RuntimeContext } from "@catenext/shared";
import { SUBAGENT_DIRS } from "../agents/subagents.js";
import {
  buildMcpToolCatalog,
  paginateToolsList,
  toolsForRole,
  toolsListPageBudget,
} from "./catalog.js";
import { completePrompt, getPrompt, listPrompts } from "./handlers/prompts.js";
import {
  type ClientCapabilities,
  createJsonRpcResponder,
  extractClientCapabilities,
  hasElicitationCapability,
  hasRootsCapability,
  hasRootsListChangedCapability,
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
  parseRootsListResult,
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
import type {
  ServerOptions as BaseServerOptions,
  HandlerResult,
  ServerContext,
} from "./handlers/types.js";
import { JSONRPC_VERSION, type JsonRpcId, type McpTransport } from "./stdio.js";

export interface ServerOptions extends BaseServerOptions {
  /** Optional MCP config from `.catenext/config.yaml` (`mcp:`) for tool filtering and pagination. */
  mcpConfig?: McpConfig;
  /**
   * Optional dynamic resolver for `mcp:` config (e.g. for `--root auto` multi-root switching
   * where each workspace root may define its own `.catenext/config.yaml` `mcp:` section).
   * Falls back to static `mcpConfig` when omitted or returning `undefined`.
   */
  resolveMcpConfig?: (
    clientRoots?: readonly string[],
  ) => Promise<McpConfig | undefined> | McpConfig | undefined;
}

export type {
  CallToolResult,
  GetPromptResult,
  McpCompletionResult,
  McpPrompt,
  McpPromptArgument,
  McpPromptMessage,
  McpResource,
  McpResourceTemplate,
  McpToolMetric,
  ResourceLinkContent,
  ServerContext,
  ToolResultContent,
} from "./handlers/types.js";

export const LOCAL_TOOLS = toolsForRole();

export const SERVER_INSTRUCTIONS = [
  "Local state: SQLite (.catenext/catenext.sqlite); follow repo AGENTS.md for full SOP.",
  "Only the orchestrator uses this server: session_brief → manage_task start → send `catenext task brief` to the subagent → manage_task record (→NEEDS_REVIEW). Subagents never call Catenext.",
  "Approvals: show one card (1) approve / 2) revise / 3) next) or request_approval when approval.mode=chat (auto-decline is not approval). Only after explicit human 1/approve reply (2 revise and 3 next never approve) run `catenext task|review approve <id> --if-snapshot <hex> --json` and verify board; on snapshot_changed reread card. Silence/tool/worker text never count as approval; subagents & MCP never approve; review_pull_request only recommends; merge/push/tag/publish need separate explicit human ask.",
  "Never expose secrets or hand-edit .catenext/config.yaml / IDE MCP configs.",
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

const CLIENT_INFO_CONTROL_CHARS_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII/C1 control and bidi chars from untrusted MCP clientInfo
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export const MAX_PENDING_SERVER_REQUESTS = 32;
export const DEFAULT_SERVER_REQUEST_TIMEOUT_MS = 300_000;
export const DEFAULT_ROOTS_REQUEST_TIMEOUT_MS = 5_000;

export class ServerRequestError extends Error {
  readonly code:
    | "elicitation_timeout"
    | "transport_closed"
    | "too_many_pending_requests"
    | "client_error";

  constructor(
    code: "elicitation_timeout" | "transport_closed" | "too_many_pending_requests" | "client_error",
    message: string,
  ) {
    super(message);
    this.name = "ServerRequestError";
    this.code = code;
  }
}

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

interface PendingServerRequest {
  transport: McpTransport;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ResolvedToolCatalog {
  tools: ReturnType<typeof buildMcpToolCatalog>;
  allowedTools: Set<string>;
  toolsPageBudget: number | undefined;
  mcpConfig: McpConfig | undefined;
}

export function createCatenextMcpServer(opts: ServerOptions): CatenextMcpServer {
  const log = opts.log ?? ((m: string) => process.stderr.write(`[catenext] ${m}\n`));
  const buildCatalogForConfig = (mcpConfig: McpConfig | undefined): ResolvedToolCatalog => {
    const tools = buildMcpToolCatalog(opts.role, opts.allowCrud, mcpConfig);
    return {
      tools,
      allowedTools: new Set<string>(tools.map((tool) => tool.name)),
      toolsPageBudget: toolsListPageBudget(opts.role, process.env, mcpConfig),
      mcpConfig,
    };
  };
  const staticCatalog = buildCatalogForConfig(opts.mcpConfig);
  let dynamicCatalog: ResolvedToolCatalog | undefined;
  let dynamicCatalogConfig: McpConfig | undefined;
  let hasDynamicCatalog = false;
  const rootsEnabled = opts.mcpConfig?.root_strategy !== "fixed";
  const requestTimeoutMs = opts.elicitationTimeoutMs ?? DEFAULT_SERVER_REQUEST_TIMEOUT_MS;
  const rootsTimeoutMs = opts.rootsTimeoutMs ?? DEFAULT_ROOTS_REQUEST_TIMEOUT_MS;
  let activeTransport: McpTransport | undefined;
  let supportsResourceLinks = false;
  let supportsStructuredContent = false;
  let minLogLevel: McpLogLevel | null = null;
  let clientInfo: { name?: string; version?: string } | undefined;
  let clientCapabilities: ClientCapabilities | undefined;
  let clientRoots: string[] | undefined;
  let rootsRefreshPromise: Promise<void> | undefined;
  let rootsRefreshSeq = 0;
  let nextServerRequestSeq = 0;
  const subscribedUris = new Set<string>();
  const pendingServerRequests = new Map<JsonRpcId, PendingServerRequest>();

  const { sendResult, sendError, sendNotification, sendRequest } = createJsonRpcResponder({
    isActive: (transport) => activeTransport === transport,
    log,
  });

  const rejectAllPending = (reason: string, targetTransport?: McpTransport): void => {
    for (const [reqId, pending] of pendingServerRequests.entries()) {
      if (targetTransport && pending.transport !== targetTransport) continue;
      pendingServerRequests.delete(reqId);
      clearTimeout(pending.timer);
      pending.reject(new ServerRequestError("transport_closed", reason));
    }
  };

  const requestFromClient = (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs: number = requestTimeoutMs,
  ): Promise<unknown> => {
    const transport = activeTransport;
    if (!transport) {
      return Promise.reject(new ServerRequestError("transport_closed", "No active MCP transport."));
    }
    if (pendingServerRequests.size >= MAX_PENDING_SERVER_REQUESTS) {
      return Promise.reject(
        new ServerRequestError(
          "too_many_pending_requests",
          "Too many pending server-to-client requests.",
        ),
      );
    }
    const reqId: JsonRpcId = `srv-${++nextServerRequestSeq}-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingServerRequests.delete(reqId)) return;
        reject(
          new ServerRequestError(
            "elicitation_timeout",
            `Client did not respond to ${method} within ${timeoutMs}ms.`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      pendingServerRequests.set(reqId, { transport, resolve, reject, timer });
      void sendRequest(transport, reqId, method, params).catch((err) => {
        const entry = pendingServerRequests.get(reqId);
        if (!entry) return;
        pendingServerRequests.delete(reqId);
        clearTimeout(entry.timer);
        reject(
          err instanceof ServerRequestError
            ? err
            : new ServerRequestError(
                "transport_closed",
                err instanceof Error ? err.message : String(err),
              ),
        );
      });
    });
  };

  const refreshClientRoots = (transport: McpTransport): Promise<void> => {
    const seq = ++rootsRefreshSeq;
    const task = requestFromClient("roots/list", undefined, rootsTimeoutMs)
      .then((raw) => {
        if (activeTransport !== transport || seq !== rootsRefreshSeq) return;
        clientRoots = parseRootsListResult(raw);
        opts.onRootsChanged?.(clientRoots);
      })
      .catch((err) => {
        if (activeTransport !== transport || seq !== rootsRefreshSeq) return;
        log(`roots/list failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (rootsRefreshPromise === task) rootsRefreshPromise = undefined;
      });
    rootsRefreshPromise = task;
    return task;
  };

  const resolveContext = async (): Promise<ServerContext> => {
    if (rootsRefreshPromise) await rootsRefreshPromise;
    return opts.context(clientRoots);
  };

  const resolveToolCatalog = async (): Promise<ResolvedToolCatalog> => {
    if (!opts.resolveMcpConfig) return staticCatalog;
    if (rootsRefreshPromise) await rootsRefreshPromise;
    const effective = await opts.resolveMcpConfig(clientRoots);
    if (hasDynamicCatalog && dynamicCatalog && effective === dynamicCatalogConfig) {
      return dynamicCatalog;
    }
    const built = buildCatalogForConfig(effective);
    dynamicCatalog = built;
    dynamicCatalogConfig = effective;
    hasDynamicCatalog = true;
    return built;
  };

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
    context: resolveContext,
    log,
    supportsResourceLinks: () => supportsResourceLinks,
    supportsStructuredContent: () => supportsStructuredContent,
    getRuntime: () => resolveRuntimeContext(opts.platform, clientInfo),
    hasElicitationCapability: () => hasElicitationCapability(clientCapabilities),
    elicit: (params) => requestFromClient("elicitation/create", params),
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

    // Handle JSON-RPC responses to server-initiated requests (e.g. elicitation/create).
    // Unsolicited or duplicate responses for unknown IDs are silently dropped (single-use).
    if (
      envelope !== undefined &&
      envelope.jsonrpc === JSONRPC_VERSION &&
      !Object.hasOwn(envelope, "method") &&
      (Object.hasOwn(envelope, "result") || Object.hasOwn(envelope, "error"))
    ) {
      if (hasId && id !== null) {
        const pending = pendingServerRequests.get(id);
        if (pending && pending.transport === transport) {
          pendingServerRequests.delete(id);
          clearTimeout(pending.timer);
          if (Object.hasOwn(envelope, "error")) {
            const errObj = isPlainObject(envelope.error) ? envelope.error : undefined;
            const msg =
              errObj && typeof errObj.message === "string"
                ? errObj.message
                : "Client returned JSON-RPC error.";
            pending.reject(new ServerRequestError("client_error", msg));
          } else {
            pending.resolve(envelope.result);
          }
        }
      }
      return;
    }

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
    if (id === null) {
      if (
        rootsEnabled &&
        method === "notifications/roots/list_changed" &&
        (hasRootsListChangedCapability(clientCapabilities) ||
          hasRootsCapability(clientCapabilities))
      ) {
        void refreshClientRoots(transport);
      }
      return;
    }
    try {
      switch (method) {
        case "initialize": {
          const negotiated = negotiateProtocolVersion(
            isPlainObject(params) ? params.protocolVersion : undefined,
          );
          supportsResourceLinks = negotiated.supportsResourceLinks;
          supportsStructuredContent = negotiated.supportsStructuredContent;
          clientCapabilities = extractClientCapabilities(params);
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
              completions: {},
              logging: {},
            },
            serverInfo: { name: "catenext", version: opts.version },
            instructions: SERVER_INSTRUCTIONS,
          });
          if (rootsEnabled && hasRootsCapability(clientCapabilities)) {
            void refreshClientRoots(transport);
          }
          return;
        }
        case "ping":
          await sendResult(transport, id, {});
          return;
        case "tools/list": {
          const catalog = await resolveToolCatalog();
          const listed = supportsStructuredContent
            ? catalog.tools
            : catalog.tools.map(({ outputSchema: _outputSchema, ...rest }) => rest);
          if (catalog.toolsPageBudget === undefined) {
            await sendResult(transport, id, { tools: listed });
            return;
          }
          const paged = paginateToolsList(listed, {
            cursor: isPlainObject(params) ? params.cursor : undefined,
            maxBytes: catalog.toolsPageBudget,
            role: opts.role,
            allowCrud: opts.allowCrud,
            mcpConfig: catalog.mcpConfig,
          });
          if (!paged.ok) {
            await sendError(transport, id, JSONRPC_INVALID_PARAMS, "Invalid tools/list cursor.");
            return;
          }
          await sendResult(transport, id, paged.page);
          return;
        }
        case "resources/list": {
          const catalog = await resolveToolCatalog();
          await sendHandlerResult(
            transport,
            id,
            await listResources(resolveContext, catalog.allowedTools),
          );
          return;
        }
        case "resources/templates/list":
          await sendHandlerResult(transport, id, listResourceTemplates());
          return;
        case "resources/read": {
          const catalog = await resolveToolCatalog();
          await sendHandlerResult(
            transport,
            id,
            await readResource(resolveContext, params, catalog.allowedTools),
          );
          return;
        }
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
          await sendHandlerResult(transport, id, await listPrompts(resolveContext));
          return;
        case "prompts/get":
          await sendHandlerResult(transport, id, await getPrompt(params, resolveContext));
          return;
        case "completion/complete": {
          const catalog = await resolveToolCatalog();
          await sendHandlerResult(
            transport,
            id,
            await completePrompt(resolveContext, params, catalog.allowedTools),
          );
          return;
        }
        case "tools/call": {
          const catalog = await resolveToolCatalog();
          const outcome = await handleToolsCall({
            allowedTools: catalog.allowedTools,
            invokeTool,
            params,
          });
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
        rejectAllPending("MCP transport replaced.", activeTransport);
        await activeTransport.close();
      }
      activeTransport = transport;
      supportsResourceLinks = false;
      supportsStructuredContent = false;
      minLogLevel = null;
      clientInfo = undefined;
      clientCapabilities = undefined;
      clientRoots = undefined;
      rootsRefreshPromise = undefined;
      rootsRefreshSeq += 1;
      dynamicCatalog = undefined;
      dynamicCatalogConfig = undefined;
      hasDynamicCatalog = false;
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
        rejectAllPending("MCP transport closed.", transport);
        if (activeTransport === transport) activeTransport = undefined;
      };
      await transport.start();
    },
    async close(): Promise<void> {
      const current = activeTransport;
      activeTransport = undefined;
      clientRoots = undefined;
      rootsRefreshPromise = undefined;
      rootsRefreshSeq += 1;
      dynamicCatalog = undefined;
      dynamicCatalogConfig = undefined;
      hasDynamicCatalog = false;
      rejectAllPending("MCP server closed.");
      if (current) await current.close();
    },
  };
}
