# Catenext CLI · Technical Reference

Advanced reference for users who have finished the [beginner README](../README.md) and [workflow guide](WORKFLOW.md). Covers human approval gates, MCP prompts, built-in skills, parallel worktrees, monitoring/backup/retention, code graph indexing, personas/skills/documents, configuration, and the full CLI + MCP command table.

Every CLI command supports `--help`. Run `catenext --help` or `catenext <command> --help` for live options.

## Table of contents

- [MCP prompts (slash commands)](#mcp-prompts-slash-commands)
- [Human approval gates](#human-approval-gates)
- [6 built-in skills](#6-built-in-skills)
- [Platform configuration \& Claude Code permissions](#platform-configuration--claude-code-permissions)
- [Terminal or agent-assisted setup](#terminal-or-agent-assisted-setup)
- [Parallel work (git worktrees), revisions \& epics](#parallel-work-git-worktrees-revisions--epics)
- [Monitoring, diagnostics, benchmark, retention \& backup](#monitoring-diagnostics-benchmark-retention--backup)
- [Local code graph, FTS5 \& optional embeddings](#local-code-graph-fts5--optional-embeddings)
- [Personas, skills, documents \& cross-project templates](#personas-skills-documents--cross-project-templates)
- [Local data \& `.catenext/config.yaml` reference](#local-data--catenextconfigyaml-reference)
- [Complete CLI \& MCP command table](#complete-cli--mcp-command-table)
- [Upgrading Catenext](#upgrading-catenext)
- [Windows users](#windows-users)
- [Building from source](#building-from-source)

---

## MCP prompts (slash commands)

Catenext exposes **8 ready-to-use MCP prompts** so you do not need to memorize tool names:

| Prompt | Arguments | When to use |
| --- | --- | --- |
| `quick-start` | `goal` (optional) | Opening a project or right after setup; inspects `session_brief` & context and suggests next steps |
| `status` | `epic_id` (optional) | Daily check of the task board, pending approvals, and active worktrees |
| `plan-epic` | `goal`, `personas` (optional) | Breaks a new feature into an epic + `DRAFT` tasks, then waits for your approval |
| `kickoff-brainstorm` | `goal`, `personas`, `epic_id` (optional) | Aligns API/schema contracts across personas in `sync-board` before parallel coding |
| `impact-check` | `target` (optional) | Checks affected files and symbols before risky edits |
| `rc-review` | `task_id`, `focus` (optional) | Reviews `NEEDS_REVIEW` handoffs, checks test/lint evidence, and prepares `APPROVAL NEEDED` |
| `docs-hygiene` | `slugs` (optional; comma-separated slugs, default `blueprint, orchestrator, permissions, sync-board`) | Keeps project docs (`sync-board`, `blueprint`, stale archives) tidy without leaking secrets |
| `board-tidy` | `keep_recent` (optional) | Tidies completed epics (archive + GC preview with human approval, preserving recall) |

### Calling prompts in each IDE / CLI

| Client | `--platform` | How to invoke MCP prompts |
| --- | --- | --- |
| **Antigravity** | `antigravity` | Slash commands: `/mcp:catenext:quick-start`, `/mcp:catenext:status`, `/mcp:catenext:plan-epic`, etc. |
| **Claude Code** | `claude-code` | Slash commands: `/mcp__catenext__quick-start`, `/mcp__catenext__status`, `/mcp__catenext__plan-epic`, etc. |
| **VS Code** | `vscode` | Slash commands: `/mcp.catenext.quick-start`, `/mcp.catenext.status`, `/mcp.catenext.plan-epic`, etc. |
| **Cursor** | `cursor` | Natural language in chat (e.g. *"Run Catenext `quick-start`"*) |
| **OpenCode** | `opencode` | Natural language in chat |
| **Codex CLI** | `codex` | Natural language in chat via the `catenext` MCP server |
| **Windsurf** | `windsurf` | Not auto-configured: Catenext does not edit Windsurf's global MCP config. Configure manually if needed |

Daily examples (Antigravity syntax; adjust per client):

- **Start session:** `/mcp:catenext:status` (or *"What approvals or tasks are pending today?"*)
- **New feature:** `/mcp:catenext:plan-epic` (or *"Plan an epic for CSV export"*)
- **Pre-edit check:** `/mcp:catenext:impact-check` (or *"Check impact before changing login"*)
- **Review worker output:** `/mcp:catenext:rc-review` (or *"Review tasks in NEEDS_REVIEW"*)

---

## Human approval gates

Whenever a plan (`DRAFT → TODO`) or finished handoff (`NEEDS_REVIEW → DONE`) needs confirmation, the orchestrator renders one `APPROVAL NEEDED` card (task UUID, transition, evidence) with `1) approve · 2) revise · 3) next`, and waits for your chat reply:

```text
1  → only on your explicit reply for that card, the orchestrator runs:
     catenext task approve <id> --if-snapshot <hex> --json     (DRAFT → TODO)
     catenext review approve <id> --if-snapshot <hex> --json   (NEEDS_REVIEW → DONE)
2  → request revision (include feedback); approves nothing
3  → skip to next card; approves nothing
```

> **Important:** `--if-snapshot` (the `approval_snapshot` hex from `catenext brief`) is mandatory and executes directly without a `[y/N]` prompt (`--yes` is a no-op). If the task changed after rendering, the command rejects with `snapshot_changed`. MCP tools never approve tasks. `session_brief` carries the same instructions in `approval_hint`. You can also run both approve commands yourself in any terminal. The top-level `catenext approve` terminal queue from `0.23.0`/`0.24.0` was removed in `0.24.1`. The human-terminal gate (refusing agent hosts, non-TTY, `tmux`/`screen`/`zellij`, and Claude Desktop panel) still applies to `catenext approval mode` and `catenext unlock`.

> **Residual risk:** Approval relies on the orchestrator honoring an explicit human reply and on host `permissions.ask` rules (`Bash(catenext task approve *)`, `Bash(catenext review approve *)`), not on a terminal gate. Keep those ask rules enabled and never run the orchestrator in auto/bypass permission mode.

### Opt-in chat approval mode (MCP elicitation)

By default, `approval.mode` is `terminal`. To enable interactive elicitation dialogs inside supporting MCP clients (such as Claude Code), run `catenext approval mode chat` from a clean human terminal (`catenext approval mode terminal` reverts it). When active, the orchestrator can invoke `request_approval` to show an `approve` / `revise` / `skip` form with optional `feedback`; on decline, cancel, timeout, or unsupported clients, fall back to the `1/2/3` chat reply flow.

> **Observation (unconfirmed root cause):** Some hosts (seen once with the Claude desktop app and Claude Code 2.1.331) may return `decline` without displaying a dialog. `request_approval` reports `response_ms` on declined/cancelled results and adds a warning `message` when answered in `< 1000 ms`; treat it as possibly automatic and fall back to `1/2/3` in chat.

> **Residual risk for `chat` mode:** Relies on the host MCP client enforcing interactive confirmation; agents spawning their own MCP client or running in non-interactive/`auto`/`bypassPermissions` mode (or using an `Elicitation` hook) can bypass or auto-accept prompts. `approval.mode` therefore defaults to `terminal`, elicitation writes are audited in `task_events` (`actor: "human"`, `detail.via: "elicitation"`, `client_name`, `client_version`), and `catenext doctor` / `catenext verify` warn with `approval.chat_mode` while enabled.

After all epic work finishes, the orchestrator presents **`INTEGRATE READY`** so you choose separately: **`A` (PR)** · **`B` (merge to `main`)** · **`C` (revise)** · **`D` (next)**. Task approvals never authorize PRs, pushes, merges, tags, or releases.

---

## 6 built-in skills

`catenext init` seeds 6 Markdown skills in `.catenext/skills/` to keep agent behavior consistent:

| Skill | Summary |
| --- | --- |
| `quick-start` | Initial onboarding: inspect `session_brief`, summarize repo state, and never edit before planning |
| `cross-agent-sync` | Kickoff brainstorm protocol and `ASK:` escalation format to align contracts in `sync-board` |
| `safe-edit-impact` | Inspect `symbol_search`, `graph_neighbors`, and `graph_impact` before modifying high-impact files |
| `human-approval-flow` | Approval gate rules (explicit `1/2/3`), `--if-snapshot` verification, and separate PR/merge consent |
| `docs-hygiene` | Keeps `sync-board` & project docs concise, secret-free, and cleanly archived |
| `board-tidy` | Tidies `DONE` epics (archive + GC with preview and human approval) while preserving `epic_summary_fts` & docs |

---

## Platform configuration & Claude Code permissions

`catenext init` generates project config (`.catenext/config.yaml`), MCP entries, `.gitignore`, `CATENEXT.md`, `AGENTS.md`, and matched persona stubs.

| Client | `--platform` | Generated files |
| --- | --- | --- |
| Claude Code | `claude-code` | `.mcp.json` (`catenext` + `catenext-worker`), `.claude/settings.json`, `.claude/settings.local.json` (gitignored), `CLAUDE.md` → `CATENEXT.md` → `AGENTS.md`, `.claude/agents/` |
| Cursor | `cursor` | `.cursor/mcp.json`, `.cursor/CATENEXT.md`, `.cursor/agents/` |
| Codex | `codex` | `.codex/config.toml`, `.codex/CATENEXT.md`, `.codex/agents/` |
| Antigravity | `antigravity` | `.agents/mcp_config.json`, `.agents/CATENEXT.md`, `.agents/agents/` |
| OpenCode | `opencode` | `opencode.jsonc` (or existing `opencode.json`, `.opencode/opencode.jsonc`, `.opencode/opencode.json`), `.opencode/CATENEXT.md`, `.opencode/agents/` |
| VS Code | `vscode` | `.vscode/mcp.json`, `.vscode/CATENEXT.md`, `.github/agents/` |
| Windsurf | `windsurf` | No MCP file written: Windsurf documents global MCP configuration only, and Catenext leaves it untouched |

**Claude Code details:**

- **Two MCP servers in `.mcp.json`:** `catenext` (`--role orchestrator`) and `catenext-worker` (`--role worker`), both using absolute `--root`.
- **Local vs shared settings:** `.claude/settings.local.json` (gitignored) manages `enabledMcpjsonServers`, `permissions.allow`, and `permissions.ask` (mutating MCP tools plus `Bash(catenext task approve *)` and `Bash(catenext review approve *)`). `.claude/settings.json` manages shared `permissions.ask` (the same two Bash approve rules) and shared `permissions.deny` (`Bash(catenext epic run start *)`, `Edit(...)` on `.mcp.json`/`.claude/`/`.catenext/`, `Read(**/.env)`, `Read(**/.env.*)`).
- **Workspace trust:** run `claude` once at the project root (terminal) or open the folder (Desktop) and accept workspace trust so `enabledMcpjsonServers` activates.
- **Repair / upgrade:** `catenext sync --platform claude-code --fix --yes` then `catenext verify --platform claude-code`.
- **Your own `CLAUDE.md`:** if `CLAUDE.md` already holds your text, `init`/`sync` add a small managed block (`<!-- catenext:entry:start -->` … `<!-- catenext:entry:end -->`) and keep every other line; `remove` takes only the block out.
- **Persona boundaries:** `.claude/agents/` stubs disallow 21 non-read-only `mcp__catenext__*` tools for all personas; read-only personas (`architect`, `reviewer`, `scribe`) also disallow `Edit`, `Write`, and `NotebookEdit`.

---

## Terminal or agent-assisted setup

Run `catenext start` (runs `init`, `sync`, `index`, `doctor`, `verify` sequentially; `--dry-run` / `-y, --yes`) or `catenext init` from the project root in a terminal. Select chat language, work style, platforms, personas, repo facts, and isolation (for new projects). For greenfield projects, `init` / `interview_setup` also supports a requirements interview with YAML replay, stack suggestions with trade-offs (+ custom ADR persistence via `save_document`), explicit `polyrepo`/`monorepo` layout selection, stack- and layout-aware persona generation, cross-stack clean-code/security baselines (and `DRAFT` scaffold planning), plus web, browser extension, and APK presets. At the repo-facts step, type `use` to accept suggestions, `skip` to ignore detection, or enter a single-line JSON object to override specific fields. Commands use argv arrays rather than shell scripts. The wizard only records commands — it never executes builds, tests, or package installs.

Before MCP is connected, print the CLI setup prompt with `catenext prompt bootstrap` and paste it into your agent (`--lang id` adds a chat-language hint; prompt text and persona stubs remain English). The prompt instructs the agent to run read-only `catenext detect --json` and ask permission before any install or file write:

```bash
catenext init --answers .catenext/init-answers.yaml --dry-run --json
catenext init --answers .catenext/init-answers.yaml
catenext doctor
catenext context verify
```

Dry-run previews planned file paths and estimated token deltas without writing. Applying requires `confirmed: true` in v1 answers (`--yes` for explicitly authorized non-interactive runs). The wizard saves the same v1 answers format without overwriting an existing answers file. Never place secrets in answers. Legacy `init --platform <id> --dry-run` / `init --platform <id> --yes` still work without answers. To update one slice, run `init --answers <file> --reconfigure <slice> --dry-run` (see `catenext init --help`).

After setup, restart your client and read `CATENEXT.md`, then `AGENTS.md`. Platform entry files point to that same boot order.

---

## Parallel work (git worktrees), revisions & epics

- **Epic mode** (fresh init default, including `--yes`; `--dry-run` only previews): one coding task per epic at a time, parallel across independent epics up to `isolation.max_worktrees` (default `2`). The service creates or reuses the managed checkout, switches to a task branch, and parks the checkout detached after handoff.
- **Task mode** (legacy configs without `isolation`): separate checkouts and branches for parallel tasks; monorepos require a worktree. Extra checkouts can duplicate dependency disk usage. Re-init never switches modes; `--isolation epic|task|inplace` overrides a single claim only.
- **Inplace mode** (`v0.26.3` default for fresh init; `isolation.mode: inplace` or `--isolation inplace`): uses the root checkout without worktrees, automatically checks out `catenext/epic/<epic_id>/integration` when `epic_branch: true` (default), and allows up to `max_parallel` (`1–8`, default `2`) concurrent coding claims in the same epic when all active tasks have non-empty, disjoint `scope_files`. Tasks without `scope_files` remain exclusive, worktree flags are rejected, and out-of-scope handoff changes emit non-blocking `warnings`.
- Snapshot-gated human review approval integrates the exact handoff SHA into the epic integration branch, not `main`. With `cleanup.after: integrate`, automatic cleanup runs once all tasks are `DONE` and integrated and the detached checkout is clean and unleased (`ask`, `never`, or omitted never auto-remove). If `verify.integrate` is configured, it runs before deletion; the checkout is retained on verification failure, and the integration branch is always kept. Automatic cleanup removes integrated task/revision branches; manual prune deletes branches only with `--apply --delete-branch`. Subagents never merge into `main`.
- Dependency setup (`setup`) and `verify.integrate` run with an allowlisted environment (`PATH`, locale/temp dirs, `CATENEXT_*`, and non-secret `NO_PROXY`, `no_proxy`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`), stripping `GIT_*` and secret-shaped variables. `HTTP_PROXY` / `HTTPS_PROXY` are not inherited automatically because proxy URLs may contain credentials; configure non-secret proxy values via `cache.env` or external human-managed mechanisms.

```bash
# Epic mode: claim, then cd into the returned checkout path
catenext next --as be
catenext claim <task_id> --as be
cd <checkout_path>

# Legacy task mode: create a separate checkout or attach an existing one
catenext claim <task_id> --as be --isolation task --create-worktree
catenext claim <task_id> --as be --isolation inplace

# Check, then hand off (a passing run is the verification evidence)
catenext run <task_id> --lease <lease_id>            # scope, lint, build, verify_command
catenext run <task_id> --lease <lease_id> --resume   # after a FAIL: fix, then continue
catenext done <task_id> --lease <lease_id> --notes "Endpoint ready"
# Without a claim or verify_command: --verify "pnpm test: 42 passed, 0 failed"

# Worktree management
catenext worktree list                 # read-only Git + lease inventory
catenext worktree status [--json]      # epic/task kind, dirty files, leases & overlaps
catenext worktree prune                # dry-run preview (safe default)
catenext worktree prune --apply        # remove eligible managed checkouts; keeps branches

# Revisions, blockers, lease release & bounded epic runs
catenext revise <task_id> --feedback "Email validation should reject spaces."
catenext assign <task_id> --to tester
catenext block <task_id> --category missing_env --reason "Needs staging API key"
catenext release <task_id> --lease <lease_id>
catenext release <task_id> --force   # orchestrator/human only; checks expected expiry
catenext epic run preview <epic_id>
catenext epic run start <epic_id>
catenext epic run resume <epic_id>
```

`catenext run` checks the task's `scope_files`, then runs the project `lint` and `build` commands and the approved `verify_command` without a shell (with no `verify_command`, the project `test` command; `--full` adds it). Logs are written to `.catenext/runs/<task_id>/<run_id>/`; `--json` prints one line, errors too. Exit code is `0` only for PASS. `--resume` reuses steps that passed on identical code (content fingerprint). An agent holding the lease may add steps with `--add-step` (only the named commands `build`, `lint`, `test`, `test_scoped`, or `file_exists`) and remove them with `--remove-step`; the reviewer sees removed steps. `catenext done` without `--verify` uses the latest run that fully passed on the same code and steps, and keeps earlier step failures visible in the evidence.

Common issues:

| Issue | Solution |
| --- | --- |
| `catenext run` fails with `verify_command_unapproved` | The `verify_command` has no human approval in its current form (the task is still `DRAFT`, or `verify_command` changed after approval). Return the task to `DRAFT`, get the plan approved again, then claim and run again |
| Task does not appear in `catenext next` | Ensure the plan is approved (`DRAFT → TODO`), all `depends_on` tasks are `DONE`, and `--as <persona>` matches |
| Parallel conflict / `repo_busy` | Epic mode: wait for the current epic task to hand off. Task mode: pass `--create-worktree` or `--worktree` for a separate checkout |
| Approve rejected (`snapshot_changed` / `invalid_transition`) | Task mutated since rendering or status changed. Inspect the latest card in `catenext brief` and re-confirm |

For **polyrepo**, run `catenext init --platform <id> --repo <name>` in each repo and point `state_file` in `.catenext/config.yaml` to a shared SQLite file on the same machine. For **monorepo**, set `layout: monorepo` so task-mode claims enforce worktrees; epic mode manages checkouts automatically.

---

## Monitoring, diagnostics, benchmark, retention & backup

```bash
# Read-only monitor & local web dashboard (no approve action)
catenext watch --once
catenext watch --interval 2000 --epic <epic_id>
catenext ui [--port 4310] [--host 127.0.0.1] [--interval 2000] [--epic <id>] [--open|--no-open]

# Diagnostics, guardrails & error/term explanations
catenext doctor
catenext doctor --deep                 # also ping third-party MCP servers, check hooks & AGENTS.md refs
catenext doctor --fix
catenext explain [topic] [-l|--list] [--json] [--pretty] [--no-color]

# MCP latency & token-savings micro-benchmark (see docs/BENCHMARKS.md for v0.25.1 results)
catenext benchmark [--iterations 3] [--root <path>] [--json] [--pretty] [--save [path]]

# Two-tier retention for long-lived repos
catenext epic archive --done [--keep 3] [--dry-run]
catenext gc [--dry-run] [--compact-history]   # also removes old task run logs

# Consistent SQLite backup & restore (mode 0600)
catenext backup ./catenext-backup.sqlite
catenext restore ./catenext-backup.sqlite --force
```

**Retention tiers:**

- **Tier 1 — `catenext epic archive --done`:** soft-archives 100%-`DONE` epics while keeping the **3 newest DONE epics** by default (`--keep <n>` or `retention.keep_recent_done_epics`). Nothing is deleted; restore anytime with `catenext epic restore <id>`. Preview with `--dry-run`.
- **Tier 2 — `catenext gc`:** compacts database history. `--compact-history` clears instruction/handoff/review blobs and non-milestone events on archived `DONE` tasks, purges orphan embeddings, and runs `VACUUM`. It also removes task run logs (`.catenext/runs/`) with their rows: all runs of `DONE`, archived and cancelled tasks, and for other tasks runs beyond the latest 3 or older than 7 days (the latest run stays for `--resume`). Always preview with `--dry-run` first.

---

## Local code graph, FTS5 & optional embeddings

Catenext includes a polyglot code graph (JS/TS + monorepo workspaces & `tsconfig.json`, `.vue`/`.svelte`, Python, Go, Rust, PHP PSR-4, and `.java`/`.kt` symbols), SQLite schema v16 `symbols_fts` identifier-token search with backfill and named `imports_symbol`/`references` edges, and SQLite FTS5 search running **100% offline**:

```bash
catenext index
catenext index --install-hooks         # chain post-commit/post-checkout/post-merge auto-reindex hooks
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

`catenext index` skips rebuilding when fresh (pass `--force` to rebuild). Graph queries automatically run a git-aware **micro-reindex** for small dirty-file sets; when a full rebuild is needed, `catenext brief` prints `Code graph index is stale (…) — run catenext index`.

Graph MCP tools (`read_symbol`, `graph_summary`, `graph_impact`, `graph_neighbors`, `symbol_search`, `symbol_references`, `code_map`, `find_files`) and `search_context` are read-only across all roles (`orchestrator`, `worker`, `reviewer`). `read_symbol` extracts a single symbol body (plus optional leading imports) bounded to `max_lines` (default 120) and `8192 B` UTF-8. `graph_impact` traverses one or several seed paths with a level-by-level BFS (depth ≤ 3). Nested `workspace_roots` are indexed once under their `@<label>/...` prefix, and `search_context` local snippets are capped at 280 characters. `graph_neighbors` supports `direction` and deduplicates `files` for single-path requests. The `catenext benchmark` baseline counts additional files discovered from graph edges and resolves `@<prefix>/...` paths to their physical files.

**MCP tools per role** (`catenext mcp --role <role>`):

| Role | Tools | With `--allow-crud` |
| --- | --- | --- |
| `orchestrator` | 31 | 35 |
| `worker` | 18 | 18 (CRUD unavailable for workers) |
| `reviewer` | 15 | 15 (CRUD unavailable for reviewers) |
| without `--role` | 36 | 40 |

Role-scoped `tools/list` is cursor-paginated within byte budgets (`4096 B` orchestrator, `2560 B` worker/reviewer); set `CATENEXT_MCP_COMPACT=0` to restore the legacy unpaginated list.

Opt-in CRUD tools (`--allow-crud`): `update_task`, `update_epic`, `set_dependencies`, `cancel_task`.

**Opt-in hybrid embeddings:** To blend vector cosine similarity with FTS5 BM25 (`RRF k=60`, automatic FTS5 fallback when unavailable), add an `embeddings` block to `.catenext/config.yaml`, set cloud keys in environment variables (`GEMINI_API_KEY` or `OPENAI_API_KEY`; never in `config.yaml`; local `ollama` needs no key), and run `catenext index --embeddings`.

---

## Personas, skills, documents & cross-project templates

```bash
# Personas & per-platform models
catenext persona list
catenext persona matrix
catenext persona set be --role backend --platform cursor --model claude-3.7-sonnet
catenext persona remove be

# Markdown skills (.catenext/skills/)
catenext skill list [--user-skills]
catenext skill create api-style --when-to-use "When writing API handlers" --file ./api-style.md
catenext skill set api-style --when-to-use "…"
catenext skill load cross-agent-sync
catenext skill remove api-style

# Versioned project docs in SQLite (sync-board, blueprint, ERD, etc.)
catenext doc list [--include-archived]
catenext doc get blueprint --outline
catenext doc get blueprint --section Scope
catenext doc save erd --kind erd --file erd.md --expected-version 0
catenext doc archive quota-draft
catenext doc restore quota-draft
# In MCP, `save_document` also supports `section`, `section_content`, `archive`, and `archive_section`
# to update or archive individual Markdown sections without rewriting the whole document.

# Cross-repo persona + skill bundle export/import (secrets automatically scrubbed)
catenext template export -o team.json
catenext template import team.json [--dry-run] [--personas-only] [--skills-only]
```

---

## Local data & `.catenext/config.yaml` reference

| Path | Contents |
| --- | --- |
| `.catenext/config.yaml` | Project, repo, layout, isolation, `state_file`, `embeddings`, and `retention` settings |
| `.catenext/init-answers.yaml` | Confirmed v1 setup answers (optional; created on first confirmed wizard apply) |
| `.catenext/catenext.sqlite` | Tasks, handoffs, personas, docs, code graph (schema v17), `symbols_fts`, FTS5, `epic_summary_fts`, `embedding_chunks`, `epic_runs`, `task_run_plans`, `task_run_steps` |
| `.catenext/runs/` | `catenext run` step logs and `meta.json` (gitignored; cleaned by `catenext gc`) |
| `.catenext/skills/` | Project Markdown skills |
| `.catenext/cache/` | Session & local search index caches |
| `CATENEXT.md` / `AGENTS.md` | Master prompt & orchestrator rules |

Never commit `.catenext/catenext.sqlite`, `.catenext/cache/`, or `.catenext/runs/` (`catenext init` adds them to `.gitignore`). Avoid hand-editing `.catenext/config.yaml` or IDE MCP files; use `catenext init` / `catenext sync`, and validate with `catenext config`.

Full `.catenext/config.yaml` example:

```yaml
schema_version: 1
project_id: 00000000-0000-4000-8000-000000000000
project_name: my-project
repo_name: my-repo
layout: polyrepo          # polyrepo | monorepo
isolation:
  mode: inplace           # inplace (default for fresh init) | epic | task; existing mode is preserved
  max_parallel: 2         # 1–8 concurrent disjoint-scope coding tasks in inplace mode (default: 2)
  epic_branch: true       # auto-checkout catenext/epic/<epic_id>/integration in inplace mode (default: true)
  max_worktrees: 2        # concurrent managed epic worktrees
lease:
  ttl_minutes: 10         # default 10; allowed range 1–120
stack: [node, typescript]
platforms: [antigravity, claude-code, cursor] # claude-code | cursor | codex | antigravity | opencode | windsurf | vscode
state_file: .catenext/catenext.sqlite         # optional: shared SQLite path for multi-repo setups
embeddings:               # optional
  provider: ollama        # ollama | gemini | openai
  model: nomic-embed-text # optional
  dimensions: 768         # optional
  endpoint: http://127.0.0.1:11434 # optional (http/https with no embedded credentials)
retention:                # optional
  keep_recent_done_epics: 3 # default for `catenext epic archive --done`
  auto_archive_done: false  # opt-in auto-archive for completed epics
overrides:                # optional
  default_agent_alias: be
  default_role: backend
  max_scope_files: 8      # optional: 1-20 or null; task slicing guardrail
  extra_rules:
    - "Always run pnpm test before handoff."
```

---

## Complete CLI & MCP command table

| CLI | MCP tool | Purpose |
| --- | --- | --- |
| `start` | - | One-command onboarding (`init`, `sync`, `index`, `doctor`, `verify`; `--dry-run`, `--yes`) |
| `detect --json` / `prompt bootstrap [--lang <code>]` | - | Repo detection hints and setup bootstrap prompt without writes |
| `init [--answers <file>] [--reconfigure <slice>]` / `sync` / `verify` / `remove` | - | Set up, sync, verify, and clean up MCP configs + stubs |
| `context verify` | - | Validate `project_context` against the repository |
| `config` | - | Validate `.catenext/config.yaml` |
| `brief [--test-scoped [--no-setup]]` | `session_brief` | Compact session brief, pending approval card & optional `test_scoped` check (`--verbose`, `--pretty`) |
| `board` | `get_project_board` | Active-first task board (`--status`, `--persona`, `--repo`, `--watch`, `--all`, `--verbose`, `--no-color`, `--pretty`) |
| `watch` / `ui` | - | Read-only terminal monitor (`watch`) & local web dashboard (`ui`) |
| `explain [topic]` | - | Explain CLI error codes and core Catenext terms (`-l/--list`, `--json`, `--pretty`) |
| `next` / `claim` / `done` | `get_ready_tasks` / `claim_task` / `complete_handoff` | Pick up (auto-includes `context_pack`; `next_step_hint` when the task has a `verify_command`) & hand off tasks (`done` without `--verify` reuses a passing `run`) |
| `run <task_id> [--resume] [--full] [--lease <id>] [--add-step <json>] [--remove-step <id>] [--json]` | - | Run a task's checks (scope, lint, build, `verify_command`) with logs in `.catenext/runs/` |
| `task templates` / `task create --template <name>` / `task brief <id>` | - | Stack-aware routine task templates & ready-to-paste delegation brief |
| `worktree list\|status\|prune` | `worktree_status` | Worktree inventory, dirty/overlap status, and cleanup |
| `template export\|import` | - | Cross-repo persona + skill bundles (secret-scrubbed) |
| `block` / `release` / `unblock` | `report_blocker` / `release_task` | Mark blocked / release lease / reopen `BLOCKED` tasks |
| `approval mode [terminal\|chat]` | `request_approval` (opt-in) | View/change approval mode (mutation requires human terminal); chat elicitation dialog |
| `task approve` / `review approve` | - (orchestrator runs on `1`; also manual) | Approve plan (`DRAFT → TODO`) / handoff (`NEEDS_REVIEW → DONE`) |
| `revise` / `assign` | `manage_task` | Request revision / reassign task |
| `persona list\|set\|matrix\|remove` | `list_personas` / `upsert_persona` / `remove_persona` | Manage personas, per-platform model matrix, & stubs |
| `skill list\|create\|set\|remove\|load` | `load_skill` / `save_repo_skill` | Manage Markdown skills (+ `--user-skills` discovery) |
| `doc list\|get\|save\|archive\|restore` | `get_document` / `save_document` / `archive_document` / `restore_document` | Manage versioned project documents |
| `epic` / `epic templates` / `epic run` / `epic summary\|archive\|restore` / `gc` / `task …` | `list_epics`, `create_epic`, `create_tasks`, `epic_run` (+ opt-in CRUD) | Epic planning (pre-flight checks, roadmap), bounded runs, & two-tier retention |
| `review list\|claim\|refresh\|submit\|test-scoped` | `review_pull_request` | Local review queue (`--include-context`) & scoped test run at handoff SHA |
| `doctor [--deep] [--fix]` | - | Read-only diagnostics (SQLite, MCP, Git, architecture/size/ownership guardrails) |
| `benchmark` | - | MCP tool latency & token-savings micro-benchmark |
| `backup` / `restore` | - | Consistent SQLite snapshots (`0600`) & safe restore |
| `unlock` | - | Clear stale state lock (human terminal only) |
| `mcp` | - | Stdio MCP server (`--role orchestrator\|worker\|reviewer`, `--allow-crud`) |
| `index [--install-hooks\|--uninstall-hooks]` / `graph search\|neighbors\|impact\|summary\|map\|files` / `search [--path <prefix>] [--compact]` | `graph_summary` / `graph_impact` / `graph_neighbors` / `symbol_search` / `symbol_references` / `code_map` / `find_files` / `search_context` | Polyglot code graph, hook auto-reindex, symbol references, code maps, & FTS5 search |
| `log` / `permission …` / `root …` | `manage_roots` | Audit log, permissions, & external workspace roots |
| - | `interview_setup` / `get_project_context` | Agent-driven setup interview & project context |

All CLI commands support `--help`; most support `--json` and honor `NO_COLOR`.

---

## Upgrading Catenext

```bash
npm install -g catenext@latest
cd ~/code/your-project
catenext sync --platform <id> --fix --yes
catenext verify --platform <id>
```

Then restart your IDE/AI app. `sync` updates MCP entries, pointers, `AGENTS.md`/`CATENEXT.md`, persona stubs, and new built-in skills without touching your customized skills. A newer CLI can migrate the SQLite database to a schema that older versions refuse (v0.27.0: schema 17), so run `catenext backup <file>` before upgrading and upgrade a whole team together. Pass `--force` if stubs or pointers still look outdated; a `CLAUDE.md` you wrote yourself keeps its content and gets a small managed block. For Antigravity, pass `--global`, `--global-agents`, or `--global-skills` to optionally sync shared global agents and skills (preview with `--dry-run`). During `init`, Catenext also checks existing global agents for Antigravity/Gemini, Claude Code, and OpenCode first and recommends reusing them or creating new ones. See [Upgrade Guide (UPGRADE.md)](UPGRADE.md) for version-by-version details and the v0.27.0 upgrade warnings.

---

## Windows users

- Node.js **22.16** or newer and [Git for Windows](https://git-scm.com/download/win).
- Enable pnpm via Corepack (`corepack enable`) if building from source.
- Optional: [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) for faster scans; Catenext falls back to built-in search without it.
- Enable long paths for deep worktrees: `git config --system core.longpaths true` and the `LongPathsEnabled` registry setting.
- Restart your IDE/CLI after changing `PATH`, and trust the `catenext` MCP server when prompted.
- `catenext run` (v0.27.0): its test suites run in CI on `windows-latest`; treat Windows as unconfirmed until that run passes.

---

## Building from source

This repository is the public CLI mirror. npm releases use [npm provenance](https://docs.npmjs.com/generating-provenance-statements).

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test && pnpm build
node dist/index.js --help
```

License: [MIT](../LICENSE)
