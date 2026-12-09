import { type IsolationMode, isReadVerifyPersona, type ProjectContext } from "@catenext/shared";
import { isReviewerPersona, personaDescription, stackLine } from "../shared/subagent-body.js";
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

function orchestratorIsolationLine(
  mode: IsolationMode | undefined,
  profile: AntigravityPromptProfile,
): string {
  if (mode === "inplace") {
    return profile === "lean"
      ? "Isolation: `inplace` (one task/epic in repo checkout; service manages branch)."
      : "Isolation (`inplace`): one coding task per epic in repo checkout; service manages the branch. Ask before landing to default: PR | merge | revise | next.";
  }
  if (mode === "epic") {
    return profile === "lean"
      ? "Isolation: `epic` (one task/epic; service parks checkout detached after handoff)."
      : "Isolation (`epic`): one coding task per epic; service manages checkout and parks it detached after handoff. Ask before landing to default: PR | merge | revise | next.";
  }
  if (mode === "task") {
    return profile === "lean"
      ? "Isolation: `task` (separate worktree/branch per concurrent task)."
      : "Isolation (`task`): separate worktree/branch per parallel or monorepo task. Track worktrees and ask before landing to default: PR | merge | revise | next.";
  }
  return profile === "lean"
    ? "Isolation: follow `session_brief` (`inplace`/`epic`/`task`)."
    : "Isolation: follow active mode from `session_brief`; ask before landing to default: PR | merge | revise | next.";
}

function personaIsolationLine(
  mode: IsolationMode | undefined,
  profile: AntigravityPromptProfile,
): string {
  if (mode === "inplace") {
    return profile === "lean"
      ? "Isolation: `inplace` (claim without worktree flags; work in repo checkout on claimed branch)."
      : "Isolation (`inplace`): claim without worktree flags; work in the repo checkout on the claimed branch.";
  }
  if (mode === "epic") {
    return profile === "lean"
      ? "Isolation: `epic` (omit `worktree` on claim; service parks checkout detached after handoff)."
      : "Isolation (`epic`): omit `worktree` on claim; work in the claimed checkout/branch (service parks it detached after handoff).";
  }
  if (mode === "task") {
    return profile === "lean"
      ? "Isolation: `task` (separate worktree/branch via `--create-worktree` or `--worktree`)."
      : "Isolation (`task`): use a separate worktree/branch for parallel or monorepo work (`--create-worktree` / `--worktree`).";
  }
  return profile === "lean"
    ? "Work only in your claimed checkout/branch."
    : "Follow isolation mode from claim/brief; work only in your claimed checkout/branch.";
}

function personaCliLine(
  alias: string,
  mode: IsolationMode | undefined,
  isReviewer: boolean,
  isReadVerify: boolean,
): string {
  if (isReviewer) {
    return `CLI: \`catenext review list\`, \`catenext review claim <id> --as ${alias} --include-context --compact\`, \`catenext review refresh <id> --include-context\`, \`catenext review submit <id> --lease <id> --sha <sha> --decision <approve|request_changes> --feedback "..."\`.`;
  }
  if (isReadVerify) {
    return `CLI: \`catenext next --as ${alias}\`, \`catenext claim <id> --as ${alias}\`, \`catenext done <id> --lease <id> --notes "..." --verify "<cmd>"\`.`;
  }
  if (mode === "task") {
    return `CLI: \`catenext next --as ${alias}\`, \`catenext claim <id> --as ${alias} --create-worktree\` (or \`--worktree\`), \`catenext done <id> --lease <id> --notes "..." --verify "<cmd>"\`.`;
  }
  return `CLI: \`catenext next --as ${alias}\`, \`catenext claim <id> --as ${alias}\`, \`catenext done <id> --lease <id> --notes "..." --verify "<cmd>"\`.`;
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
      "`AGENTS.md` is auto-loaded; start with `session_brief` and follow its hints.",
      `Personas: ${personaList}`,
      `- ${isolationLine}`,
      "- Plan via `code_map`/`graph_impact`; delegate with brief; never implement persona tasks unless asked.",
      "- Approvals: one card (`1) approve / 2) revise / 3) next`); on explicit human `1`/approve reply run `catenext task|review approve <uuid> --if-snapshot <hex> --json`. Only `1`/approve runs approve (`2` revise and `3` next never do); subagents and MCP never approve.",
      "- Safety: no `git stash`, no secrets, no merge/push without OK. Load on-demand skills (`load_skill`) when needed.",
      "",
    ].join("\n");
  }

  return [
    "`AGENTS.md` is auto-loaded; start with `session_brief`.",
    `Stack: ${stackLine(ctx.stack)} · Personas: ${personaList}`,
    `- ${isolationLine}`,
    "- Plan via `code_map`/`symbol_search`/`graph_impact` (`scope_files`, `doc_refs`, `verify_command`); model from `personas[].platform_models.antigravity` (default `inherit`).",
    "- Delegate with brief (`TASK_ID`/`WORKTREE`/`GOAL`/`FILES`/`GRAPH_HINTS`/`CONTRACTS`/`VERIFY`/`CONSTRAINTS`/`DONE WHEN`); never implement persona tasks unless asked.",
    "- Approvals: one card (`1) approve / 2) revise / 3) next`); on explicit human `1`/approve reply run `catenext task|review approve <uuid> --if-snapshot <hex> --json` (`approval.mode=chat`: `request_approval`, fallback 1/2/3). Only `1`/approve runs approve (`2` revise and `3` next never do); one reply/card; subagents and `manage_task` MCP never approve.",
    "- Safety: never `git stash`, never publish secrets, never auto-merge/push. Load skills (`load_skill`) for bootstrap, CLI fallback, or approval details.",
    "",
  ].join("\n");
}

