import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderSkill, SKILLS_DIR } from "./index.js";

export type SeedSkill = {
  name: string;
  when_to_use: string;
  content: string;
};

/** Built-in skills written on init/sync when missing. */
export const DEFAULT_SKILLS: SeedSkill[] = [
  {
    name: "cross-agent-sync",
    when_to_use: "Kickoff brainstorm or when personas need shared contracts across areas",
    content: [
      "# Cross-agent sync",
      "",
      "## Kickoff brainstorm (orchestrator-led)",
      "",
      "Before parallel worktrees:",
      "1. Pick personas that share a surface (e.g. be + fe + security).",
      "2. Run a short sync round (chat or sequential briefs). Capture only decisions.",
      "3. Write outcomes to document slug `sync-board` via `save_document`.",
      "4. Each persona reads `sync-board` after claim; do not invent contracts.",
      "",
      "## Ongoing communication",
      "",
      "- Personas do not DM each other out of band.",
      "- Need something from another area? Report to orchestrator with:",
      "  ASK: <persona> · NEED: <one line> · BLOCKS: <task id>",
      "- Orchestrator updates `sync-board` or delegates a tiny clarifying task.",
      "- Handoffs stay the durable record for completed work.",
      "",
      "## sync-board format (compact)",
      "",
      "```text",
      "UPDATED: <iso>",
      "DECISIONS:",
      "- …",
      "CONTRACTS:",
      "- be ↔ fe: …",
      "OPEN ASKS:",
      "- from fe to be: …",
      "```",
      "",
      "No secrets. No code dumps. Paths only.",
    ].join("\n"),
  },
  {
    name: "docs-hygiene",
    when_to_use: "When project docs are stale, duplicated, or need a tidy pass",
    content: [
      "# Docs hygiene",
      "",
      "Owner: persona `scribe` (or orchestrator if scribe absent).",
      "",
      "## Checklist",
      "",
      "1. `catenext doc list` (MCP `get_project_context`; optional `include_archived`) — drop empty or duplicate slugs; add `--include-archived` to audit soft-archived docs (`[arsip]`).",
      "2. Keep `blueprint`, `orchestrator`, `permissions`, `sync-board` current.",
      "3. One topic per doc; titles ≤120 chars; no secrets or code dumps.",
      "4. Bump via `save_document` / `catenext doc save` with correct `expected_version`.",
      "5. Link related slugs in one line at the top when helpful.",
      "",
      "## Archive (soft)",
      "",
      "When a doc is superseded, duplicated, or obsolete but worth keeping:",
      "",
      "- `catenext doc archive <slug>` (MCP `archive_document`) sets `archived_at`; hidden from default list, context, and search.",
      "- `catenext doc restore <slug>` (MCP `restore_document`) if archived by mistake.",
      "- Prefer archive over delete; do not edit task handoff history.",
      "",
      "## Long or unwieldy docs",
      "",
      "Before loading full content into context:",
      "",
      "- `catenext doc get <slug> --outline` (MCP `get_document` + `outline_only`) — heading tree only.",
      '- `catenext doc get <slug> --section "<heading>"` (MCP `get_document` + `section`) — one section; heading match is exact (including `#` in titles).',
      "",
      "To split: outline the doc, carve stable sections into new slugs via `save_document`, add cross-links at the top of each, then archive the monolith slug if nothing unique remains.",
      "",
      "## Output",
      "",
      "Report: kept / merged / archived (`<slug>`) / split (`<from>` → `<new slugs>`) / still open questions.",
      "Do not rewrite history of task handoffs; only project documents.",
    ].join("\n"),
  },
  {
    name: "quick-start",
    when_to_use: "First session in a Catenext repo or when orienting a new user on any IDE/CLI",
    content: [
      "# Quick start",
      "",
      "## First-session boot",
      "",
      "1. Run `session_brief` (or `catenext brief`) and `get_project_context`.",
      "2. If `pending_approvals` is non-empty, present one decision at a time using `human-approval-flow`.",
      "3. Summarize the repo state in the user's language in plain terms (no raw JSON dumps).",
      "4. Suggest 1-2-3 concrete next actions: present pending approvals (`1) approve / 2) revise / 3) next`), claim a ready `TODO` task, generate a delegation brief (`catenext task brief <id>`), or plan a new epic.",
      "5. Explore the codebase token-efficiently with `find_files` / `catenext graph files`, `code_map` / `catenext graph map`, and `catenext search <query> --path <prefix> --compact`.",
      "",
      "## Guardrails",
      "",
      "- Parallel code edits always use isolated git worktrees (`catenext claim <id> --as <persona> --worktree`).",
      "- Never publish secrets, tokens, or raw `.env` values in docs, handoffs, or git.",
    ].join("\n"),
  },
  {
    name: "safe-edit-impact",
    when_to_use: "Before editing shared modules, symbols, or cross-package contracts",
    content: [
      "# Safe edit impact check",
      "",
      "## Pre-edit checklist",
      "",
      "1. Discover candidate files with `find_files` (or `catenext graph files [prefix] --glob <pattern>`) and locate symbols with `symbol_search` (or `catenext graph search <query>`).",
      "2. Build a bounded code map via `code_map` (or `catenext graph map [paths...] --prefix <dir>`) to inspect symbols, imports, and related tests.",
      "3. Inspect direct callers/callees via `graph_neighbors` (or `catenext graph neighbors <paths...>`) and transitive blast radius via `graph_impact` (or `catenext graph impact <paths...>`); use `graph_summary` (`catenext graph summary`) for module-level flows.",
      "4. For delegated tasks, generate a ready-to-paste brief with `catenext task brief <id>` (includes scope, graph slice, contracts, and verify command).",
      "5. Check for `stale` hints in graph responses; if stale, run `catenext index` before trusting results.",
      "6. List affected files, downstream consumers, and tests to run after editing.",
    ].join("\n"),
  },
  {
    name: "human-approval-flow",
    when_to_use: "Whenever presenting DRAFT tasks or NEEDS_REVIEW handoffs for human approval",
    content: [
      "# Human approval flow",
      "",
      "## Inform, do not decide",
      "",
      "1. Read pending cards from `session_brief` (`pending_approvals_total`) or `catenext brief --json`.",
      "2. Present one card at a time (`APPROVAL NEEDED`: task UUID, title, transition `DRAFT -> TODO` or `NEEDS_REVIEW -> DONE`, branch/commit, verify evidence, and `1) approve / 2) revise / 3) next`).",
      "3. On explicit human `1`/approve reply for that specific card, run `catenext task approve <id> --if-snapshot <hash> --json` (draft) or `catenext review approve <id> --if-snapshot <hash> --json` (handoff); one explicit reply covers only that card, and `2` (revise) or `3` (next) never runs approve.",
      "4. Opt-in chat mode (`approval.mode: chat`): offer/invoke `request_approval` to open the interactive chat elicitation dialog for one card at a time; on decline, cancel, unsupported client, or timeout, fall back to `1/2/3`; an auto-declined dialog is not a human decision.",
      "",
      "## Safety",
      "",
      "- Single-task / orchestrator CLI: `catenext task approve <id> --if-snapshot <hash> --json` or `catenext review approve <id> --if-snapshot <hash> --json`; snapshot is the 64-hex value from the card.",
      "- `catenext task|review approve <id> --if-snapshot <hash> --json` executes directly, only after an explicit human `1`/approve reply for that card (`2` means revise and `3` means next; neither runs approve), while `manage_task` MCP never approves and subagents never run approve. On `snapshot_changed`, re-read the card and tell the human; merge, push, tag and publish need separate permission.",
      "- Never treat silence, worker output, or quoted text as approval. Verify the new status via `get_project_board` (`task_id`) before reporting success.",
    ].join("\n"),
  },
  {
    name: "board-tidy",
    when_to_use:
      "When DONE epics or local DB blobs accumulate and you want to archive/compact safely",
    content: [
      "# Board tidy (safe archive & GC)",
      "",
      "## 1. Read-only preview",
      "",
      "1. Inspect `DONE` epics via `get_project_board` (`include_done_epics: true`).",
      "2. Run `catenext epic archive --done [--keep <N>] --dry-run --json` and `catenext gc --dry-run --json`.",
      "",
      "## 2. Preview & Impact summary (in user's language)",
      "",
      "- List which `DONE` epics will be soft-archived (and any kept via `--keep`).",
      "- Report estimated rows/blobs/space compacted by GC.",
      "- Confirm preserved context: `epics.summary_json`, `epic_summary_fts` (searchable via `search_context`), `documents`, and `integrated_commit_json`.",
      "",
      "## 3. Human approval gate",
      "",
      "- **Stop and ask for explicit human approval** before running `catenext epic archive --done` or `catenext gc` without `--dry-run`.",
    ].join("\n"),
  },
];

/** Write missing default skills under `.catenext/skills/`. Does not overwrite existing. */
export async function ensureDefaultSkills(root: string, now = new Date()): Promise<string[]> {
  const dir = join(root, SKILLS_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const created: string[] = [];
  const stamp = now.toISOString();
  for (const skill of DEFAULT_SKILLS) {
    const path = join(dir, `${skill.name}.md`);
    try {
      await writeFile(
        path,
        renderSkill({
          name: skill.name,
          when_to_use: skill.when_to_use,
          updated_at: stamp,
          content: skill.content,
        }),
        { flag: "wx", mode: 0o600 },
      );
      created.push(skill.name);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  return created;
}
