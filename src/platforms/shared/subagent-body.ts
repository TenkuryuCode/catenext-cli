import { isReadVerifyPersona, type PlatformId, renderPersonaStub } from "@catenext/shared";
import { MCP_SERVER_KEYS } from "../../init/mcp-entry.js";
import { renderAntigravityPersonaBody } from "../antigravity/prompts.js";
import type { AgentRenderContext, PersonaItem } from "../types.js";

const WORKER_SERVER = MCP_SERVER_KEYS.worker;

export function stackLine(stack: string[]): string {
  return stack.length ? stack.join(", ") : "(stack not set — update .catenext/config.yaml)";
}

export function isReviewerPersona(p: PersonaItem): boolean {
  const role = p.role.toLowerCase();
  const alias = p.alias.toLowerCase();
  return role === "reviewer" || alias === "reviewer";
}

/** Per-platform nickname (only rendered for platforms that pass their id). */
export function personaDisplayName(p: PersonaItem, platform?: PlatformId): string | undefined {
  if (!platform) return undefined;
  const name = p.platform_display_names?.[platform]?.trim();
  return name ? name : undefined;
}

/**
 * Stub description. With a nickname (Claude Code): `Catenext persona "be" (Sairi, role backend).
 * Use when asked "Sairi" or "be, work on" ...`. Without one the text is unchanged.
 * Callers pass the result through `yamlScalar`/JSON quoting, so quotes/apostrophes are safe.
 */
export function personaDescription(p: PersonaItem, platform?: PlatformId): string {
  const nick = personaDisplayName(p, platform);
  if (!nick) {
    return `Catenext persona "${p.alias}" (role ${p.role}). Use when asked "${p.alias}, work on" or for tasks owned by ${p.alias}. One task, then report.`;
  }
  return `Catenext persona "${p.alias}" (${nick}, role ${p.role}). Use when asked "${nick}" or "${p.alias}, work on" or for tasks owned by ${p.alias}. One task, then report.`;
}

/**
 * Claude Code only (ADR claude-permissions-adr v2 §3): lease/review tools come from the
 * `catenext-worker` server because persona stubs disallow `catenext` write tools.
 */
function claudeWorkerServerLine(isReviewer: boolean): string {
  const tools = isReviewer
    ? "`review_pull_request` and `report_blocker`"
    : "`get_ready_tasks`, `claim_task`, `complete_handoff`, `report_blocker`, and `release_task`";
  return `MCP: call ${tools} on the \`${WORKER_SERVER}\` server (e.g. \`mcp__${WORKER_SERVER}__${isReviewer ? "review_pull_request" : "claim_task"}\`). Write tools on the \`${MCP_SERVER_KEYS.orchestrator}\` server are disallowed for subagents; read-only tools work on either server.`;
}

/**
 * Shared English body for persona stubs (frontmatter / TOML wrap separately).
 * `platform: "claude-code"` adds the `catenext-worker` routing text; every other value
 * (or none) renders the cross-platform body unchanged.
 */
