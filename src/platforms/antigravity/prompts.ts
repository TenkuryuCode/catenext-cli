import type { IsolationMode, ProjectContext } from "@catenext/shared";
import { renderExecutionBody } from "../shared/execution-body.js";
import { personaDescription, stackLine } from "../shared/persona-meta.js";
import type { AgentRenderContext, PersonaItem } from "../types.js";
import { buildAntigravityFrontmatter } from "./frontmatter.js";
import { ANTIGRAVITY_ENTRY_FILE } from "./paths.js";

/** Antigravity prompt density profile. */
export type AntigravityPromptProfile = "balanced" | "lean";

export interface AntigravityPromptOptions {
  /** Explicit profile override; otherwise auto-selected from `ctx.projectContext.work_style`. */
  profile?: AntigravityPromptProfile;
}

export interface AntigravityEntryPointerOptions extends AntigravityPromptOptions {
  projectContext?: ProjectContext;
}

const ENTRY_MARKER = "<!-- catenext:entry -->";
const ORCHESTRATOR_MARKER = "<!-- catenext:orchestrator -->";
const SUBAGENT_MARKER = "<!-- catenext:persona -->";

/** Resolve Antigravity prompt profile: explicit override wins, else `work_style === "lean"` -> `"lean"`, else `"balanced"`. */
export function resolveAntigravityPromptProfile(
  projectContext?: ProjectContext,
  explicitProfile?: AntigravityPromptProfile,
): AntigravityPromptProfile {
  if (explicitProfile) return explicitProfile;
  return projectContext?.work_style === "lean" ? "lean" : "balanced";
}

/** Resolve active repo isolation mode if configured in `projectContext`. */
export function resolveAntigravityIsolationMode(
  projectContext?: ProjectContext,
): IsolationMode | undefined {
  return projectContext?.isolation?.mode;
}

function relativeRootLink(entryPath: string, filename: string): string {
  const depth = entryPath.split("/").length - 1;
  if (depth <= 0) return `./${filename}`;
  return `${"../".repeat(depth)}${filename}`;
}

function agentsLinkFrom(entryPath: string): string {
  const depth = entryPath.split("/").length - 1;
  const prefix = depth <= 0 ? "./" : "../".repeat(depth);
  return `${prefix}.agents/agents/`;
}

function orchestratorIsolationLine(_mode: unknown, profile: AntigravityPromptProfile): string {
  return profile === "lean"
    ? "Isolation: host-managed; Catenext manages none."
    : "Isolation: host-managed (IDE worktree or current checkout); Catenext manages no worktrees. Ask before landing to default: PR | merge | revise | next.";
}

/**
 * Slim Antigravity entry pointer (`.agents/CATENEXT.md`).
 * Does not duplicate `AGENTS.md` rules and avoids forcing redundant `read_file` loops on
 * already auto-loaded rules.
 */
export function renderAntigravityEntryPointer(
  entryPath: string = ANTIGRAVITY_ENTRY_FILE,
  options: AntigravityEntryPointerOptions = {},
): string {
  const profile = resolveAntigravityPromptProfile(options.projectContext, options.profile);
  const masterLink = relativeRootLink(entryPath, "CATENEXT.md");
  const agentsMdLink = relativeRootLink(entryPath, "AGENTS.md");
  const agentsDirLink = agentsLinkFrom(entryPath);

  if (profile === "lean") {
    return [
      ENTRY_MARKER,
      "# Antigravity · Catenext entry",
      "",
      "`AGENTS.md` is auto-loaded; start with `session_brief`. Role: Catenext **orchestrator** (persona subagents follow their own agent file and brief; they never take the orchestrator role).",
      `Agents: [\`.agents/agents/\`](${agentsDirLink}) · Refs: [CATENEXT.md](${masterLink}), [AGENTS.md](${agentsMdLink}) · Skills: on-demand (\`load_skill\`) · Sync: \`catenext sync --platform antigravity\``,
      "",
    ].join("\n");
  }

  return [
    ENTRY_MARKER,
    "# Antigravity · Catenext entry",
    "",
    "`AGENTS.md` is auto-loaded by Antigravity — do not re-read it. Start with `session_brief` (`catenext brief`).",
    "Role: Catenext **orchestrator** (plan, delegate, present approvals). Persona subagents follow their own agent file and brief; they never take the orchestrator role.",
    "",
    `- Agents: [\`.agents/agents/\`](${agentsDirLink}) · Refs: [CATENEXT.md](${masterLink}), [AGENTS.md](${agentsMdLink})`,
    "- On-demand skills (`load_skill` / `.agents/skills/`): bootstrap, CLI fallback, approval details.",
    "- Sync: `catenext sync --platform antigravity`",
    "",
  ].join("\n");
}

