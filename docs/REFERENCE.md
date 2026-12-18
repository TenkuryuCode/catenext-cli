# Catenext CLI · Technical Reference

The advanced reference for users who have finished the [README](../README.md) and the [workflow guide](WORKFLOW.md). It covers approvals, MCP prompts, built-in skills, platform files and permissions, setup, delegation, monitoring and retention, the code graph, personas/skills/documents, configuration, and the full CLI and MCP command table.

Every command supports `--help`. Run `catenext --help` or `catenext <command> --help` for the live options of your installed version.

## Table of contents

- [MCP prompts (slash commands)](#mcp-prompts-slash-commands)
- [Human approval gates](#human-approval-gates)
- [Built-in skills](#built-in-skills)
- [Platform files & permissions](#platform-files--permissions)
- [Terminal or agent-assisted setup](#terminal-or-agent-assisted-setup)
- [Delegation, revisions & epics](#delegation-revisions--epics)
- [Monitoring, diagnostics, benchmark, retention & backup](#monitoring-diagnostics-benchmark-retention--backup)
- [Local code graph, FTS5 & optional embeddings](#local-code-graph-fts5--optional-embeddings)
- [Personas, skills, documents & templates](#personas-skills-documents--templates)
- [Local data & `.catenext/config.yaml`](#local-data--catenextconfigyaml)
- [Environment variables](#environment-variables)
- [Complete CLI & MCP command table](#complete-cli--mcp-command-table)
- [Upgrading Catenext](#upgrading-catenext)
- [Windows users](#windows-users)
- [Building from source](#building-from-source)

---

## MCP prompts (slash commands)

Catenext ships **8 MCP prompts**, so you do not have to remember tool names:

| Prompt | Arguments | When to use |
| --- | --- | --- |
| `quick-start` | `goal` (optional) | Opening a project or right after setup: reads `session_brief` and context, suggests next steps |
| `status` | `epic_id` (optional) | Daily check of the board, pending approvals, and delegated tasks |
| `plan-epic` | `goal`, `personas` (optional) | Turns a feature into an epic with `DRAFT` tasks, then waits for your approval |
| `kickoff-brainstorm` | `goal`, `personas`, `epic_id` (optional) | Agrees API/schema contracts across personas in `sync-board` before parallel work |
| `impact-check` | `target` (optional) | Lists affected files and symbols before a risky change |
| `rc-review` | `task_id`, `focus` (optional) | Reviews a `NEEDS_REVIEW` handoff, checks the test/lint evidence, prepares `APPROVAL NEEDED` |
| `docs-hygiene` | `slugs` (optional, comma-separated; default `blueprint, orchestrator, permissions, sync-board`) | Keeps project docs short, current, and free of secrets |
| `board-tidy` | `keep_recent` (optional) | Archives finished epics with a preview and your approval, keeping them searchable |

Your own prompts can live in `.catenext/prompts/*.md`; they are discovered automatically (secrets are scrubbed) and support `completion/complete`.

### Calling prompts in each app

| App | `--platform` | How to call a prompt |
| --- | --- | --- |
| Antigravity | `antigravity` | `/mcp:catenext:quick-start`, `/mcp:catenext:status`, `/mcp:catenext:plan-epic`, … |
| Claude Code | `claude-code` | `/mcp__catenext__quick-start`, `/mcp__catenext__status`, `/mcp__catenext__plan-epic`, … |
| VS Code | `vscode` | `/mcp.catenext.quick-start`, `/mcp.catenext.status`, `/mcp.catenext.plan-epic`, … |
| Cursor | `cursor` | Ask in chat, e.g. *"Run Catenext quick-start"* |
| OpenCode | `opencode` | Ask in chat |
| Codex | `codex` | Ask in chat (through the `catenext` MCP server) |
| Windsurf | `windsurf` | Not auto-configured: Catenext does not edit Windsurf's global MCP config |

Everyday examples (Claude Code syntax; adjust per app):

- **Start of day:** `/mcp__catenext__status`, or *"What approvals or tasks are waiting?"*
- **New feature:** `/mcp__catenext__plan-epic`, or *"Plan an epic for CSV export"*
- **Before a risky edit:** `/mcp__catenext__impact-check`, or *"Check the impact of changing login"*
- **Review finished work:** `/mcp__catenext__rc-review`, or *"Review the tasks in NEEDS_REVIEW"*

---

## Human approval gates

When a plan (`DRAFT → TODO`) or a finished handoff (`NEEDS_REVIEW → DONE`) needs confirmation, the orchestrator shows one `APPROVAL NEEDED` card (task UUID, title, transition, summary, and the branch, SHA, and verify evidence when present) and waits for your reply:

```text
1  → only on your explicit reply for that card, the orchestrator runs:
     catenext task approve <id> --if-snapshot <hex> --json     (DRAFT → TODO)
     catenext review approve <id> --if-snapshot <hex> --json   (NEEDS_REVIEW → DONE)
2  → revise (include your feedback); approves nothing
3  → next card; approves nothing
```

- **`--if-snapshot` is required.** It takes the 64-character `approval_snapshot` from `catenext brief` and runs without a `[y/N]` prompt. If the task changed since the card was shown, the command fails with `snapshot_changed`: re-read the card and decide again.
- **Who can approve:** only you, through an explicit reply. MCP tools never approve, and subagents never run approve commands. You can also run both commands yourself in any terminal.
- **Landing is separate.** After a review approval the orchestrator asks how to land the work: **PR**, **merge**, **revise**, or **next**. Approving a task never authorizes a PR, push, merge, tag, or release.

> **Residual risk:** approvals rely on the orchestrator honoring your explicit reply and on the host's `ask` rules for `catenext task approve *` and `catenext review approve *`. Keep those rules on and never run the orchestrator in an auto-approve or bypass-permissions mode. `catenext approval mode` and `catenext unlock` still require a human terminal: they refuse agent hosts, non-TTY sessions, `tmux`/`screen`/`zellij`, and the Claude Desktop panel.

### Opt-in chat approval (MCP elicitation)

`approval.mode` defaults to `terminal`. Run `catenext approval mode chat` in a human terminal to let supporting MCP clients (such as Claude Code) show an `approve` / `revise` / `skip` dialog through `request_approval`, with optional feedback. `catenext approval mode terminal` switches back. On decline, cancel, timeout, or an unsupported client, the orchestrator falls back to the `1/2/3` chat reply.

- Some hosts may answer `decline` without showing a dialog. `request_approval` reports `response_ms` and adds a warning when a decline arrives in under 1000 ms; treat that as automatic, not as your decision.
- Chat mode depends on the host enforcing interactive confirmation. Agents that start their own MCP client, run non-interactively, or use an `Elicitation` hook could bypass or auto-accept it. Elicitation approvals are audited in `task_events` (`actor: "human"`, `detail.via: "elicitation"`, client name and version), and `catenext doctor` / `catenext verify` warn with `approval.chat_mode` while it is on.

---

## Built-in skills

`catenext init` installs **6** on-demand Markdown skills in `.catenext/skills/` (0 idle tokens until loaded via `load_skill`) to keep the orchestrator consistent:

| Skill | Purpose |
| --- | --- |
| `safe-edit-impact` | Check `symbol_search`, `graph_neighbors`, and `graph_impact` before editing high-impact files |
| `human-approval-flow` | Approval gate rules (explicit `1/2/3`), `--if-snapshot`, and separate consent for PRs and merges |
| `docs-hygiene` | Keep `sync-board` and project docs short, secret-free, and archived cleanly |
| `board-tidy` | Archive and compact finished epics with a preview and your approval, keeping `epic_summary_fts` and docs |
| `orchestrator-playbook` | Direct-edit vs epic thresholds, critical-partner discussion, parallel waves, anti-AI-slop, low-token `REPORT`, and session rotation |
| `config-reference` | Safe guide to `.catenext/config.yaml` and `.catenext/init-answers.yaml` |

`quick-start` is an MCP prompt, not a skill file. Older skill files (`quick-start.md`, `cross-agent-sync.md`) are no longer installed and are not deleted; remove them if you do not use them.

---

## Platform files & permissions

`catenext init` writes the project config (`.catenext/config.yaml`), MCP entries, `.gitignore` entries, `CATENEXT.md`, `AGENTS.md`, and one stub per persona.

| App | `--platform` | Files |
| --- | --- | --- |
| Claude Code | `claude-code` | `.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json` (gitignored), `CLAUDE.md` → `CATENEXT.md` → `AGENTS.md`, `.claude/agents/` |
| Cursor | `cursor` | `.cursor/mcp.json`, `.cursor/CATENEXT.md`, `.cursor/agents/` |
| Codex | `codex` | `.codex/config.toml`, `.codex/CATENEXT.md`, `.codex/agents/` |
| Antigravity | `antigravity` | `.agents/mcp_config.json`, `.agents/CATENEXT.md`, `.agents/agents/` |
| OpenCode | `opencode` | `opencode.jsonc` (or an existing `opencode.json`, `.opencode/opencode.jsonc`, `.opencode/opencode.json`), `.opencode/CATENEXT.md`, `.opencode/agents/` |
| VS Code | `vscode` | `.vscode/mcp.json`, `.vscode/CATENEXT.md`, `.github/agents/` |
| Windsurf | `windsurf` | Nothing: Windsurf documents only a global MCP config, which Catenext leaves alone |

### Claude Code

- **One MCP server** in `.mcp.json`: `catenext` (`--role orchestrator`) with an absolute `--root`. `init`/`sync` remove a legacy `catenext-worker` entry; until then `verify`/`doctor` report it as `mcp.claude.worker`.
- **Local settings** (`.claude/settings.local.json`, gitignored) hold `enabledMcpjsonServers`, `permissions.allow`, and `permissions.ask` (mutating MCP tools plus `Bash(catenext task approve *)` and `Bash(catenext review approve *)`).
- **Shared settings** (`.claude/settings.json`) hold the same two `ask` rules and `permissions.deny`: `Edit` on `.mcp.json`, `.claude/settings*.json`, `.claude/agents/**`, `.catenext/**`, plus explicit `Read` and `Grep` deny rules on 30 secret `.env` patterns (`**/.env`, `**/.env.local`, `**/.env.*.local`, `**/.env.dev`/`.development`, `**/.env.test`/`.testing`/`.e2e`, `**/.env.staging`/`.stage`/`.stg`, `**/.env.prod`/`.production`/`.preview`, `**/.env.qa`/`.uat`/`.ci`, `**/.env.docker`/`.vercel`/`.live`/`.sandbox`, `**/.env.secret`/`.secrets`/`.keys`/`.vault`/`.private`/`.credentials`, `**/.env.bak`/`.backup`/`.override`); templates (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`) remain readable/editable. **Trade-off:** because deny beats allow in Claude Code, Catenext lists known secret filenames explicitly instead of `.env.*`, so unlisted `.env.<custom>` files remain readable unless you deny them yourself.
- **Workspace trust:** run `claude` once at the project root (or open the folder in the desktop app) and accept workspace trust so `enabledMcpjsonServers` takes effect.
- **Your own `CLAUDE.md`:** if it already has your text, `init`/`sync` add a small managed block (`<!-- catenext:entry:start -->` … `<!-- catenext:entry:end -->`) and keep every other line; `remove` takes out only the block.

### Persona and orchestrator frontmatter

Read-only personas are `reviewer`, `docs`, `scribe`, and `architect` (matched by role or alias). They keep a shell so they can run VERIFY, but cannot edit files.

| App | Implementer persona | Read-only persona | Orchestrator |
| --- | --- | --- | --- |
| Claude Code | `tools: Read, Edit, Write, Grep, Glob, Bash` | `tools: Read, Grep, Glob, Bash` | Main session |
| Cursor | `model: inherit` | `readonly: true` | `model: inherit` |
| Codex | `sandbox_mode = "workspace-write"` | `sandbox_mode = "read-only"` | Plain agent; Codex may apply the parent session's sandbox and MCP config to every agent |
| OpenCode 1.x | `mode: subagent`, `permission: { edit: allow, bash: allow }`, `tools: { "catenext_*": false }` | `permission: { edit: deny, bash: allow }`, same `tools` | `mode: primary`, `permission: { bash: { "*": allow, "catenext * approve *": ask } }` |
| OpenCode 2+ | `mode: subagent`, `permissions:` rules `shell` allow, then `catenext_*` deny | Same, plus `edit` deny | Same as 1.x |
| Antigravity | `tools: [read_file, write_file, edit_file, run_command, send_message]`, `commandExecutionPolicy: auto` | `tools: [read_file, run_command, send_message]`, `commandExecutionPolicy: sandbox` | `mainAgent: true` with delegation tools plus `edit_file`/`write_file` |
| VS Code | `tools: ['read', 'edit', 'search', 'execute']` | `tools: ['read', 'search', 'execute']` | `tools: ['agent', 'read', 'edit', 'search', 'execute', 'web', 'catenext/*']` |

Notes:

- **Catenext MCP tools are never given to personas** on apps that support per-agent tool lists. On Cursor and Codex, the stub tells the persona not to call Catenext.
- **OpenCode version.** OpenCode 2 replaced `permission`/`tools`/`bash` with an ordered `permissions` list (last match wins). `init`, `sync`, `start`, and persona updates run `opencode --version` once (the binary is taken from `PATH`, never from inside the repo; 3-second timeout) and write the V2 form only for major version 2 or later. Any failure keeps the 1.x form. `CATENEXT_OPENCODE_VERSION` overrides the check.
- **Antigravity** isolation uses only the documented `tools` allowlist. Stubs from 1.0.0 also carried `inheritMcp` and `disallowedTools`; `verify` flags them as a fixable warning and `sync --fix` removes them.
- **Global agents** (`--global` on Antigravity, or reused global agents for Claude Code and OpenCode) may set their own `tools`, model, and command policy. A global `disallowedTools` list is subtracted from `tools`, and write tools stay removed for read-only personas.
- **Approval confirmation** where the app has no workspace rule: use its own settings (VS Code: a `chat.tools.terminal.autoApprove` entry set to `false`, in **User** settings).

### What every persona stub says

All six apps get the same body, at most 550 tokens:

- **The brief is the whole context.** Work from FILES and GRAPH_HINTS; no repo-wide scans, no re-reading `AGENTS.md`, no `catenext` calls.
- **Role decisions:** the default approach, what to do when the brief is ambiguous, trade-offs, and hard "never" rules for that role.
- **Git discipline:** inspect changes compact-first (`git status -s` → `git diff --stat` → `git diff -- <file>`), run VERIFY before any full suite, and run every command from the brief's `WORKDIR` (or the checkout root) without `cd`. Stay on the current checkout and branch; never stash, push, merge, rebase, approve, `git reset --hard`, `git clean`, force a checkout, or rewrite files through `sed -i`/`perl -pi`/heredocs/`python -c`/`node -e`. Implementers commit their own work.
- **Verify gate:** fix failures inside FILES with at most 2 retries, then reply `ASK`.
- **Reply format:** one `REPORT` block, or one unified `ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>` line when blocked.

Project-specific rules come from `catenext persona set`.

### Suggested host permissions (advisory)

Catenext writes no allow rules for you. The setup prompt suggests these host settings:

- **Allow permanently:** the repo's test/build/lint commands, read-only Git, and reading registered `workspace_roots`.
- **Ask each time:** package installs, migrations, one-off scripts, branch-changing Git, `gh pr create`, and writes outside `WORKDIR`.
- **Deny for subagents:** `.catenext/**`, `.mcp.json`, host permission configs, `.env` and secret `.env.*` globs (excluding `.env.example`/`.sample`/`.template`/`.dist`), `catenext * approve *`, push, and merge.

---

## Terminal or agent-assisted setup

**In a terminal:** run `catenext start` (runs `init`, `sync`, `index`, `doctor`, `verify` in order; `--dry-run`, `-y/--yes`, `--preset solo|team|strict`) or just `catenext init`. You choose the chat language, work style, platforms, personas, and repo facts. At the repo-facts step, type `use` to accept the suggestions, `skip` to ignore detection, or a one-line JSON object to override fields. Commands are stored as argv arrays, not shell strings, and the wizard never runs builds, tests, or installs.

**For a new project,** `catenext start --bootstrap` (or the `interview_setup` MCP tool) runs a requirements interview (replayable from YAML with `--answers`), suggests stacks with trade-offs and saves your choice as an ADR, asks for a `polyrepo` or `monorepo` layout, generates matching personas, and plans clean-code/security baselines and a scaffold as `DRAFT` tasks. Presets exist for web apps, browser extensions, and Android APKs. `--idea "<text>"` seeds the first roadmap.

**With an agent, before MCP is connected:** `catenext prompt bootstrap` prints a setup prompt (`--lang id` adds a chat-language hint; prompts and stubs stay English). The agent runs the read-only `catenext detect --json`, writes `.catenext/init-answers.yaml`, and asks before any install or file write:

```bash
catenext init --answers .catenext/init-answers.yaml --dry-run --json
catenext init --answers .catenext/init-answers.yaml
catenext doctor
catenext context verify
```

- A dry run lists planned files and estimated token changes without writing.
- Applying needs `confirmed: true` in the answers file (`--yes` for an explicitly authorized non-interactive run). Never put secrets in answers.
- `catenext validate --answers <file>` checks an answers file and `folder_map` owners before you apply it.
- To change one part later: `catenext init --answers <file> --reconfigure <slice> --dry-run` (see `catenext init --help` for slice names).
- `init --platform <id> --dry-run` / `--yes` still work without an answers file.

After setup, restart your app. Every platform entry file points to the same boot order: `CATENEXT.md`, then `AGENTS.md`.

---

## Delegation, revisions & epics

Only the orchestrator calls Catenext. A persona subagent receives one brief, does the work, and replies with a `REPORT` block (or an `ASK:` line). It never runs `catenext`.

| Step | Command | What happens |
| --- | --- | --- |
| Start | `catenext task start <id> [--as <alias>]` | A ready `TODO` / `REVISION_REQUESTED` task becomes `IN_PROGRESS`; the delegation (`repo`, `alias`, `startedAt`) is recorded |
| Brief | `catenext task brief <id> [--max-bytes 3000] [--json]` | Prints the concise English execution package to send verbatim (`--json` is minified by default across `task start`/`brief`/`record`/`block`/`reset`) |
| Revision brief | `catenext task brief <id> --delta` | After `catenext revise`, prints only the revision number, your feedback, the base branch and commit, VERIFY, and the report format |
| Record | `catenext task record <id> --commit <sha> --branch <b> --verify "<cmd: output>" [--notes …] [--decision …] [--pr <url> --pr-base <b>]` | Turns the REPORT into a handoff (`NEEDS_REVIEW`); changed files come from Git unless you pass `--file` |
| Block | `catenext task block <id> --category <c> --reason "<ASK line>"` | The subagent is blocked; `catenext unblock <id>` reopens it |
| Reset | `catenext task reset <id>` | Cancels the delegation and returns the task to the queue |

### What the brief contains

`TASK_ID`, `WORKDIR` (only when the task targets another workspace root), `GOAL`, `FILES`, `GRAPH_HINTS` (impact count, symbols, related tests), `CONTRACTS`, prerequisite handoffs, `VERIFY`, `RULES`, `DONE WHEN` (`VERIFY passes`), and the `REPORT` format. Empty sections are left out.

`--max-bytes` (default 3000) keeps it small. When the brief is too long, Catenext shortens sections in this order: extra constraints, then contracts, then graph hints. The goal, files, `WORKDIR`, VERIFY, and the fixed execution rule are never cut. `--json` lists what was shortened in `trimmed`.

`WORKDIR` is resolved from `workspace_roots` (by label, then folder name) and printed relative to the orchestrator's root. Subagents run every command from there.

### Revisions

```bash
catenext revise <task_id> --feedback "Email validation should reject spaces."
catenext task start <task_id>
catenext task brief <task_id> --delta    # if the same subagent session is still open
catenext task brief <task_id>            # otherwise, the full brief for a fresh subagent
```

`--delta` needs feedback from `catenext revise`; without it the command stops with an error.

### Example

```bash
catenext task start <task_id> --as be
catenext task brief <task_id>          # send to the be subagent
catenext task record <task_id> --commit abc1234 --branch feat/csv --verify "pnpm test: 42 passed, 0 failed"

# Reassign, block, unblock, reset
catenext assign <task_id> --to tester
catenext task block <task_id> --category missing_env --reason "Needs staging API key"
catenext unblock <task_id>
catenext task reset <task_id>
```

### Isolation

Catenext creates no worktrees or branches; isolation belongs to your app (an IDE worktree or the current checkout). Give each file one owner per wave (tasks running together get different `scope_files`), and run tasks that touch lockfiles, shared build output, or the same test database one after another.

### Common issues

| Issue | Fix |
| --- | --- |
| `task_not_startable` on `task start` | The task is not `TODO`/`REVISION_REQUESTED`, or a task it depends on is not `DONE`. Check `catenext board --task <id>` |
| `task_stale` | The task changed or its delegation was reset after the brief was sent. Run `task start` again and send a fresh brief |
| Approval fails with `snapshot_changed` or `invalid_transition` | The task changed or moved. Read the latest card from `catenext brief` and decide again |

**Polyrepo:** run `catenext init --platform <id> --repo <name>` in each repository and point `state_file` in each `.catenext/config.yaml` at one shared SQLite file on the same machine, or register the other repositories as `workspace_roots` with `catenext root add`. **Monorepo:** set `layout: monorepo`.

---

## Monitoring, diagnostics, benchmark, retention & backup

```bash
# Read-only terminal monitor and loopback web dashboard (board, approvals, Settings & Health)
catenext watch --once
catenext watch --interval 2000 --epic <epic_id>
catenext ui [--port 4173] [--host 127.0.0.1] [--interval 2000] [--epic <id>] [--open|--no-open]

# Diagnostics and explanations
catenext doctor
catenext doctor --deep      # also pings other MCP servers in .mcp.json and checks hooks and AGENTS.md
catenext doctor --fix       # fixes SQLite file permissions and prints repair commands
catenext explain [topic] [-l|--list] [--json] [--pretty] [--no-color]

# Token and latency benchmark (see BENCHMARKS.md)
catenext benchmark [--iterations 3] [--root <path>] [--json] [--pretty] [--save [path]]

# Retention
catenext epic archive --done [--keep 3] [--dry-run]
catenext gc [--dry-run] [--compact-history]

# Consistent SQLite backup and restore (file mode 0600)
catenext backup ./catenext-backup.sqlite
catenext restore ./catenext-backup.sqlite --force
catenext restore <backup-id>   # files saved by sync/init in .catenext/backups/<id>
```

The `ui` dashboard is bound to loopback (`127.0.0.1` by default, with strict `Host` header validation and token-checked mutations) and includes a **Settings & Health** tab for the `mcp:` config, with a preview before saving, plus approval actions for pending cards.

**Two retention tiers:**

- **`catenext epic archive --done`** archives epics that are 100% `DONE`, keeping the 3 newest (`--keep <n>` or `retention.keep_recent_done_epics`). Nothing is deleted; `catenext epic restore <id>` brings an epic back. Preview with `--dry-run`.
- **`catenext gc`** compacts history. `--compact-history` clears instruction, handoff, and review text plus non-milestone events on archived `DONE` tasks, removes orphan embeddings, and runs `VACUUM`. Always preview with `--dry-run` first.

---

## Local code graph, FTS5 & optional embeddings

Catenext builds a polyglot code and docs graph plus full-text index, **fully offline**: JS/TS (including monorepo workspaces and `tsconfig.json` paths), `.vue`, `.svelte`, Python, Go, Rust, PHP (PSR-4), Java/Kotlin symbols, and **Markdown** (`.md`/`.mdx` unfenced ATX headings `#`–`###` and relative links). The index stores identifier-token search (`symbols_fts`) and named `imports_symbol`/`references` edges in SQLite (schema 17).

```bash
catenext index
catenext index --install-hooks      # re-index after commit, checkout, merge (chains existing hooks)
catenext index --uninstall-hooks
catenext index --summary --depth 2 --max-hubs 12
catenext index --impact src/auth/login.ts --depth 2 --limit 20
catenext index --write-doc architecture
catenext graph search loginHandler --kind function --path src/auth --compact
catenext graph neighbors src/auth/login.ts --hops 1 --direction both --compact
catenext graph impact src/auth/login.ts --hops 2 --limit 20 --compact
catenext graph summary --depth 2 --prefix src/auth --compact
catenext graph map src/auth/login.ts --hops 1 --max-bytes 4096 --compact
catenext graph files src/auth --glob "**/*.ts" --limit 50 --compact
catenext search "login handler" --source code --path src/auth --compact
```

- `catenext index` skips work when the index is fresh (`--force` rebuilds). Graph queries re-index small sets of changed files automatically, and `review approve` (plus chat elicitation and `catenext ui` approvals) runs a best-effort auto-reindex after `DONE` (respecting `CATENEXT_NO_AUTO_REINDEX`). When a full rebuild is needed, `catenext brief` says `Code graph index is stale (…) — run catenext index`.
- `read_symbol` returns one symbol's body (optionally with its imports), capped at `max_lines` (default 120) and 8192 bytes.
- `graph_impact` walks one or more seed paths level by level (up to 3 hops). `graph_neighbors` supports `direction`.
- Nested `workspace_roots` are indexed once under their `@<label>/...` prefix. `search_context` (and CLI `catenext search`) defaults to compact single-line plain text, includes `"code"` in default `sources`, and caps snippets at 280 characters.

### MCP tools

`catenext mcp` serves one orchestrator catalog: **29 tools**, or **33** with `--allow-crud` (which adds `update_task`, `update_epic`, `set_dependencies`, `cancel_task`).

| Group | Tools |
| --- | --- |
| Session & board | `session_brief`, `get_project_board`, `get_project_context`, `list_epics` |
| Planning | `create_epic`, `create_tasks`, `manage_task` (`start`, `record`, `block`, `reset`, `request_revision`, `assign`, `unblock`, `return_to_draft`) |
| Approval & review | `request_approval` (chat mode only), `review_pull_request` (recommendation only) |
| Code graph | `code_map`, `find_files`, `symbol_search`, `symbol_references`, `read_symbol`, `graph_neighbors`, `graph_impact`, `graph_summary` |
| Context & docs | `search_context`, `get_document`, `save_document`, `archive_document`, `restore_document` |
| Personas & skills | `list_personas`, `upsert_persona`, `remove_persona`, `load_skill`, `save_repo_skill` |
| Setup & roots | `interview_setup`, `manage_roots` |

`tools/list` is paginated within a 4096-byte budget; set `CATENEXT_MCP_COMPACT=0` for the full list in one page. The `mcp:` config block can narrow the catalog further (see below). The MCP server learns workspace switches from the client's `roots/list`.

### Optional hybrid embeddings

To mix vector similarity with FTS5 ranking (reciprocal rank fusion, `k = 60`, falling back to FTS5 when unavailable): add an `embeddings` block to `.catenext/config.yaml`, put cloud keys in environment variables (`GEMINI_API_KEY` or `OPENAI_API_KEY`, never in the config; local `ollama` needs none), and run `catenext index --embeddings`.

---

## Personas, skills, documents & templates

```bash
# Personas and per-platform models
catenext persona list
catenext persona matrix
catenext persona set be --role backend --platform claude-code --model sonnet --rule "Own API and services"
catenext persona remove be

# Markdown skills (.catenext/skills/)
catenext skill list [--user-skills]
catenext skill create api-style --when-to-use "When writing API handlers" --file ./api-style.md
catenext skill set api-style --when-to-use "…"
catenext skill load safe-edit-impact
catenext skill remove api-style

# Versioned project documents in SQLite (sync-board, blueprint, ERD, …)
catenext doc list [--include-archived]
catenext doc get blueprint --outline
catenext doc get blueprint --section Scope
catenext doc save erd --kind erd --file erd.md --expected-version 0
catenext doc archive quota-draft
catenext doc restore quota-draft

# Persona and skill bundles across projects (secrets scrubbed)
catenext template export -o team.json
catenext template import team.json [--dry-run] [--personas-only] [--skills-only]
```

- `persona set` replaces the persona's rules and regenerates its stubs. `persona remove` refuses while a task is delegated to the persona or it owns a workspace root. The `scribe` (`docs`, read-only) persona is included in `minimal`/`matched`/`all` seeds and ensured on `init`/`sync`/`--reconfigure`; `init` also creates a minimal Keep a Changelog `CHANGELOG.md` only when missing (never overwriting existing history).
- The MCP `save_document` tool can also update or archive one Markdown section (`section`, `section_content`, `archive`, `archive_section`) instead of rewriting the whole document.

---

## Local data & `.catenext/config.yaml`

| Path | Contents |
| --- | --- |
| `.catenext/config.yaml` | Project, repo, layout, `state_file`, `mcp`, `embeddings`, `retention`, and `overrides` settings |
| `.catenext/init-answers.yaml` | Confirmed setup answers (optional; written on the first confirmed wizard run) |
| `.catenext/catenext.sqlite` | Tasks, handoffs, personas, docs, code graph, `symbols_fts`, FTS5, `epic_summary_fts`, `embedding_chunks` (schema 17) |
| `.catenext/skills/` | Project Markdown skills |
| `.catenext/prompts/` | Your own MCP prompts (optional) |
| `.catenext/backups/` | Copies of files replaced by `sync`/`init` (restore with `catenext restore <id>`) |
| `.catenext/cache/` | Session and search caches |
| `CATENEXT.md` / `AGENTS.md` | Master prompt and orchestrator rules |

Never commit `.catenext/catenext.sqlite` or `.catenext/cache/` (`catenext init` adds them to `.gitignore`). Do not hand-edit `.catenext/config.yaml` or the apps' MCP files: use `catenext init` / `catenext sync`, and check with `catenext config`.

Full example:

```yaml
schema_version: 2
project_id: 00000000-0000-4000-8000-000000000000
project_name: my-project
repo_name: my-repo
layout: polyrepo          # polyrepo | monorepo
stack: [node, typescript]
platforms: [claude-code, cursor] # claude-code | cursor | codex | antigravity | opencode | windsurf | vscode
state_file: .catenext/catenext.sqlite # optional: shared SQLite path for multi-repo setups
mcp:                      # optional
  profile: standard       # minimal | standard | full | code-intel
  root_strategy: auto     # fixed | client_roots | auto
  compact: auto           # auto | always | off
  modules:                # turn tool groups on or off
    graph: true
    docs: true
  exclude_tools: [review_pull_request]
embeddings:               # optional
  provider: ollama        # ollama | gemini | openai
  model: nomic-embed-text # optional
  dimensions: 768         # optional
  endpoint: http://127.0.0.1:11434 # optional (http/https, no embedded credentials)
retention:                # optional
  keep_recent_done_epics: 3 # default for `catenext epic archive --done`
  auto_archive_done: false  # opt-in automatic archiving
overrides:                # optional
  default_agent_alias: be
  default_role: backend
  max_scope_files: 8      # 1–30 or null (<= 12–15 recommended); keeps tasks small
  extra_rules:
    - "Always run pnpm test before handoff."
```

The `mcp:` block can never switch off the orchestrator role or the human approval rules. Pre-1.0 keys (`isolation`, `lease`, `project_context.isolation`, `mcp.modules.worktree`) are ignored; `catenext sync --fix` removes them and keeps your comments. A config with an older `schema_version` is upgraded by `catenext sync --fix`; a newer one asks you to update the CLI.

---

## Environment variables

| Variable | Effect |
| --- | --- |
| `CATENEXT_MCP_COMPACT=0` | Return the full MCP tool list in one page |
| `CATENEXT_NO_AUTO_REINDEX` | Disable best-effort automatic graph re-indexing on read-only graph tools and post-`DONE` approvals (`0`/`false` keeps it enabled in git hooks) |
| `CATENEXT_OPENCODE_VERSION` | Skip the `opencode --version` check and use this version (`1`, `2`, or a full version such as `2.0.1`) |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | Keys for cloud embeddings (never put them in the config) |
| `NO_COLOR` | Plain output without colors |

---

## Complete CLI & MCP command table

| CLI | MCP tool | Purpose |
| --- | --- | --- |
| `start` | - | One-command onboarding (`init`, `sync`, `index`, `doctor`, `verify`; `--dry-run`, `--yes`, `--preset`, `--bootstrap`) |
| `detect --json` / `prompt bootstrap [--lang <code>]` | - | Repo detection and the setup prompt, without writing |
| `init [--answers <file>] [--reconfigure <slice>]` / `sync` / `verify` / `remove` | - | Set up, refresh, check, and remove MCP configs and stubs |
| `validate [--answers <file>]` | - | Check `folder_map` owners (and an answers file) against personas |
| `context show\|verify` | `get_project_context` | Show or verify the confirmed repo context |
| `config` | - | Validate `.catenext/config.yaml` |
| `brief` | `session_brief` | Compact session summary and pending approval cards (`--verbose`, `--json`, `--pretty`) |
| `board` | `get_project_board` | Task board, active first (`--task`, `--status`, `--persona`, `--repo`, `--watch`, `--all`, `--verbose`, `--no-color`, `--pretty`) |
| `watch` / `ui` | - | Read-only terminal monitor and loopback web dashboard (board, approvals, Settings & Health) |
| `explain [topic]` | - | Explain error codes and Catenext terms (`-l/--list`, `--json`, `--pretty`) |
| `epic list\|templates\|create\|update\|delete\|summary\|archive\|restore` | `list_epics`, `create_epic` (+ `update_epic` with `--allow-crud`) | Plan epics and archive finished ones |
| `task templates\|create\|update\|cancel\|deps` | `create_tasks` (+ `update_task`, `cancel_task`, `set_dependencies` with `--allow-crud`) | Create and edit task plans |
| `task approve` / `review approve` | - (the orchestrator runs them on your `1`; you can run them too) | Approve a plan (`DRAFT → TODO`) or a handoff (`NEEDS_REVIEW → DONE`) |
| `task start\|brief\|record\|block\|reset` | `manage_task` (`start`/`record`/`block`/`reset`) | Delegation lifecycle (orchestrator only) |
| `revise` / `assign` / `unblock` | `manage_task` | Request a revision, reassign, or reopen a blocked task |
| `review list\|refresh\|approve` | `review_pull_request` | Local review queue and compact review context (`--include-context`) |
| `approval mode [terminal\|chat]` | `request_approval` (chat mode) | Show or change the approval mode (changing needs a human terminal) |
| `persona list\|set\|matrix\|remove` | `list_personas` / `upsert_persona` / `remove_persona` | Personas, per-platform models, and stubs |
| `skill list\|create\|set\|load\|remove` | `load_skill` / `save_repo_skill` | Markdown skills (`--user-skills` also lists user-global skills) |
| `doc list\|get\|save\|archive\|restore` | `get_document` / `save_document` / `archive_document` / `restore_document` | Versioned project documents |
| `template export\|import` | - | Persona and skill bundles across projects (secrets scrubbed) |
| `index` / `graph search\|neighbors\|impact\|summary\|map\|files` / `search` | `graph_summary`, `graph_impact`, `graph_neighbors`, `symbol_search`, `symbol_references`, `code_map`, `find_files`, `read_symbol`, `search_context` | Code graph, hooks, symbol references, code maps, and FTS5 search |
| `root list\|add\|remove` | `manage_roots` | Workspace roots inside or outside the checkout |
| `permission list\|set\|grant\|revoke` | - | Project permission matrix |
| `log [task_id]` | - | Local audit log |
| `doctor [--deep] [--fix]` | - | Diagnostics: SQLite, MCP, Git, and architecture/size/ownership guardrails |
| `benchmark` | - | Tool latency and token-savings benchmark |
| `backup` / `restore` | - | Consistent SQLite snapshots (`0600`) and safe restore |
| `gc` | - | Compact archived history and `VACUUM` |
| `unlock` | - | Remove a stuck state lock (human terminal only) |
| `mcp` | - | Stdio MCP server (`--role orchestrator`, `--allow-crud`) |
| - | `interview_setup` | Agent-driven setup interview |

All commands support `--help`; most support `--json` and respect `NO_COLOR`.

---

## Upgrading Catenext

```bash
catenext backup ./catenext-backup.sqlite
npm install -g catenext@latest
catenext sync --platform <id> --fix --yes
catenext verify --platform <id>
```

Then restart your app. Since 1.1.0, `sync` and `init` detect version changes before planning and automatically refresh all managed artifacts across all 6 platforms (MCP entries, entry pointers, `AGENTS.md`/`CATENEXT.md`, persona stubs, obsolete config keys, retired MCP servers, existing managed global Antigravity stubs, and new built-in skills) while preserving unmanaged user files and your own skills. Pass `--force` if stubs or pointers still look outdated (your own `CLAUDE.md` keeps its text). A newer CLI can migrate the database to a schema older versions refuse, so back up first and upgrade a whole team together.

For Antigravity, `--global`, `--global-agents`, and `--global-skills` optionally sync shared global agents and skills (preview with `--dry-run`). During `init`, Catenext checks existing global agents for Antigravity/Gemini, Claude Code, and OpenCode and suggests reusing them.

Version-by-version notes: [Upgrade Guide](UPGRADE.md).

---

## Windows users

- Node.js **22.16** or newer and [Git for Windows](https://git-scm.com/download/win).
- Optional: [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) for faster scans; Catenext falls back to built-in search without it.
- Enable long paths for deep checkouts: `git config --system core.longpaths true` and the `LongPathsEnabled` registry setting.
- Catenext runs external tools (`git`, `rg`, `opencode`) only from `PATH`, never from the current or repo folder, and only as `.exe` files.
- Restart your IDE or terminal after changing `PATH`, and trust the `catenext` MCP server when asked.

---

## Building from source

This repository is the public mirror of the CLI. npm releases are published with [npm provenance](https://docs.npmjs.com/generating-provenance-statements).

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test && pnpm build
node dist/index.js --help
```

License: [MIT](../LICENSE)
