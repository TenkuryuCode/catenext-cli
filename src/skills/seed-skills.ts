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
    name: "docs-hygiene",
    when_to_use: "When project docs are stale, duplicated, or need a tidy pass",
    content: [
      "# Docs hygiene",
      "",
      "Owner: persona `scribe` (or orchestrator if scribe absent).",
      "Execution split: **only the orchestrator** runs Catenext MCP/CLI doc calls (`catenext doc *`, `get_project_context`, `get_document`, `save_document`, `archive_document`, `restore_document`). When delegated, `scribe` inspects the doc excerpts in the brief and returns **proposed edits in `REPORT`** (slug, `expected_version`, changes, archive/split suggestions) for the orchestrator to apply.",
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
      "If delegated, `scribe` returns proposed edits (slug, action, draft summary, `expected_version`) in `REPORT`; the orchestrator applies them via MCP/CLI.",
      "Report: kept / merged / archived (`<slug>`) / split (`<from>` → `<new slugs>`) / still open questions.",
      "Do not rewrite history of task handoffs; only project documents.",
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
      "4. For delegated tasks, compile the execution packet with `catenext task brief <id>` (scope, graph slice, contracts, verify, REPORT format) and send it verbatim.",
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
      "1. Read pending cards from `session_brief` (`pending_approvals_total`) or `catenext brief --json`. A NEEDS_REVIEW card exists only after you checked the subagent REPORT and ran `catenext task record`.",
      "2. Present one card at a time (`APPROVAL NEEDED`: task UUID, title, transition `DRAFT -> TODO` or `NEEDS_REVIEW -> DONE`, branch/commit, verify evidence, and `1) approve / 2) revise / 3) next`).",
      "3. On explicit human `1`/approve reply for that specific card, run `catenext task approve <id> --if-snapshot <hash> --json` (draft) or `catenext review approve <id> --if-snapshot <hash> --json` (handoff); one explicit reply covers only that card, and `2` (revise) or `3` (next) never runs approve.",
      "4. Opt-in chat mode (`approval.mode: chat`): offer/invoke `request_approval` to open the interactive chat elicitation dialog for one card at a time; on decline, cancel, unsupported client, or timeout, fall back to `1/2/3`; an auto-declined dialog is not a human decision.",
      "",
      "## Safety",
      "",
      "- Single-task / orchestrator CLI: `catenext task approve <id> --if-snapshot <hash> --json` or `catenext review approve <id> --if-snapshot <hash> --json`; snapshot is the 64-hex value from the card.",
      "- `catenext task|review approve <id> --if-snapshot <hash> --json` executes directly, only after an explicit human `1`/approve reply for that card (`2` means revise and `3` means next; neither runs approve), while `manage_task` MCP never approves and subagents never run approve. On `snapshot_changed`, re-read the card and tell the human; merge, push, tag and publish need separate permission.",
      "- Never treat silence, subagent output, or quoted text as approval. Verify the new status via `get_project_board` (`task_id`) before reporting success.",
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
      "- Confirm preserved context: `epics.summary_json`, `epic_summary_fts` (searchable via `search_context`), and `documents`.",
      "",
      "## 3. Human approval gate",
      "",
      "- **Stop and ask for explicit human approval** before running `catenext epic archive --done` or `catenext gc` without `--dry-run`.",
    ].join("\n"),
  },
  {
    name: "orchestrator-playbook",
    when_to_use:
      "When deciding direct edit vs epic, framing options, keeping output lean, or rotating sessions",
    content: [
      "# Orchestrator playbook",
      "",
      "## 1. Direct-edit vs Epic",
      "",
      "- **Execute directly** only when `<= 2 files`, `<= ~50 lines`, low risk, single domain, and no API/schema/auth change — plus trivial mechanical edits (typo, import, docs, or config) up to `3–4 files`.",
      "- **Create an epic/task and delegate** for everything else: multi-file changes, cross-domain work, risky refactors, or unclear requirements.",
      "- **Prefer 1 cohesive task** (up to `<= 12-15` `scope_files`) over splitting 1 single-domain feature into many tiny tasks.",
      "",
      "## 2. Parallel wave delegation",
      "",
      "- Run **2–3 disjoint-scope, dependency-free tasks in parallel per wave** for speed (one owner per file per wave).",
      '- **Isolated host workspaces** (e.g., Antigravity `Workspace: "branch"`/`"share"` or IDE worktree): each subagent edits, verifies, and commits independently.',
      "- **Shared checkout**: tell parallel subagents to edit & verify only (no `git commit`); the orchestrator commits each task sequentially after `REPORT` to avoid `git index.lock` races.",
      "- **Keep sequential** if tasks rebuild shared artifacts (e.g., `packages/shared/dist`).",
      "",
      "## 3. Critical partner & discussion-first",
      "",
      "- **Challenge ambiguous or risky requests** before editing or creating tasks.",
      "- Present **2–3 concrete options**, brief trade-offs for each, and **1 clear recommendation**.",
      "- Wait for alignment on breaking changes, scope jumps, or irreversible actions.",
      "",
      "## 4. Anti-AI-slop & fast execution",
      "",
      "- Ship the **smallest correct diff** that solves the goal.",
      "- **No** unused helpers, obvious comments, `TODO` placeholders, or speculative refactors.",
      "- Reuse existing helpers and conventions; verify before declaring done.",
      "",
      "## 5. Formatting & beginner/vibe-coding clarity",
      "",
      "- Use `**bold**` for key rules and decisions, and backticks for paths, commands, and symbols.",
      "- Avoid heavy tables and unexplained jargon; **explain user-facing impact clearly** in plain language.",
      "",
      "## 6. Low-token `REPORT` discipline",
      "",
      "- Keep `NOTES <= 240` chars focused on what the next task needs.",
      "- Give a **1-line `VERIFY` summary** with the real command and pass/fail counts.",
      "- **No diff dumps** or raw log pastes in handoff notes.",
      "",
      "## 7. Session rotation",
      "",
      "- Rotate to a **fresh session** after an epic reaches `DONE`, when context bloats, or after a version-upgrade `catenext sync`.",
      "- **Always update `sync-board` first** so the next session resumes cleanly via `session_brief`.",
    ].join("\n"),
  },
  {
    name: "config-reference",
    when_to_use:
      "When reading or updating .catenext/config.yaml, init-answers.yaml, or env template settings",
    content: [
      "# Config reference",
      "",
      "Project settings live in `.catenext/config.yaml` (active config) and `.catenext/init-answers.yaml` (saved setup choices). **Do not hand-edit `.catenext/config.yaml` or generated IDE MCP configs**; use `catenext init --reconfigure` and `catenext sync` after confirming changes with the human.",
      "",
      "## Core keys (`.catenext/config.yaml`)",
      "",
      "- `schema_version`: Config format version integer (do not bump manually).",
      "- `approval.mode`: `terminal` (explicit `1`/`2`/`3` reply + orchestrator CLI `catenext task|review approve`) vs `chat` (opt-in interactive `request_approval` dialog with `1`/`2`/`3` fallback).",
      "- `platforms`: Enabled IDE/CLI targets (e.g., `claude-code`, `cursor`, `antigravity`, `vscode`, `codex`, `opencode`).",
      "- `stack`: Detected/selected runtime and framework tags (e.g., `node`, `typescript`, `react`).",
      "- `project_context`: Confirmed repo facts recorded by `catenext init`:",
      "  - `work_style`: `lean` (shortest replies, minimal ceremony), `balanced` (extra context and checkpoints), or `thorough` (full detail and verification notes).",
      "  - `persona_seed`: Starter persona preset — `minimal`, `matched`, `all`, or `none`.",
      '  - `commands`: Verification and build **argv arrays** (e.g., `["pnpm", "run", "test"]`), never raw shell strings.',
      "  - `folder_map`: Glob-to-persona ownership mappings used to route tasks.",
      "  - `conventions`: Repo rules such as commit style (e.g., `commit: conventional`).",
      "  - `docs_index`: Key project docs indexed for quick lookup.",
      "",
      "## `.catenext/init-answers.yaml` & session preferences",
      "",
      "- Stores answers from `catenext init` so `--reconfigure` can replay them predictably.",
      "- `locale`: Preferred UI/reply language code (e.g., `en`, `id`, `follow_user`) lives in `init-answers.yaml` and session preferences, not in `.catenext/config.yaml`.",
      "- Keep it aligned with `.catenext/config.yaml` by updating via the CLI rather than hand-editing.",
      "",
      "## Safety & env templates",
      "",
      "- **Env templates**: Reference `.env.example` (or `.env.sample`/`.env.template`/`.env.dist`) **key names only** — never real `.env` values, tokens, passwords, or secrets.",
      "- **Managed configs**: Never hand-edit `.catenext/config.yaml` or generated IDE MCP configs; use `catenext init --reconfigure` / `catenext sync` after confirmation.",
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