/**
 * Antigravity orchestrator body supporting `balanced` (default) and `lean` profiles.
 * Prints only the active isolation mode and points conditional procedures to on-demand skills.
 */
export function renderAntigravityOrchestratorBody(
  ctx: AgentRenderContext,
  options: AntigravityPromptOptions = {},
): string {
  const profile = resolveAntigravityPromptProfile(ctx.projectContext, options.profile);
  const isolationMode = resolveAntigravityIsolationMode(ctx.projectContext);
  const isolationLine = orchestratorIsolationLine(isolationMode, profile);
  const personaList = ctx.personas.length
    ? ctx.personas.map((p) => `\`${p.alias}\` (${p.role})`).join(", ")
    : "(none)";

  if (profile === "lean") {
    return [
      "`AGENTS.md` is auto-loaded; start with `session_brief`.",
      `Personas: ${personaList}`,
      `- ${isolationLine}`,
      "- **Partner**: ambiguous/risky asks → 2–3 options + 1 pick. `search_context`/`catenext search` + `get_document('sync-board')`.",
      "- **Direct-edit** <= 2 files (~50 lines, low risk); else `task start` → `task brief` → send verbatim → verify → `task record`.",
      "- `1) approve / 2) revise / 3) next`; on explicit human `1`/approve reply run `catenext task|review approve <uuid> --if-snapshot <hex> --json`. Only `1`/approve runs approve (`2` revise and `3` next never do).",
      "- No `git stash`, secrets, or unapproved push. `load_skill('orchestrator-playbook')`.",
      "",
    ].join("\n");
  }

  return [
    "`AGENTS.md` is auto-loaded; start with `session_brief`.",
    `Stack: ${stackLine(ctx.stack)} · Personas: ${personaList}`,
    `- ${isolationLine}`,
    "- **Discover/partner**: challenge ambiguous/risky requests (2–3 options, trade-offs, 1 pick). Use `search_context` (MCP) / `catenext search` (CLI) and `get_document('sync-board')` before `code_map`/`symbol_search`/`graph_impact` (`scope_files`, `doc_refs`, `verify_command`); model: `personas[].platform_models.antigravity` (default `inherit`).",
    '- **Direct-edit/delegate**: edit small isolated changes directly (<= 2 files, <= ~50 lines, 1 domain, low risk, no contract change); else `catenext task start <id>` → `catenext task brief <id>` → send verbatim → verify REPORT → `catenext task record <id> --commit <sha> --branch <b> --verify "<cmd: output>" --notes "..."`.',
    "- Approvals: one card (`1) approve / 2) revise / 3) next`); on explicit human `1`/approve reply run `catenext task|review approve <uuid> --if-snapshot <hex> --json` (`approval.mode=chat`: `request_approval`, fallback 1/2/3). Only `1`/approve runs approve (`2` revise and `3` next never do); one reply/card; subagents and `manage_task` MCP never approve.",
    "- Safety: never `git stash`, secrets, or auto-merge/push. Use `load_skill('orchestrator-playbook')` (and `config-reference`, bootstrap, CLI fallback, approvals).",
    "",
  ].join("\n");
}

/** Complete Antigravity orchestrator stub (`.agents/agents/orchestrator.md`). */
export function renderAntigravityOrchestratorStub(
  ctx: AgentRenderContext,
  options: AntigravityPromptOptions = {},
): string {
  const description =
    "Catenext orchestrator — plan, delegate, approvals. Start with session_brief.";
  return [
    ...buildAntigravityFrontmatter("orchestrator", description),
    ORCHESTRATOR_MARKER,
    "",
    renderAntigravityOrchestratorBody(ctx, options),
  ].join("\n");
}

/** Antigravity persona body: the shared execution-only body (no MCP, no Catenext calls). */
export function renderAntigravityPersonaBody(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
  _options: AntigravityPromptOptions = {},
): string {
  return renderExecutionBody(p, ctx, "antigravity");
}

/** Complete Antigravity persona stub (`.agents/agents/<alias>.md`). */
export function renderAntigravityPersonaStub(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
  options: AntigravityPromptOptions = {},
): string {
  const body = `${renderAntigravityPersonaBody(p, ctx, options)}\n`;
  return [
    ...buildAntigravityFrontmatter(p.alias, personaDescription(p, "antigravity"), p),
    SUBAGENT_MARKER,
    "<!-- Generated by `catenext sync` from local personas; edit via `catenext persona set`, not this file. Format is stable across IDE/CLI. -->",
    "",
    body,
  ].join("\n");
}
