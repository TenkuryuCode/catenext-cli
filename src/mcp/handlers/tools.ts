import {
  formatSearchHitsText,
  MCP_TOOLS,
  type McpToolName,
  type RuntimeContext,
  type SearchHit,
} from "@catenext/shared";
import type { z } from "zod";
import { requireHumanApproval } from "../../core/approval-policy.js";
import { findProjectRoot, readConfig } from "../../core/config.js";
import {
  DEFAULT_SCRUB_SKIP_KEYS,
  describeRedactions,
  SCRUB_TOOL_FIELDS,
  scrubDeep,
  scrubText,
} from "../../core/scrubber.js";
import { LocalService } from "../../service/index.js";
import { loadCatalogSkill, saveSkill } from "../../skills/index.js";
import { mcpCompactEnabled } from "../catalog.js";
import { type ElicitFn, handleRequestApproval } from "./approval.js";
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

/** Compact JSON (no pretty-print) to save tokens while keeping text content readable by all MCP clients. */
const json = (
  data: unknown,
  notes: string[] = [],
  links: ResourceLinkContent[] = [],
  includeStructuredContent = false,
  textOverride?: string,
): CallToolResult => {
  const structured = includeStructuredContent && isPlainObject(data);
  return {
    content: [
      { type: "text", text: textOverride ?? JSON.stringify(data) },
      ...links,
      ...notes.map((n) => ({ type: "text" as const, text: n })),
    ],
    ...(structured ? { structuredContent: data } : {}),
  };
};

function zodIssues(error: z.ZodError): string {
  return error.issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
}

/**
 * MCP compact default for session_brief: keep only the next complete approval card (all safety
 * fields intact) plus totals/groups. `verbose: true` or `CATENEXT_MCP_COMPACT=0` keep every card.
 */
export function compactSessionBrief(
  name: McpToolName,
  parsed: unknown,
  result: unknown,
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  if (name !== "session_brief" || !mcpCompactEnabled(env) || !isPlainObject(result)) return result;
  if (isPlainObject(parsed) && parsed.verbose === true) return result;
  const cards = (result as Record<string, unknown>).pending_approvals;
  if (!Array.isArray(cards) || cards.length <= 1) return result;
  return { ...result, pending_approvals: cards.slice(0, 1) };
}

async function runTool(
  { service, root }: ReadyContext,
  name: McpToolName,
  parsed: unknown,
  getRuntime?: () => RuntimeContext | undefined,
  elicitation?: { hasCapability: () => boolean; elicit?: ElicitFn },
): Promise<unknown> {
  if (name === "request_approval") {
    return handleRequestApproval({
      service,
      input: MCP_TOOLS.request_approval.input.parse(parsed),
      hasElicitationCapability: elicitation?.hasCapability() ?? false,
      elicit: elicitation?.elicit,
      runtime: getRuntime?.(),
    });
  }
  if (name === "load_skill") {
    const { name: skillName, revision, source_id } = MCP_TOOLS.load_skill.input.parse(parsed);
    const primaryRoot = (await findProjectRoot(root)) ?? root;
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
  const result = compactSessionBrief(name, parsed, await service.callTool(name, parsed));
  if (
    (name === "session_brief" || name === "get_project_context") &&
    service instanceof LocalService &&
    isPlainObject(result)
  ) {
    const enriched: Record<string, unknown> = { ...result };
    if (enriched.repo_root === undefined) enriched.repo_root = root;
    if (enriched.repo_name === undefined) enriched.repo_name = service.getConfig().repo_name;
    if (enriched.runtime === undefined) {
      const runtime = getRuntime?.();
      if (runtime) enriched.runtime = runtime;
    }
    return enriched;
  }
  return result;
}

export function createToolInvoker(opts: {
  context: () => Promise<ServerContext>;
  log: (message: string) => void;
  supportsResourceLinks: () => boolean;
  supportsStructuredContent: () => boolean;
  getRuntime?: () => RuntimeContext | undefined;
  hasElicitationCapability?: () => boolean;
  elicit?: ElicitFn;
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

      const rawResult = await runTool(ctx, name, payload, opts.getRuntime, {
        hasCapability: opts.hasElicitationCapability ?? (() => false),
        elicit: opts.elicit,
      });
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
      const textOverride =
        name === "search_context" &&
        isPlainObject(linked.payload) &&
        Array.isArray(linked.payload.hits)
          ? formatSearchHitsText(linked.payload.hits as SearchHit[])
          : undefined;
      return json(
        linked.payload,
        notes,
        linked.links,
        opts.supportsStructuredContent(),
        textOverride,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return text(`Catenext: ${scrubText(message)}`);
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
