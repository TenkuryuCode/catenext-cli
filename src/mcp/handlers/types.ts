import type { McpToolName, PlatformId } from "@catenext/shared";
import type { LocalService } from "../../service/index.js";
import type { McpRole } from "../catalog.js";

export interface McpToolMetric {
  tool: McpToolName;
  durationMs: number;
  responseBytes: number;
  ok: boolean;
}

export type ServerContext =
  | {
      ok: true;
      service: Pick<LocalService, "callTool"> &
        Partial<
          Pick<
            LocalService,
            "assertChatApprovalEnabled" | "prepareElicitationCards" | "applyElicitationDecision"
          >
        >;
      root: string;
    }
  | { ok: false; error: string };

export type ReadyContext = Extract<ServerContext, { ok: true }>;

export interface ServerOptions {
  version: string;
  /** Muat konteks saat tool pertama dipanggil, agar server bisa memberi pesan bila belum init. */
  context: (clientRoots?: readonly string[]) => Promise<ServerContext>;
  log?: (message: string) => void;
  /** Filter tool MCP berdasarkan peran: orchestrator atau worker (default: semua tool). */
  role?: McpRole;
  /** Host IDE/CLI platform ID (from `--platform <id>`), if explicitly configured. */
  platform?: PlatformId;
  /** Trusted local launch flag; never accepted as a tool argument. */
  allowCrud?: boolean;
  /** Opt-in zero-bloat telemetry hook; never alters CallToolResult or logs arguments. */
  onToolMetric?: (metric: McpToolMetric) => void;
  /** Override 300s server-to-client elicitation request timeout (ms, primarily for tests). */
  elicitationTimeoutMs?: number;
  /** Override 5s server-to-client `roots/list` request timeout (ms, primarily for tests). */
  rootsTimeoutMs?: number;
  /** Optional notification hook invoked when client MCP roots are refreshed. */
  onRootsChanged?: (roots: readonly string[]) => void;
}

export interface ResourceLinkContent {
  type: "resource_link";
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export type ToolResultContent = { type: "text"; text: string } | ResourceLinkContent;

export interface CallToolResult {
  content: ToolResultContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: { type: "text"; text: string };
}

export interface GetPromptResult {
  description?: string;
  messages: McpPromptMessage[];
}

export interface McpCompletionResult {
  completion: {
    values: string[];
    total?: number;
    hasMore?: boolean;
  };
}

export type HandlerResult<T> =
  | { ok: true; result: T }
  | { ok: false; code: number; message: string };
