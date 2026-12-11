import { statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathKey } from "../../core/paths.js";
import {
  JSONRPC_VERSION,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcSuccessResponse,
  type McpTransport,
} from "../stdio.js";

export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  LATEST_PROTOCOL_VERSION,
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
]);

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const JSONRPC_RESOURCE_NOT_FOUND = -32002;
export const RESOURCE_LINK_MIN_PROTOCOL = "2025-06-18";
export const STRUCTURED_CONTENT_MIN_PROTOCOL = "2025-06-18";

export const MCP_LOG_LEVELS = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
] as const;

export type McpLogLevel = (typeof MCP_LOG_LEVELS)[number];

const LOG_LEVEL_SEVERITY: Record<McpLogLevel, number> = {
  debug: 0,
  info: 1,
  notice: 2,
  warning: 3,
  error: 4,
  critical: 5,
  alert: 6,
  emergency: 7,
};

export function isMcpLogLevel(value: unknown): value is McpLogLevel {
  return typeof value === "string" && Object.hasOwn(LOG_LEVEL_SEVERITY, value);
}

export function shouldEmitLogLevel(minLevel: McpLogLevel, level: McpLogLevel): boolean {
  return LOG_LEVEL_SEVERITY[level] >= LOG_LEVEL_SEVERITY[minLevel];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isRequestId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value));
}

export interface ClientCapabilities {
  elicitation?: {
    form?: { applyDefaults?: boolean };
    url?: Record<string, unknown>;
  };
  roots?: {
    listChanged?: boolean;
  };
  [key: string]: unknown;
}

export function extractClientCapabilities(params: unknown): ClientCapabilities | undefined {
  if (!isPlainObject(params) || !isPlainObject(params.capabilities)) return undefined;
  return params.capabilities as ClientCapabilities;
}

export function hasElicitationCapability(capabilities: ClientCapabilities | undefined): boolean {
  return Boolean(capabilities && isPlainObject(capabilities.elicitation));
}

export function hasRootsCapability(capabilities: ClientCapabilities | undefined): boolean {
  return Boolean(capabilities && isPlainObject(capabilities.roots));
}

export function hasRootsListChangedCapability(
  capabilities: ClientCapabilities | undefined,
): boolean {
  return Boolean(
    capabilities && isPlainObject(capabilities.roots) && capabilities.roots.listChanged === true,
  );
}

/**
 * Parse an MCP `roots/list` response into deduplicated local directory paths.
 * Rejects non-local/remote `file://` hostnames (preventing Windows UNC/SMB NTLM leaks),
 * NUL bytes, non-file URIs, and missing or non-directory paths.
 */
export function parseRootsListResult(raw: unknown): string[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.roots)) return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const item of raw.roots) {
    if (!isPlainObject(item) || typeof item.uri !== "string") continue;
    const uri = item.uri.trim();
    if (!uri || uri.includes("\0")) continue;
    try {
      const url = new URL(uri);
      if (url.protocol !== "file:") continue;
      if (url.username !== "" || url.password !== "") continue;
      const host = url.hostname.toLowerCase();
      if (host !== "" && host !== "localhost") continue;
      const fsPath = fileURLToPath(url);
      if (!fsPath || fsPath.includes("\0")) continue;
      if (fsPath.startsWith("\\\\") || fsPath.startsWith("//")) continue;
      const normalized = resolve(fsPath);
      if (!statSync(normalized).isDirectory()) continue;
      const dedupeKey = pathKey(normalized);
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        paths.push(normalized);
      }
    } catch {
      /* Ignore malformed, remote, missing, or unsupported file:// URIs */
    }
  }
  return paths;
}

export function negotiateProtocolVersion(requested: unknown): {
  protocolVersion: string;
  supportsResourceLinks: boolean;
  supportsStructuredContent: boolean;
} {
  const protocolVersion =
    typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : LATEST_PROTOCOL_VERSION;
  return {
    protocolVersion,
    supportsResourceLinks: protocolVersion >= RESOURCE_LINK_MIN_PROTOCOL,
    supportsStructuredContent: protocolVersion >= STRUCTURED_CONTENT_MIN_PROTOCOL,
  };
}

export function createJsonRpcResponder(opts: {
  isActive: (transport: McpTransport) => boolean;
  log: (message: string) => void;
}) {
  const safeSend = async (transport: McpTransport, msg: JsonRpcMessage): Promise<void> => {
    if (!opts.isActive(transport)) return;
    try {
      await transport.send(msg);
    } catch (err) {
      opts.log(`Transport send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const sendResult = async (
    transport: McpTransport,
    id: JsonRpcId,
    result: unknown,
  ): Promise<void> => {
    const msg: JsonRpcSuccessResponse = {
      jsonrpc: JSONRPC_VERSION,
      id,
      result: result as JsonRpcSuccessResponse["result"],
    };
    await safeSend(transport, msg);
  };

  const sendError = async (
    transport: McpTransport,
    id: JsonRpcId | null,
    code: number,
    message: string,
  ): Promise<void> => {
    const msg: JsonRpcErrorResponse = {
      jsonrpc: JSONRPC_VERSION,
      id,
      error: { code, message },
    };
    await safeSend(transport, msg);
  };

  const sendNotification = async (
    transport: McpTransport,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> => {
    const msg: JsonRpcNotification = {
      jsonrpc: JSONRPC_VERSION,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await safeSend(transport, msg);
  };

  const sendRequest = async (
    transport: McpTransport,
    id: JsonRpcId,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> => {
    if (!opts.isActive(transport)) {
      throw new Error("Transport is not active.");
    }
    const msg: JsonRpcRequest = {
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await transport.send(msg);
  };

  return { sendResult, sendError, sendNotification, sendRequest };
}
