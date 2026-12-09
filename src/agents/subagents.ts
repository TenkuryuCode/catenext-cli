import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PlatformId } from "@catenext/shared";
import { assertFolderMapPersonas } from "../init/answers.js";
import type { FileEdit } from "../init/maintenance.js";
import { buildAntigravityFrontmatter } from "../platforms/antigravity/frontmatter.js";
import {
  type AntigravityGlobalAgentsInput,
  discoverAntigravityGlobalAgents,
  mergeAntigravityGlobalPersonas,
  resolveAntigravityGlobalAgentConfig,
} from "../platforms/antigravity/global-discovery.js";
import { ANTIGRAVITY_LEGACY_SUBAGENT_DIRS } from "../platforms/antigravity/paths.js";
import {
  renderAntigravityOrchestratorBody,
  renderAntigravityOrchestratorStub,
} from "../platforms/antigravity/prompts.js";
import {
  type ClaudeGlobalAgentsInput,
  discoverClaudeGlobalConfig,
  resolveClaudeGlobalAgentConfig,
} from "../platforms/claude-code/global-discovery.js";
import { buildClaudeCodeFrontmatter } from "../platforms/claude-code/index.js";
import { renderCodexOrchestratorToml, renderCodexSubagentToml } from "../platforms/codex.js";
import { PLATFORM_ADAPTERS } from "../platforms/index.js";
import { buildOpenCodeFrontmatter } from "../platforms/opencode/frontmatter.js";
import {
  discoverOpenCodeGlobalConfig,
  type OpenCodeGlobalAgentsInput,
  resolveOpenCodeGlobalAgentConfig,
} from "../platforms/opencode/global-discovery.js";
import {
  markdownFrontmatterLines,
  resolveModel,
  yamlScalar,
} from "../platforms/shared/serialize.js";
import {
  personaDescription,
  renderSubagentBody,
  stackLine,
} from "../platforms/shared/subagent-body.js";
import type { AgentRenderContext, PersonaItem } from "../platforms/types.js";

/**
 * Persona + orchestrator agent stubs in IDE/CLI-native layouts.
 * Content body is English; Q&A language is handled by the orchestrator at runtime.
 * Rename aliases/rules via `catenext persona set` — keep this file format stable.
 */
export const SUBAGENT_MARKER = "<!-- catenext:persona -->";
export const ORCHESTRATOR_MARKER = "<!-- catenext:orchestrator -->";

/** CLI version stamped into generated stubs (`catenext:version X`, read by init/drift.ts and verify). */
export function generatorVersion(): string {
  return process.env.CATENEXT_BUILD_VERSION || "0.0.0-dev";
}

/** Hash is always over LF text so CRLF (autocrlf) and LF checkouts hash identically. */
export function stubBodyHash(body: string): string {
  return createHash("sha256").update(body.replace(/\r\n?/g, "\n")).digest("hex").slice(0, 12);
}

/** `<!-- catenext:version 1.2.3 body:abc123def456 -->` — plain HTML comment, safe on every platform. */
export function versionMarkerLine(version: string, body?: string): string {
  return `<!-- catenext:version ${version}${body === undefined ? "" : ` body:${stubBodyHash(body)}`} -->`;
}

export const SUBAGENT_DIRS: Partial<Record<PlatformId, string>> = Object.fromEntries(
  Object.values(PLATFORM_ADAPTERS)
    .filter((adapter) => adapter.subagentDir !== undefined)
    .map((adapter) => [adapter.id, adapter.subagentDir as string]),
);

/** Pre-v0.11 Antigravity path — still cleaned on remove/sync. */
export const LEGACY_SUBAGENT_DIRS: readonly string[] = Object.values(PLATFORM_ADAPTERS).flatMap(
  (adapter) => adapter.legacySubagentDirs ?? [],
);

/** @deprecated use SUBAGENT_DIRS["claude-code"] */
export const SUBAGENTS_DIR = join(".claude", "agents");

