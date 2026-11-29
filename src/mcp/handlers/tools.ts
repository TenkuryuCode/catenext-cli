import { MCP_TOOLS, type McpToolName, type RuntimeContext } from "@catenext/shared";
import type { z } from "zod";
import { requireHumanApproval, requireHumanEpicRunApproval } from "../../core/approval-policy.js";
import { findProjectRoot, readConfig } from "../../core/config.js";
import {
  DEFAULT_SCRUB_SKIP_KEYS,
  describeRedactions,
  SCRUB_TOOL_FIELDS,
  scrubDeep,
} from "../../core/scrubber.js";
import { LocalService } from "../../service/index.js";
import { loadCatalogSkill, saveSkill } from "../../skills/index.js";
import { isPlainObject, JSONRPC_INVALID_PARAMS } from "./protocol.js";
import { buildResourceLinksForToolResult } from "./resources.js";
import type {
  CallToolResult,
  HandlerResult,
  McpToolMetric,
  ReadyContext,
  ResourceLinkContent,
  ServerContext,
} from "./types.js";

const text = (body: string): CallToolResult => ({
  content: [{ type: "text", text: body }],
  isError: true,
});

const COMPACT_DEFAULT_TOOLS = new Set<McpToolName>([
  "get_project_board",
  "session_brief",
  "get_project_context",
  "claim_task",
  "search_context",
]);

function isCompactCall(name: McpToolName, payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  if (payload.compact === false || payload.verbose === true) return false;
  return payload.compact === true || COMPACT_DEFAULT_TOOLS.has(name);
}

/** Compact JSON (no pretty-print) to save tokens; avoids duplicating payload when structuredContent is active on compact calls. */
const json = (
  data: unknown,
  notes: string[] = [],
  links: ResourceLinkContent[] = [],
  includeStructuredContent = false,
  omitTextPayload = false,
): CallToolResult => {
  const structured = includeStructuredContent && isPlainObject(data);
  const textItems: Array<{ type: "text"; text: string }> =
    structured && omitTextPayload
      ? links.length === 0 && notes.length === 0
        ? [{ type: "text", text: "ok" }]
        : []
      : [{ type: "text", text: JSON.stringify(data) }];
  return {
    content: [...textItems, ...links, ...notes.map((n) => ({ type: "text" as const, text: n }))],
    ...(structured ? { structuredContent: data } : {}),
  };
};

function zodIssues(error: z.ZodError): string {
  return error.issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
}

async function runTool(
  { service, root }: ReadyContext,
  name: McpToolName,
  parsed: unknown,
  getRuntime?: () => RuntimeContext | undefined,
): Promise<unknown> {
  if (name === "load_skill") {
    const { name: skillName, revision, source_id } = MCP_TOOLS.load_skill.input.parse(parsed);
    const primaryRoot = (await findProjectRoot(root, { managedWorktree: true })) ?? root;
    const config = await readConfig(primaryRoot).catch(() => null);
    const skill = await loadCatalogSkill(root, skillName, {
      platforms: config?.platforms,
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
  }
  if (name === "save_repo_skill") {
    const saved = await saveSkill(root, MCP_TOOLS.save_repo_skill.input.parse(parsed));
    return { path: saved.path, created: saved.created };
  }
  const result = await service.callTool(name, parsed);
  if (
    (name === "session_brief" || name === "get_project_context") &&
    service instanceof LocalService &&
    isPlainObject(result) &&
    (result as Record<string, unknown>).runtime === undefined
  ) {
    const runtime = getRuntime?.();
    if (runtime) return { ...result, runtime };
  }
  return result;
}

export function createToolInvoker(opts: {
  context: () => Promise<ServerContext>;
  log: (message: string) => void;
  supportsResourceLinks: () => boolean;
  supportsStructuredContent: () => boolean;
  getRuntime?: () => RuntimeContext | undefined;
  onToolMetric?: (metric: McpToolMetric) => void;
}) {
  const execute = async (name: McpToolName, rawArgs: unknown): Promise<CallToolResult> => {
    try {
      const schema = MCP_TOOLS[name].input;
      const initial = schema.safeParse(rawArgs ?? {});
      if (!initial.success) return text(`Input ditolak:\n${zodIssues(initial.error)}`);
      if (name === "manage_task") {
        requireHumanApproval("agent", MCP_TOOLS.manage_task.input.parse(initial.data));
      }
      if (name === "epic_run") {
        requireHumanEpicRunApproval("agent", MCP_TOOLS.epic_run.input.parse(initial.data));
      }

      const ctx = await opts.context();
      if (!ctx.ok) return text(`Catenext belum siap: ${ctx.error}`);

      const keep = SCRUB_TOOL_FIELDS[name];
      const skipKeys = keep ? new Set(keep) : DEFAULT_SCRUB_SKIP_KEYS;
      const notes: string[] = [];

      const scrubbedIn = scrubDeep(initial.data, skipKeys);
      // Sensor dapat mengubah ukuran payload; validasi ulang sebelum disimpan.
      const reparsed = schema.safeParse(scrubbedIn.value);
      if (!reparsed.success) return text(`Input ditolak:\n${zodIssues(reparsed.error)}`);
      const payload = reparsed.data;
      if (scrubbedIn.total > 0) {
        const note = describeRedactions(scrubbedIn);
        opts.log(note);
        notes.push(note);
      }

      const rawResult = await runTool(ctx, name, payload, opts.getRuntime);
      const scrubbedOut = scrubDeep(rawResult, DEFAULT_SCRUB_SKIP_KEYS);
      if (scrubbedOut.total > 0) {
        const note = describeRedactions(scrubbedOut);
        opts.log(note);
        notes.push(note);
      }
      const linked = buildResourceLinksForToolResult(
        name,
        scrubbedOut.value,
        opts.supportsResourceLinks(),
      );
      return json(
        linked.payload,
        notes,
        linked.links,
        opts.supportsStructuredContent(),
        isCompactCall(name, payload),
      );
    } catch (err) {
      return text(`Catenext: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (!opts.onToolMetric) return execute;

  const onMetric = opts.onToolMetric;
  return async (name: McpToolName, rawArgs: unknown): Promise<CallToolResult> => {
    const start = performance.now();
    const result = await execute(name, rawArgs);
    try {
      onMetric({
        tool: name,
        durationMs: Math.max(0, performance.now() - start),
        responseBytes: Buffer.byteLength(JSON.stringify(result), "utf8"),
        ok: result.isError !== true,
      });
    } catch {
      /* Telemetry failures must never affect tool responses. */
    }
    return result;
  };
}

export async function handleToolsCall(opts: {
  allowedTools: ReadonlySet<string>;
  invokeTool: (name: McpToolName, rawArgs: unknown) => Promise<CallToolResult>;
  params: unknown;
}): Promise<HandlerResult<CallToolResult>> {
  const { params } = opts;
  if (!isPlainObject(params) || typeof params.name !== "string") {
    return { ok: false, code: JSONRPC_INVALID_PARAMS, message: "Invalid tools/call params." };
  }
  if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: "Tool arguments must be an object.",
    };
  }
  if (!opts.allowedTools.has(params.name)) {
    return { ok: false, code: JSONRPC_INVALID_PARAMS, message: `Tool ${params.name} not found` };
  }
  const result = await opts.invokeTool(params.name as McpToolName, params.arguments);
  return { ok: true, result };
}