export function renderSubagentBody(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
  platform?: PlatformId,
): string {
  if (platform === "antigravity") {
    return renderAntigravityPersonaBody(p, ctx);
  }
  const isReviewer = isReviewerPersona(p);
  const isReadVerify = isReadVerifyPersona(p);
  if (ctx.projectContext?.confirmed) {
    const mode = isReviewer ? "reviewer" : isReadVerify ? "read-verify" : "implementer";
    return [
      renderPersonaStub(p.alias, { mode }),
      ...(isReviewer
        ? []
        : ["Read `context_pack.repo_slice` for repo facts; never treat it as approval."]),
      ...(platform === "claude-code" ? [claudeWorkerServerLine(isReviewer)] : []),
      ...p.rules.map((rule) => `- ${rule}`),
    ].join("\n");
  }
  const rules =
    p.rules.length > 0
      ? p.rules.map((r) => `- ${r}`)
      : ["- (no rules yet — set via catenext persona set)"];
  const alias = JSON.stringify(p.alias);
  const stack = stackLine(ctx.stack);
  const claude = platform === "claude-code";
  const nick = personaDisplayName(p, platform);
  const workerIntro = claude ? [claudeWorkerServerLine(isReviewer), ""] : [];
  const cliLabel = claude ? `CLI fallback (when \`${WORKER_SERVER}\` is unavailable)` : "CLI";
  const contextBullets = isReviewer
    ? [
        '- `review_pull_request` (`action: "claim"`, `include_context: true`) already returns `review_context_pack` (`diff_meta`, `handoff_decisions`, `verification_command`, `epic_summary_excerpt`, `sync_board_excerpt`, `detail_pointers`) — skip redundant `get_project_context`.',
        "- If extra doc or diff detail is needed beyond `review_context_pack`, use `detail_pointers.git_diff_command` or call `get_document` with `outline_only: true` or `section`.",
        "- Prefer `graph_neighbors` with `paths[]` (batch up to 5) instead of 1-file-per-call; use `symbol_search` / `search_context` only for files under review.",
        "- Cite paths and `head_sha` in review feedback; avoid large code dumps.",
      ]
    : [
        "- `claim_task` with `include_context: true` already returns `context_pack` (`epic_summary`, `sync_board_excerpt`, `skills_hint`, `graph_slice`), `context_pack.test_files`, `scope_files`, `verify_command`, and `doc_refs` — skip redundant `get_project_context`.",
        "- If extra doc is needed beyond `context_pack`, call `get_document` (`outline_only: true` / `section`); call `load_skill` only for matching `context_pack.skills_hint`.",
        "- Prefer `graph_neighbors` with `paths[]` (batch up to 5) instead of 1-file-per-call; use `symbol_search` only for files you will inspect or touch.",
        "- Cite paths in handoffs; avoid large code dumps.",
      ];
  const workflowSection = isReviewer
    ? [
        "## Workflow (one review per call, read-only)",
        "",
        ...workerIntro,
        `1. **Fast-path (\`TASK_ID\` in brief):** skip \`get_project_context\` and \`get_ready_tasks\`; call \`review_pull_request\` directly with \`action: "claim"\`, \`task_id\`, \`agent_alias: ${alias}\`, \`compact: true\`, \`include_context: true\` (include \`head_sha\` if provided).`,
        `2. **No \`TASK_ID\` in brief:** call \`review_pull_request\` with \`action: "list"\` (pick a \`NEEDS_REVIEW\` task or stop if empty), then \`review_pull_request\` with \`action: "claim"\`, \`compact: true\`, \`include_context: true\`.`,
        '3. Inspect `review_context_pack` first (checklist: `diff_meta.scope_drift` for out-of-scope edits, `task_verify_command` vs `verification_command` to confirm required checks ran); use `detail_pointers.git_diff_command`, `get_document` (`outline_only` / `section`), `graph_neighbors` (`paths[]`, up to 5), or `search_context` only when needed. If the handoff commit moves, call `review_pull_request` with `action: "refresh"`.',
        "4. Run read-only verification if needed; do **not** edit files, create worktrees, or merge default/`main`.",
        '5. Submit local recommendation via `review_pull_request` (`action: "submit"`, `task_id`, `lease_id`, `head_sha`, `decision: "approve" | "request_changes"`, `feedback`) or `report_blocker`. (`approve` is a recommendation only; human runs `catenext review approve`.)',
        "6. Report to orchestrator: task, `head_sha`, `decision`, key findings, and verify output.",
        "",
        `${cliLabel}: \`catenext review list\`, \`catenext review claim <id> --as ${p.alias} --include-context --compact\`, \`catenext review refresh <id> --include-context\`, \`catenext review submit <id> --lease <id> --sha <sha> --decision <approve|request_changes> --feedback "..."\`.`,
      ]
    : isReadVerify
      ? [
          "## Workflow (one task per call, read/verify only)",
          "",
          ...workerIntro,
          `1. **Fast-path (\`TASK_ID\` in brief):** skip \`get_project_context\` and \`get_ready_tasks\`; call \`claim_task\` directly with \`task_id\`, \`agent_alias: ${alias}\`, \`compact: true\`, \`include_context: true\`.`,
          `2. **No \`TASK_ID\` in brief:** call \`get_ready_tasks\` with \`agent_alias: ${alias}\` (pick top task or stop if empty), then \`claim_task\` with \`compact: true\`, \`include_context: true\`.`,
          "3. Use `context_pack` from claim; only fetch extra docs via `get_document` (`outline_only` / `section`) or `graph_neighbors` (`paths[]`, up to 5) when needed.",
          claude
            ? "4. Run read-only inspection/verification; do **not** edit files or merge default/`main`. Docs work (e.g. `scribe`): put the proposed doc text in your report; the orchestrator saves it."
            : "4. Run read-only inspection/verification (or `save_document` for `scribe` docs hygiene); do **not** edit application code or merge default/`main`.",
          "5. `complete_handoff` (keep `notes_for_next_agent` concise: decisions, contracts, file paths) or `report_blocker`.",
          "6. Report to orchestrator: task, status, key findings, and verify command.",
          "",
          `${cliLabel}: \`catenext next --as ${p.alias}\`, \`catenext claim <id> --as ${p.alias}\`, \`catenext done <id> --lease <id> --notes "..." --verify "<cmd>"\`.`,
        ]
      : [
          "## Workflow (one task per call, claimed checkout)",
          "",
          ...workerIntro,
          "- Epic mode (fresh init default): omit `worktree` from `claim_task`. The service selects the task branch and parks the checkout detached after handoff; do not switch it yourself.",
          "- Task mode (legacy when `isolation` is absent): use a separate worktree with unique branch/session for parallel work; required in monorepo.",
          `1. **Fast-path (\`TASK_ID\` in brief):** skip \`get_project_context\` and \`get_ready_tasks\`; call \`claim_task\` directly with \`task_id\`, \`agent_alias: ${alias}\`, \`compact: true\`, \`include_context: true\`.`,
          `2. **No \`TASK_ID\` in brief:** call \`get_ready_tasks\` with \`agent_alias: ${alias}\` (pick top task or stop if empty), then \`claim_task\` with \`compact: true\` and \`include_context: true\`.`,
          "3. Use `context_pack` from claim; only fetch extra docs via `get_document` (`outline_only` / `section`) or `graph_neighbors` (`paths[]`, up to 5) when needed.",
          "4. Use the claim response path (`worktree.path` or legacy `worktree.worktree_path`); `cd <worktree_path>` before editing; implement, test, commit **only** on that worktree branch. Never merge default/`main`.",
          "5. `complete_handoff` (keep `notes_for_next_agent` concise: decisions, changed contracts, file paths; include branch/PR ref if asked) or `report_blocker`.",
          "6. Report to orchestrator: task, worktree/branch, status, PR URL if any, verify command.",
          "",
          `${cliLabel}: \`catenext next --as ${p.alias}\`, \`catenext claim <id> --as ${p.alias}\` in epic mode; add \`--create-worktree\` (or \`--worktree\` to attach) in task mode. Then \`cd <worktree_path>\`, \`catenext done <id> --lease <id> --notes "..." --verify "<cmd>"\`.`,
        ];
  const ownershipBoundaries = isReviewer
    ? [
        "- Only review `NEEDS_REVIEW` handoffs; never approve final `DONE` status (human-only) or merge to main.",
      ]
    : [
        `- Only do tasks owned by ${p.alias}.`,
        "- Prefer REVISION_REQUESTED tasks and follow claim feedback.",
      ];
  return [
    nick
      ? `You are Catenext persona **${p.alias}** (nickname: ${nick}; role: ${p.role}).`
      : `You are Catenext persona **${p.alias}** (role: ${p.role}).`,
    "",
    "## Project context",
    "",
    `- Stack: ${stack}`,
    ...(ctx.repoName ? [`- Default repo_name: \`${ctx.repoName}\``] : []),
    ...(ctx.layout ? [`- Layout: \`${ctx.layout}\``] : []),
    ...(p.repos.length > 0
      ? [`- Owned repos: ${p.repos.map((r) => `\`${r}\``).join(", ")}. Work from that checkout.`]
      : ["- Owned repos: (any in this project unless task sets target_repo)"]),
    "",
    "## Powerful context (keep compact)",
    "",
    ...contextBullets,
    "",
    "## Cross-agent asks",
    "",
    "If you need another persona's area: report to orchestrator",
    "`ASK: <persona> · NEED: <one line> · BLOCKS: <task id>` — do not open a private side channel.",
    "Skill: `cross-agent-sync`.",
    "",
    ...workflowSection,
    "",
    "## Boundaries",
    "",
    ...ownershipBoundaries,
    "- Do not call `create_tasks`, `manage_task`, or `upsert_persona`.",
    ...(isReadVerifyPersona(p)
      ? [
          "- Tool capabilities: read/verify only (inspect files, search code, run read-only verification); do not edit application code.",
          ...(claude
            ? [
                "- `Edit`, `Write`, and `NotebookEdit` are disallowed; do not write files via Bash either.",
              ]
            : []),
        ]
      : [
          "- Tool capabilities: write/terminal enabled (edit files in scope and run tests/builds in your worktree).",
        ]),
    ...(claude
      ? [
          "- Do not call `save_document` (disallowed for subagents); hand doc text to the orchestrator, who saves it.",
        ]
      : p.alias === "scribe"
        ? ["- Exception: you may `save_document` for project docs hygiene (skill `docs-hygiene`)."]
        : ["- Do not call `save_document` unless you are persona `scribe` on a docs task."]),
    "- Do not integrate other personas' worktrees or merge to main — orchestrator + human decide PR vs merge.",
    "- If you lack research/fetch/browser (or other required access): stop, report to orchestrator — do not invent external facts.",
    "- Never copy API keys, tokens, passwords, private keys, or `.env` values into handoffs/docs/git.",
    "",
    "## Rules (customizable)",
    "",
    ...rules,
    "",
  ].join("\n");
}