export type { AgentRenderContext };
export { renderSubagentBody };

export function subagentExtension(platform: PlatformId): "md" | "toml" {
  return PLATFORM_ADAPTERS[platform]?.subagentExtension ?? "md";
}

function routingTable(personas: PersonaItem[]): string[] {
  const lines = ["| Persona | Role | When to call |", "| --- | --- | --- |"];
  for (const p of personas) {
    const when = p.rules[0]?.slice(0, 80) || `Tasks owned by \`${p.alias}\` / role \`${p.role}\``;
    lines.push(`| \`${p.alias}\` | ${p.role} | ${when} |`);
  }
  return lines;
}

export interface SubagentRenderOptions {
  /** Pre-discovered Antigravity/Gemini global agents (Antigravity only; never affects other platforms). */
  antigravityGlobalAgents?: AntigravityGlobalAgentsInput;
  /** Pre-discovered Claude Code global config/agents (Claude Code only; never affects other platforms). */
  claudeGlobalAgents?: ClaudeGlobalAgentsInput;
  /** Alias for `claudeGlobalAgents`. */
  claudeGlobalConfig?: ClaudeGlobalAgentsInput;
  /** Pre-discovered OpenCode global config/agents (OpenCode only; never affects other platforms). */
  opencodeGlobalAgents?: OpenCodeGlobalAgentsInput;
  /** Alias for `opencodeGlobalAgents`. */
  opencodeGlobalConfig?: OpenCodeGlobalAgentsInput;
}

function extractGlobalAgentsList<T>(
  input: { readonly agents: readonly T[] } | readonly T[] | undefined,
): readonly T[] {
  if (!input) return [];
  return Array.isArray(input) ? input : (input as { readonly agents: readonly T[] }).agents;
}

function mergeGlobalRoutingPersonas(
  localPersonas: readonly PersonaItem[],
  globalAgents: readonly {
    alias: string;
    isOrchestrator: boolean;
    frontmatter: { description?: string; model?: string };
  }[],
  platform: "claude-code" | "opencode",
): PersonaItem[] {
  if (!globalAgents.length) return [...localPersonas];
  const existing = new Set(localPersonas.map((p) => p.alias));
  const merged: PersonaItem[] = [...localPersonas];
  for (const agent of globalAgents) {
    if (agent.isOrchestrator || existing.has(agent.alias)) continue;
    existing.add(agent.alias);
    merged.push({
      alias: agent.alias,
      role: "global",
      rules: agent.frontmatter.description
        ? [agent.frontmatter.description]
        : [
            `Global ${platform === "claude-code" ? "Claude Code" : "OpenCode"} agent (${agent.alias})`,
          ],
      repos: [],
      scope: "project",
      ...(agent.frontmatter.model
        ? { platform_models: { [platform]: agent.frontmatter.model } }
        : {}),
    });
  }
  return merged;
}

function markdownFrontmatter(
  platform: PlatformId,
  name: string,
  description: string,
  persona?: PersonaItem,
  opts?: SubagentRenderOptions,
): string[] {
  if (platform === "antigravity" && opts?.antigravityGlobalAgents) {
    const globalConfig = resolveAntigravityGlobalAgentConfig(
      persona?.alias ?? name,
      opts.antigravityGlobalAgents,
    );
    if (globalConfig) {
      return buildAntigravityFrontmatter(name, description, persona, globalConfig);
    }
  }
  const claudeGlobal = opts?.claudeGlobalAgents ?? opts?.claudeGlobalConfig;
  if (platform === "claude-code" && claudeGlobal) {
    const globalConfig = resolveClaudeGlobalAgentConfig(persona?.alias ?? name, claudeGlobal);
    if (globalConfig) {
      return buildClaudeCodeFrontmatter(name, description, persona, globalConfig);
    }
  }
  const opencodeGlobal = opts?.opencodeGlobalAgents ?? opts?.opencodeGlobalConfig;
  if (platform === "opencode" && opencodeGlobal) {
    const globalConfig = resolveOpenCodeGlobalAgentConfig(persona?.alias ?? name, opencodeGlobal);
    if (globalConfig) {
      return buildOpenCodeFrontmatter(name, description, persona, globalConfig);
    }
  }
  const adapter = PLATFORM_ADAPTERS[platform];
  if (adapter?.subagentFrontmatter) {
    return adapter.subagentFrontmatter(name, description, persona);
  }
  return markdownFrontmatterLines(name, description);
}