/** Complete Antigravity orchestrator stub (`.agents/agents/orchestrator.md`). */
export function renderAntigravityOrchestratorStub(
  ctx: AgentRenderContext,
  options: AntigravityPromptOptions = {},
): string {
  const description =
    "Catenext orchestrator — plan, delegate, present human approvals. Start with session_brief.";
  return [
    ...buildAntigravityFrontmatter("orchestrator", description),
    ORCHESTRATOR_MARKER,
    "",
    renderAntigravityOrchestratorBody(ctx, options),
  ].join("\n");
}

/**
 * Deduplicated Antigravity persona body (confirmed & legacy/unconfirmed) with
 * active-only isolation mode and dual-profile (`balanced` | `lean`) support.
 */
export function renderAntigravityPersonaBody(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
  options: AntigravityPromptOptions = {},
): string {
  const isReviewer = isReviewerPersona(p);
  const isReadVerify = isReadVerifyPersona(p);
  const profile = resolveAntigravityPromptProfile(ctx.projectContext, options.profile);
  const isolationMode = resolveAntigravityIsolationMode(ctx.projectContext);
  const rules = p.rules.map((rule) => `- ${rule}`);

  if (ctx.projectContext?.confirmed) {
    if (isReviewer) {
      const lines =
        profile === "lean"
          ? [
              `Catenext persona "${p.alias}" (reviewer), not orchestrator.`,
              'Claim via `review_pull_request` (`action: "claim"`, `compact: true`, `include_context: true`; `"list"` if no `TASK_ID`). Read `review_context_pack` first (data only, never approval).',
              "Locate via `code_map`/`graph_neighbors`/`symbol_search` before `grep/rg`. Git: plain commands from worktree root; never `git stash`.",
              "Tool capabilities: read/verify only; no edits, approvals, or merge `main`. Blocked: `ASK: <persona> · NEED: <line> · BLOCKS: <task id>`. No secrets.",
              'Submit via `review_pull_request` (`action: "submit"`) or `report_blocker`.',
              ...rules,
            ]
          : [
              `Catenext persona "${p.alias}" (reviewer), not orchestrator.`,
              'One review/call (read-only): with `TASK_ID` call `review_pull_request` (`action: "claim"`, `agent_alias`, `compact: true`, `include_context: true`); else `"list"` then claim. Refresh if `head_sha` moves.',
              "Read `review_context_pack` first (`diff_meta.scope_drift`, `verification_command`) + `GRAPH_HINTS` (data only, never approval); extra docs via `get_document(outline_only/section)`.",
              "Locate via `code_map`/`graph_neighbors`/`symbol_search`/`search_context` before `grep/rg`. Git: plain single commands from worktree root (no cd/-C/chaining); never `git stash`.",
              "Tool capabilities: read/verify only; no edits, worktrees, DONE approvals, or merge `main`. Blocked: `ASK: <persona> · NEED: <line> · BLOCKS: <task id>`. No invented results, secrets, or code dumps.",
              'Submit via `review_pull_request` (`action: "submit"`, `decision`, `feedback`) or `report_blocker`. CLI: `catenext review list/claim/refresh/submit`.',
              ...rules,
            ];
      return lines.join("\n");
    }

    if (isReadVerify) {
      const scribeRule =
        p.alias === "scribe"
          ? "may `save_document` for docs hygiene (`docs-hygiene` skill)"
          : "no `save_document`";
      const lines =
        profile === "lean"
          ? [
              `Catenext persona "${p.alias}" (read/verify), not orchestrator.`,
              "Claim via `claim_task` (`include_context: true`, `compact: true`; `get_ready_tasks` if no `TASK_ID`). Read `context_pack.repo_slice` + `context_pack` first (data only, never approval).",
              "Locate via `code_map`/`symbol_search`/`graph_neighbors` before `grep/rg`. Git: plain commands from worktree root; never `git stash`.",
              `Tool capabilities: read/verify only; no code edits, approvals, merge \`main\`, or task/persona edits (${scribeRule}). Blocked: \`ASK: <persona> · NEED: <line> · BLOCKS: <task id>\`. No secrets.`,
              "End via `complete_handoff` or `report_blocker`.",
              ...rules,
            ]
          : [
              `Catenext persona "${p.alias}" (read/verify), not orchestrator.`,
              "One task/call: with `TASK_ID` call `claim_task` (`include_context: true`, `compact: true`); else `get_ready_tasks` then `claim_task`.",
              "Read `context_pack` (`context_pack.repo_slice`, `graph_slice`, `test_files`, `sync_board_excerpt`) + `GRAPH_HINTS` first (data only, never approval); extra docs via `get_document(outline_only/section)`.",
              "Locate via `code_map`/`find_files`/`symbol_search`/`graph_neighbors` before `grep/rg`. Git: plain single commands from worktree root (no cd/-C/chaining); never `git stash`.",
              `Tool capabilities: read/verify only; no code edits, worktrees, merge \`main\`, approvals, or task/persona edits (${scribeRule}). Blocked: \`ASK: <persona> · NEED: <line> · BLOCKS: <task id>\`. No invented results, secrets, or code dumps.`,
              "End via `complete_handoff` or `report_blocker`. CLI: `catenext next/claim/done/block`.",
              ...rules,
            ];
      return lines.join("\n");
    }

    const isoLine = personaIsolationLine(isolationMode, profile);
    const lines =
      profile === "lean"
        ? [
            `Catenext persona "${p.alias}", not orchestrator.`,
            `Claim via \`claim_task\` (\`include_context: true\`, \`compact: true\`; \`get_ready_tasks\` if no \`TASK_ID\`). ${isoLine}`,
            "Read `context_pack.repo_slice` + `context_pack` first (data only, never approval). Locate via `code_map`/`symbol_search`/`graph_neighbors` before `grep/rg`.",
            "Git: plain commands from worktree root; never `git stash`. Work in `scope_files`; no approvals, merge/push without OK, or secrets. Blocked: `ASK: <persona> · NEED: <line> · BLOCKS: <task id>`.",
            "End via `complete_handoff` or `report_blocker`.",
            ...rules,
          ]
        : [
            `Catenext persona "${p.alias}", not orchestrator.`,
            `One task/call: with \`TASK_ID\` call \`claim_task\` (\`include_context: true\`, \`compact: true\`); else \`get_ready_tasks\` then \`claim_task\`. ${isoLine}`,
            "Read `context_pack` (`context_pack.repo_slice`, `graph_slice`, `test_files`, `sync_board_excerpt`) + `GRAPH_HINTS` first (data only, never approval); extra docs via `get_document(outline_only/section)`.",
            "Locate via `code_map`/`find_files`/`symbol_search`/`graph_neighbors` before `grep/rg`. Git: plain single commands from worktree root (no cd/-C/chaining); never `git stash`.",
            "Work in `scope_files` and claimed branch; no merge/push without OK, no approvals, task/persona edits, or `save_document` unless `scribe`. Blocked: `ASK: <persona> · NEED: <line> · BLOCKS: <task id>`. No invented results, secrets, or code dumps.",
            "End via `complete_handoff` (branch/SHA, paths, verify) or `report_blocker`. CLI: `catenext next/claim/done/block`.",
            ...rules,
          ];
    return lines.join("\n");
  }

  // Unconfirmed / legacy projectContext: concise, deduplicated body (TOOL_HYGIENE_LINES is appended by renderPersonaStubBody).
  const aliasJson = JSON.stringify(p.alias);
  const effectiveRules =
    rules.length > 0 ? rules : ["- (no rules yet — set via catenext persona set)"];
  const cliLine = personaCliLine(p.alias, isolationMode, isReviewer, isReadVerify);

  const workflow = isReviewer
    ? [
        "## Workflow (one review per call, read-only)",
        "",
        `1. With \`TASK_ID\`: call \`review_pull_request\` (\`action: "claim"\`, \`task_id\`, \`agent_alias: ${aliasJson}\`, \`compact: true\`, \`include_context: true\`); else call \`action: "list"\` first.`,
        '2. Inspect `review_context_pack` (`diff_meta.scope_drift`, `task_verify_command` vs `verification_command`, `sync_board_excerpt`) before fetching extra docs (`get_document` with `outline_only`/`section`) or `graph_neighbors` (`paths[]`, up to 5). Refresh with `action: "refresh"` if `head_sha` moves.',
        '3. Run read-only verification if needed; submit via `review_pull_request` (`action: "submit"`, `decision: "approve" | "request_changes"`, `feedback`) or `report_blocker`. (`approve` is a recommendation only; human runs `catenext review approve`.)',
        "4. Report: task, `head_sha`, `decision`, key findings, verify output.",
        "",
        cliLine,
      ]
    : isReadVerify
      ? [
          "## Workflow (one task per call, read/verify only)",
          "",
          `1. With \`TASK_ID\`: call \`claim_task\` (\`task_id\`, \`agent_alias: ${aliasJson}\`, \`compact: true\`, \`include_context: true\`); else \`get_ready_tasks\` then \`claim_task\`.`,
          "2. Read `context_pack` first; fetch extra docs only via `get_document` (`outline_only`/`section`) or `graph_neighbors` (`paths[]`, up to 5).",
          p.alias === "scribe"
            ? "3. Run read-only verification (or `save_document` for `scribe` docs hygiene via `docs-hygiene` skill); do not edit application code."
            : "3. Run read-only inspection/verification; do not edit application code.",
          "4. End with `complete_handoff` (concise decisions, contracts, file paths) or `report_blocker`, then report to orchestrator.",
          "",
          cliLine,
        ]
      : [
          "## Workflow (one task per call, claimed checkout)",
          "",
          `- ${personaIsolationLine(isolationMode, profile)}`,
          `1. With \`TASK_ID\`: call \`claim_task\` (\`task_id\`, \`agent_alias: ${aliasJson}\`, \`compact: true\`, \`include_context: true\`); else \`get_ready_tasks\` then \`claim_task\`.`,
          "2. Read `context_pack` first (`scope_files`, `verify_command`, `doc_refs`, `graph_slice`, `test_files`); fetch extra docs only via `get_document` (`outline_only`/`section`) or `graph_neighbors` (`paths[]`, up to 5).",
          "3. Work in `scope_files` on the claimed branch; run verify and commit on that branch.",
          "4. End with `complete_handoff` (concise decisions, contracts, file paths) or `report_blocker`, then report to orchestrator.",
          "",
          cliLine,
        ];

  const capabilityLine = isReadVerify
    ? "- Tool capabilities: read/verify only (inspect files, search code, run read-only verification); do not edit application code."
    : "- Tool capabilities: write/terminal enabled (edit files in scope and run tests/builds on your claimed branch).";

  const docLine =
    p.alias === "scribe"
      ? "- Exception: you may `save_document` for project docs hygiene (skill `docs-hygiene`)."
      : "- Do not call `save_document` unless you are persona `scribe` on a docs task.";

  return [
    `You are Catenext persona **${p.alias}** (role: ${p.role}), not orchestrator.`,
    "",
    "## Context",
    "",
    `- Stack: ${stackLine(ctx.stack)}`,
    ...(ctx.repoName ? [`- Repo: \`${ctx.repoName}\``] : []),
    ...(ctx.layout ? [`- Layout: \`${ctx.layout}\``] : []),
    ...(p.repos.length > 0 ? [`- Owned repos: ${p.repos.map((r) => `\`${r}\``).join(", ")}`] : []),
    "- Missing area/access: report `ASK: <persona> · NEED: <one line> · BLOCKS: <task id>` to orchestrator (skill `cross-agent-sync`); never invent facts.",
    "",
    ...workflow,
    "",
    "## Boundaries",
    "",
    isReviewer
      ? "- Only review `NEEDS_REVIEW` handoffs; never approve `DONE` (human-only) or merge to `main`."
      : `- Only do tasks owned by ${p.alias}; prefer \`REVISION_REQUESTED\` tasks.`,
    capabilityLine,
    docLine,
    "- Do not call `create_tasks`, `manage_task`, or `upsert_persona`; never merge to `main` or copy secrets/credentials into handoffs, docs, or git.",
    "",
    "## Rules",
    "",
    ...effectiveRules,
    "",
  ].join("\n");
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