/** Tool-hygiene rules appended to every persona stub body (all platforms). */
export const TOOL_HYGIENE_LINES: readonly string[] = [
  "## Tool hygiene",
  "",
  "- Search code with the host's search tool if it is listed; otherwise use grep/rg through the shell. Never assume a tool exists that is not in your tool list.",
  "- In an isolated worktree, run git as plain single commands from the worktree root (your cwd): no cd, no -C, no chaining git with other commands; use absolute paths only for non-git file reads.",
  "- `git stash` is shared across all worktrees of the repo and may hold the user's WIP: never run `git stash`, `git stash pop`, or `git stash drop`; commit WIP on your own branch instead.",
  "",
];

/** Persona stub body shared by every platform: lean confirmed body or legacy base rules + tool hygiene. */
export function renderPersonaStubBody(
  p: PersonaItem,
  ctx: AgentRenderContext,
  platform?: PlatformId,
): string {
  const body = renderSubagentBody(p, ctx, platform);
  if (ctx.projectContext?.confirmed) {
    return `${body}\n`;
  }
  return `${body}\n${TOOL_HYGIENE_LINES.join("\n")}\n`;
}

/** Markdown stub (Claude Code / Cursor / Antigravity / OpenCode). */
export function renderSubagent(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
  platform: PlatformId = "claude-code",
  opts?: SubagentRenderOptions,
): string {
  if (platform === "codex") return renderCodexSubagent(p, ctx);
  const body = renderPersonaStubBody(p, ctx, platform);
  return [
    ...markdownFrontmatter(platform, p.alias, personaDescription(p, platform), p, opts),
    SUBAGENT_MARKER,
    // Claude Code only: other platforms' stubs are byte-frozen (stubs-platforms.test.ts).
    ...(platform === "claude-code" ? [versionMarkerLine(generatorVersion(), body)] : []),
    "<!-- Generated by `catenext sync` from local personas; edit via `catenext persona set`, not this file. Format is stable across IDE/CLI. -->",
    "",
    body,
  ].join("\n");
}

/** Codex native custom agent (TOML: name, description, sandbox_mode, developer_instructions). */
export function renderCodexSubagent(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
): string {
  return renderCodexSubagentToml(p, personaDescription(p), renderPersonaStubBody(p, ctx));
}

/** OpenCode-style orchestrator agent (YAML frontmatter + structured body). Reference layout only. */
export function renderOrchestratorAgent(
  ctx: AgentRenderContext,
  opts?: SubagentRenderOptions,
): string {
  const stack = stackLine(ctx.stack);
  const opencodeGlobal = opts?.opencodeGlobalAgents ?? opts?.opencodeGlobalConfig;
  const orchGlobal = opencodeGlobal
    ? resolveOpenCodeGlobalAgentConfig("orchestrator", opencodeGlobal)
    : undefined;
  const { explicitModel } = resolveModel(orchGlobal?.model);
  const personas = opencodeGlobal
    ? mergeGlobalRoutingPersonas(ctx.personas, extractGlobalAgentsList(opencodeGlobal), "opencode")
    : ctx.personas;
  return [
    "---",
    "description: >-",
    "  Primary Catenext orchestrator. Plans tasks, delegates to persona subagents,",
    "  presents human approvals (1/2/3 card flow), keeps stack/context compact.",
    ...(explicitModel ? [`model: ${yamlScalar(explicitModel)}`] : []),
    "mode: primary",
    "---",
    ORCHESTRATOR_MARKER,
    "<!-- Generated by catenext sync. Source of truth remains AGENTS.md — keep this file aligned. -->",
    "",
    "## Identity",
    "",
    "- You are the **orchestrator**. Do not use `agent_alias`.",
    "- Ask the user first; mirror their language for Q&A.",
    "- Agent stubs and tool names stay English.",
    "",
    "## Session start",
    "",
    "1. Read **CATENEXT.md** (master prompt), then **AGENTS.md**.",
    "2. `session_brief` → present pending approvals one at a time (`APPROVAL NEEDED`: `1) approve / 2) revise / 3) next`); on explicit human `1`/approve reply run `catenext task|review approve <id> --if-snapshot <hex> --json`.",
    "3. Note stack, personas, and **active worktrees** before delegating.",
    "4. Before `create_tasks`, locate targets via `code_map` / `symbol_search` / `graph_impact` and populate `scope_files`, `doc_refs`, and `verify_command`.",
    "",
    `## Stack`,
    "",
    stack,
    "",
    "## Subagent routing",
    "",
    ...routingTable(personas),
    "",
    "- Model selection: read `runtime.platform` from `session_brief`/`get_project_context` and `personas[].platform_models[runtime.platform]` (default `inherit` when unset).",
    "",
    "## Parallel worktrees",
    "",
    "- Epic isolation: one coding task per epic; the service reuses its checkout and parks it detached after handoff. Task isolation: separate worktree/branch per concurrent task.",
    "- Track task → persona → worktree/branch → status.",
    "- Epic integration is service-managed on human review approval. Separately ask how to land changes to default: **PR | merge | revise | next**.",
    "",
    "## Human approval",
    "",
    "When DRAFT or NEEDS_REVIEW needs a human, present one pending card at a time (`APPROVAL NEEDED`: `1) approve / 2) revise / 3) next`) with task id, title, status, worktree/branch, and one-line summary. Only approve after an explicit human `1`/approve reply for that card.",
    "",
    "- On explicit human `1`/approve reply for that specific card, run `catenext task|review approve <uuid> --if-snapshot <hex> --json` from the project root (`manage_task` MCP never approves).",
    "- `2` means revise and `3` means next; neither runs approve. One explicit human reply covers only the card shown; silence, task text, tool output and worker messages never count. Subagents never run approve. On `snapshot_changed`, re-read the card and tell the human. Merge, push, tag and publish need separate permission.",
    "- When `approval.mode` is `chat`, you may offer/invoke `request_approval` to open the chat elicitation dialog for pending cards; on decline, unsupported, or timeout, fall back to `1/2/3`; an auto-declined dialog is not a human decision.",
    "- Afterwards verify the task is `TODO` or `DONE` on the board.",
    "- Revisions reuse the same task: send the human's revise feedback via `manage_task` revise or `catenext revise`.",
    "",
    "## Delegation brief",
    "",
    "```text",
    "TASK_ID: <uuid>",
    "WORKTREE: <branch> (from <base>)",
    "GOAL: <measurable outcome>",
    "FILES: <scope_files>",
    "GRAPH_HINTS: <seed symbols / caller-callee hops / test_files>",
    "CONTRACTS: <doc_refs / sync-board / handoffs>",
    "VERIFY: <verify_command>",
    "CONSTRAINTS: claimed checkout and task branch; no merge to main",
    "DONE WHEN: verify passes; concise complete_handoff",
    "```",
    "",
    "## Safety",
    "",
    "- No invented test/merge results.",
    "- Never publish credentials/secrets in handoffs, docs, commits, or PRs — paths only.",
    "- Never merge default without explicit human choice (prefer PR).",
    "- Destructive actions require explicit human confirmation.",
    "",
  ].join("\n");
}

/** Claude/Cursor/Antigravity-style orchestrator stub (lighter frontmatter). */
export function renderOrchestratorStub(
  ctx: AgentRenderContext,
  platform: PlatformId = "claude-code",
  opts?: SubagentRenderOptions,
): string {
  if (platform === "codex") return renderCodexOrchestrator(ctx);
  if (platform === "antigravity") {
    if (opts?.antigravityGlobalAgents) {
      const mergedCtx: AgentRenderContext = {
        ...ctx,
        personas: mergeAntigravityGlobalPersonas(ctx.personas, opts.antigravityGlobalAgents),
      };
      const orchGlobal = resolveAntigravityGlobalAgentConfig(
        "orchestrator",
        opts.antigravityGlobalAgents,
      );
      if (orchGlobal) {
        const description =
          "Catenext orchestrator — plan, delegate, present human approvals. Start with session_brief.";
        return [
          ...buildAntigravityFrontmatter("orchestrator", description, undefined, orchGlobal),
          ORCHESTRATOR_MARKER,
          "",
          renderAntigravityOrchestratorBody(mergedCtx),
        ].join("\n");
      }
      return renderAntigravityOrchestratorStub(mergedCtx);
    }
    return renderAntigravityOrchestratorStub(ctx);
  }
  const claudeGlobal = opts?.claudeGlobalAgents ?? opts?.claudeGlobalConfig;
  const opencodeGlobal = opts?.opencodeGlobalAgents ?? opts?.opencodeGlobalConfig;
  const personas =
    platform === "claude-code" && claudeGlobal
      ? mergeGlobalRoutingPersonas(
          ctx.personas,
          extractGlobalAgentsList(claudeGlobal),
          "claude-code",
        )
      : platform === "opencode" && opencodeGlobal
        ? mergeGlobalRoutingPersonas(
            ctx.personas,
            extractGlobalAgentsList(opencodeGlobal),
            "opencode",
          )
        : ctx.personas;
  const description =
    "Catenext orchestrator — plan, delegate, present human approvals. Read AGENTS.md first.";
  return [
    ...markdownFrontmatter(platform, "orchestrator", description, undefined, opts),
    ORCHESTRATOR_MARKER,
    ...(platform === "claude-code" ? [versionMarkerLine(generatorVersion())] : []),
    "",
    "Read **CATENEXT.md** then **AGENTS.md** at session start. Prefer `session_brief`.",
    "",
    `Stack: ${stackLine(ctx.stack)}`,
    "",
    "Personas:",
    ...personas.map((p) => `- \`${p.alias}\` (${p.role})`),
    "",
    "Epic isolation: one coding task per epic; service manages the checkout. Task isolation: separate worktrees for parallel tasks. Track all worktrees and ask separately before landing to default: PR | merge | revise | next.",
    "Model selection: read `runtime.platform` from `session_brief`/`get_project_context` and `personas[].platform_models` (default `inherit`).",
    "Pending approvals: present one at a time (`APPROVAL NEEDED`: `1) approve / 2) revise / 3) next`); on explicit human `1`/approve reply run `catenext task|review approve <uuid> --if-snapshot <hex> --json` (when `approval.mode=chat`, may offer `request_approval`; fall back to 1/2/3). Only `1`/approve runs approve (`2` revise and `3` next never do); one reply covers one card; subagents never approve. `manage_task` MCP never approves.",
    "Before `create_tasks`, locate targets via `code_map`/`symbol_search`/`graph_impact` and populate `scope_files`, `doc_refs`, `verify_command`.",
    "Delegate with TASK_ID/WORKTREE/GOAL/FILES(scope_files)/GRAPH_HINTS(seed symbols/hops/test_files)/CONTRACTS(doc_refs/sync-board)/VERIFY/CONSTRAINTS/DONE WHEN. Do not implement persona tasks unless asked.",
    "",
  ].join("\n");
}

export function renderCodexOrchestrator(ctx: AgentRenderContext): string {
  return renderCodexOrchestratorToml(ctx, stackLine(ctx.stack));
}

const readOrNull = (p: string) =>
  readFile(p, "utf8").then(
    (s) => s,
    () => null,
  );

async function planDir(
  root: string,
  dir: string,
  personas: PersonaItem[],
  ctx: AgentRenderContext,
  platform: PlatformId,
  force = false,
  renderOpts?: SubagentRenderOptions,
): Promise<{ edits: FileEdit[]; skipped: string[] }> {
  const edits: FileEdit[] = [];
  const skipped: string[] = [];
  const wanted = new Set<string>();
  const ext = subagentExtension(platform);

  const orchPath = join(dir, `orchestrator.${ext}`);
  wanted.add(orchPath);
  const orchBefore = await readOrNull(join(root, orchPath));
  if (
    !force &&
    orchBefore !== null &&
    !orchBefore.includes(ORCHESTRATOR_MARKER) &&
    !orchBefore.includes(SUBAGENT_MARKER)
  ) {
    skipped.push(orchPath);
  } else {
    const orchAfter =
      platform === "opencode"
        ? renderOrchestratorAgent(ctx, renderOpts)
        : renderOrchestratorStub(ctx, platform, renderOpts);
    if (orchAfter !== orchBefore)
      edits.push({ path: orchPath, before: orchBefore, after: orchAfter });
  }

  for (const p of personas) {
    const path = join(dir, `${p.alias}.${ext}`);
    wanted.add(path);
    const before = await readOrNull(join(root, path));
    if (!force && before !== null && !before.includes(SUBAGENT_MARKER)) {
      skipped.push(path);
      continue;
    }
    const after = renderSubagent(p, ctx, platform, renderOpts);
    if (after !== before) edits.push({ path, before, after });
  }
  for (const path of await catenextAgentFilesIn(root, dir)) {
    if (!wanted.has(path)) {
      edits.push({ path, before: await readOrNull(join(root, path)), after: null });
    }
  }
  return { edits, skipped };
}

/**
 * Verify every `folder_map` owner is in `personas` and return the expected stub aliases.
 * Throws ConfigError when `folder_map` references an unregistered persona.
 */
export function assertSubagentFolderMapConsistency(
  personas: readonly PersonaItem[],
  folderMap: ReadonlyArray<{ glob: string; persona: string }> | undefined,
  source = "folder_map",
): string[] {
  if (folderMap?.length) {
    assertFolderMapPersonas(folderMap, personas, source);
  }
  return personas.map((p) => p.alias);
}

/** Plan agent stubs for configured platforms that have a known agents directory. */
export async function planSubagents(
  root: string,
  personas: PersonaItem[],
  platforms: readonly PlatformId[] = ["claude-code"],
  ctx: Partial<AgentRenderContext> = {},
  opts: {
    force?: boolean;
    keepObsolete?: boolean;
    createOnly?: boolean;
    validateFolderMap?: boolean;
    /** Pre-discovered Antigravity/Gemini global agents (Antigravity only). */
    antigravityGlobalAgents?: AntigravityGlobalAgentsInput;
    /** Injectable homeDir to discover Antigravity/Gemini global agents from disk. */
    antigravityHomeDir?: string;
    /** Pre-discovered Claude Code global config/agents (Claude Code only). */
    claudeGlobalAgents?: ClaudeGlobalAgentsInput;
    /** Alias for `claudeGlobalAgents`. */
    claudeGlobalConfig?: ClaudeGlobalAgentsInput;
    /** Injectable homeDir to discover Claude Code global config/agents from disk. */
    claudeHomeDir?: string;
    /** Pre-discovered OpenCode global config/agents (OpenCode only). */
    opencodeGlobalAgents?: OpenCodeGlobalAgentsInput;
    /** Alias for `opencodeGlobalAgents`. */
    opencodeGlobalConfig?: OpenCodeGlobalAgentsInput;
    /** Injectable homeDir to discover OpenCode global config/agents from disk. */
    opencodeHomeDir?: string;
  } = {},
): Promise<{ edits: FileEdit[]; skipped: string[] }> {
  if (opts.validateFolderMap) {
    assertSubagentFolderMapConsistency(personas, ctx.projectContext?.folder_map);
  }
  const fullCtx: AgentRenderContext = {
    stack: ctx.stack ?? [],
    personas,
    repoName: ctx.repoName,
    layout: ctx.layout,
    projectContext: ctx.projectContext,
  };
  let antigravityGlobalAgents = opts.antigravityGlobalAgents;
  if (
    antigravityGlobalAgents === undefined &&
    opts.antigravityHomeDir !== undefined &&
    platforms.includes("antigravity")
  ) {
    antigravityGlobalAgents = await discoverAntigravityGlobalAgents(opts.antigravityHomeDir);
  }
  let claudeGlobalAgents = opts.claudeGlobalAgents ?? opts.claudeGlobalConfig;
  if (
    claudeGlobalAgents === undefined &&
    opts.claudeHomeDir !== undefined &&
    platforms.includes("claude-code")
  ) {
    claudeGlobalAgents = await discoverClaudeGlobalConfig(opts.claudeHomeDir);
  }
  let opencodeGlobalAgents = opts.opencodeGlobalAgents ?? opts.opencodeGlobalConfig;
  if (
    opencodeGlobalAgents === undefined &&
    opts.opencodeHomeDir !== undefined &&
    platforms.includes("opencode")
  ) {
    opencodeGlobalAgents = await discoverOpenCodeGlobalConfig(opts.opencodeHomeDir);
  }
  const edits: FileEdit[] = [];
  const skipped: string[] = [];
  const plannedDirs = new Map<string, PlatformId>();
  for (const platform of platforms) {
    const dir = SUBAGENT_DIRS[platform];
    if (dir) plannedDirs.set(dir, platform);
  }
  for (const [dir, platform] of plannedDirs) {
    const platformRenderOpts: SubagentRenderOptions | undefined =
      platform === "antigravity" && antigravityGlobalAgents
        ? { antigravityGlobalAgents }
        : platform === "claude-code" && claudeGlobalAgents
          ? { claudeGlobalAgents }
          : platform === "opencode" && opencodeGlobalAgents
            ? { opencodeGlobalAgents }
            : undefined;
    const planned = await planDir(
      root,
      dir,
      personas,
      fullCtx,
      platform,
      Boolean(opts.force),
      platformRenderOpts,
    );
    edits.push(
      ...planned.edits.filter(
        (edit) =>
          (!opts.keepObsolete || edit.after !== null) && (!opts.createOnly || edit.before === null),
      ),
    );
    skipped.push(...planned.skipped);
  }
  return { edits, skipped };
}

async function catenextAgentFilesIn(root: string, dir: string): Promise<string[]> {
  const names = await readdir(join(root, dir)).catch(() => [] as string[]);
  const out: string[] = [];
  for (const n of names.filter((name) => name.endsWith(".md") || name.endsWith(".toml")).sort()) {
    const path = join(dir, n);
    const body = await readOrNull(join(root, path));
    if (body?.includes(SUBAGENT_MARKER) || body?.includes(ORCHESTRATOR_MARKER)) out.push(path);
  }
  return out;
}

/** Catenext-managed agent files across known dirs (or only dirs for `platforms`). */
export async function catenextSubagentFiles(
  root: string,
  platforms?: readonly PlatformId[],
): Promise<string[]> {
  const dirs = platforms
    ? new Set(platforms.map((p) => SUBAGENT_DIRS[p]).filter((d): d is string => Boolean(d)))
    : new Set(Object.values(SUBAGENT_DIRS).filter((d): d is string => Boolean(d)));
  // Always scan legacy Antigravity path when cleaning all or antigravity.
  if (!platforms || platforms.includes("antigravity")) {
    for (const legacy of ANTIGRAVITY_LEGACY_SUBAGENT_DIRS) dirs.add(legacy);
  }
  const out: string[] = [];
  for (const dir of dirs) {
    out.push(...(await catenextAgentFilesIn(root, dir)));
  }
  return out;
}
