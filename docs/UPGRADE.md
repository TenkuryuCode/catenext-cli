# Upgrading Catenext to v0.26.5

This guide explains **what changed through `v0.26.5`** compared to earlier versions and **how to update safely** without losing tasks, documents, or existing workflows.

---

## Quick update checklist (from any earlier version)

Run these steps in order:

```bash
# 1. Update the global CLI
npm install -g catenext@latest

# 2. Check installed version (should show 0.26.5)
catenext --version

# 3. Inside EACH initialized project, sync MCP config, instructions, and stubs
#    (replace claude-code with your platform ID: cursor, codex, opencode, antigravity, vscode)
cd ~/code/your-project
catenext sync --platform claude-code --fix --yes

# 4. Verify your project setup
catenext verify --platform claude-code
catenext doctor
```

5. **Restart your AI app completely** (quit and reopen) so it starts the `0.26.5` MCP server binary.

Your `.catenext/catenext.sqlite` database (epics, tasks, handoffs, docs, skills, audit log) is **never overwritten or wiped** during an upgrade.

---

## What changed from earlier versions?

### 1. From `0.26.4` → `0.26.5`

| Area | What changed in `0.26.5` | Impact on existing projects |
| --- | --- | --- |
| **Dynamic MCP `roots/list` & `--root auto`** | MCP server queries `roots/list` after `initialize` and on `notifications/roots/list_changed`, caches up to 4 roots with SQLite WAL checkpointing, supports fail-closed `--root auto`, and surfaces `repo_root`/`repo_name` in `session_brief` & `get_project_context`. | **Backward-compatible.** Existing fixed `--root <path>` configs keep working unchanged. |
| **Flexible `mcp:` config & custom prompts** | Optional `mcp:` block in `.catenext/config.yaml` (`profile`, `root_strategy`, `modules`, `include_tools`/`exclude_tools`, `compact`), custom `.catenext/prompts/*.md` discovery with secret scrubbing, and `completion/complete` autocompletion. | **Opt-in only.** Configs without `mcp:` keep default tool catalogs; role & human-approval invariants cannot be bypassed. |
| **Beginner presets & `catenext ui` Settings** | Added `solo`/`team`/`strict` presets to `catenext start --preset` + ready-to-paste *First Task Prompt*, and a CSRF-guarded **Settings & Health** tab in `catenext ui` with preview-before-save diffs. | **Additive.** Existing projects can use `catenext ui` immediately. |
| **Antigravity coding subagent frontmatter** | Coding stubs now explicitly declare `tools`, `inheritMcp: true`, and `commandExecutionPolicy: auto` so they do not fall back to read-only; read/verify stubs remain locked with `disallowedTools: [write_file, edit_file, run_command]`. | **Antigravity users:** run `catenext sync --platform antigravity --fix --yes` to refresh `.agents/agents/*.md`. |

No schema migration is required for `0.26.5`.

### 2. From `0.26.3` → `0.26.4`

| Area | What changed in `0.26.4` | Impact on existing projects |
| --- | --- | --- |
| **Existing global agents** | Setup now checks your global agents in Antigravity/Gemini, Claude Code, and OpenCode first, then recommends reusing them or creating new ones. | **Safe & optional.** Your current project setup stays as-is; run `catenext sync --platform <id>` anytime to refresh. |
| **Optional global sync (Antigravity)** | Added `--global`, `--global-agents`, and `--global-skills` flags (with `--dry-run` preview) to share agents and skills across projects while keeping project overrides. | **Opt-in only.** Nothing in your home folder is touched unless you explicitly allow it. |
| **Shorter prompts & checks (Antigravity)** | Antigravity prompts use 51%–66% fewer tokens (`balanced` or `lean`), and `catenext verify` / `catenext doctor` check for setup drift or mismatched MCP paths. | **Antigravity only.** No changes to other AI apps. |

No schema migration is required for `0.26.4`.

### 3. From `0.26.2` → `0.26.3`

| Area | What changed in `0.26.3` | Impact on existing projects |
| --- | --- | --- |
| **Parallel `inplace` claims** | `isolation.mode: inplace` now supports up to `isolation.max_parallel` (`1–8`, default `2`) concurrent coding tasks on the same epic (when `epic_branch: true`) when every active task declares non-empty, disjoint `scope_files`. Tasks without `scope_files` remain exclusive; overlaps reject with `scope_overlap`/`repo_busy`. | **Additive.** Existing `inplace` projects automatically gain parallel disjoint-scope support (or set `max_parallel: 1` to keep strict serial claims). |
| **Per-epic staging branch (`epic_branch`)** | In `inplace` mode with `epic_branch: true` (default), the first coding claim checks out `catenext/epic/<epic_id>/integration` in the root checkout (rejecting with `checkout_dirty` if dirty while switching); parallel claims in the same epic stay on that branch. | **Configurable.** Set `isolation.epic_branch: false` if you prefer committing directly on the current root branch. |
| **Out-of-scope handoff warnings** | `complete_handoff` / `catenext done` in `inplace` mode emits non-blocking `warnings?: string[]` when changed files fall outside `scope_files`. | **Non-blocking.** Handoffs still succeed (`NEEDS_REVIEW`). |
| **Fresh init default** | Fresh `catenext init` now writes `isolation: { mode: inplace, max_parallel: 2, epic_branch: true }`. | **No forced mode change.** Existing `.catenext/config.yaml` files keep their configured mode; legacy configs without `isolation` remain `task`. |

No schema migration is required for `0.26.3`.

### 4. From `0.26.1` → `0.26.2`

| Area | What changed in `0.26.2` | Impact on existing projects |
| --- | --- | --- |
| **Nested `workspace_roots`** | A parent root now skips subdirectories owned by a nested child root, so each file is indexed once (`@<label>/...` or unprefixed) in the code graph, code search, freshness checks, and micro-reindex. | **Automatic.** Legacy duplicate rows are flagged stale and pruned on the next reindex; run `catenext index --force` to clean them immediately. Relative imports from a primary-root file into a nested root (e.g. `../backend/...`) no longer resolve, because those files now live under `@backend/...`. |
| **Benchmark baseline** | `catenext benchmark` resolves `@<prefix>/...` paths to physical files, so baselines are no longer reported as `1` token for prefixed roots. | **Automatic.** Benchmark savings for multi-root repos become accurate; numbers may differ from earlier runs. |
| **`graph_impact` performance** | Level-by-level BFS replaces the recursive all-paths CTE; output and tie-breaking are unchanged. | **Automatic.** Much faster on high fan-in hub files. |
| **`search_context` snippets** | Local snippets are capped at 280 characters (ellipsis included; previously 800) and windowed around the first match. | **Automatic.** Same output shape with fewer tokens per hit. |

No schema migration or config change is required for `0.26.2`.

### 5. From `0.25.1` → `0.26.1`

| Area | What changed in `0.26.1` | Impact on existing projects |
| --- | --- | --- |
| **Developer workflow additions prepared in `0.26.0`** | Added `catenext start`, the local dashboard, `explain`, task/epic templates, scoped handoff verification, board filters/watch, auto-reindex hooks, and expanded init/doctor guardrails. | **Additive.** Existing data and isolation settings are preserved. |
| **`inplace` isolation** | Added opt-in `isolation.mode: inplace`: coding tasks use the current root checkout and branch without worktrees, one coding task per repo at a time. Worktree claim flags are rejected in this mode. | **No forced mode change.** Existing projects retain their configured mode; choose `inplace` explicitly when ready. |
| **Lease TTL** | Default lease TTL is 10 minutes; `lease.ttl_minutes` accepts `1–120`. | **Automatic default.** Existing active leases are not force-released by this setting. |
| **Force release** | Added `catenext release <task_id> --force` and MCP `force_release`, guarded by the expected lease expiry and an audit event. | **Orchestrator/human only.** Worker and reviewer MCP roles cannot force-release leases. |

The upgrade preserves the SQLite database and does not switch the isolation mode in `.catenext/config.yaml`.

### 4. From `0.25.0` → `0.25.1`

| Area | What changed in `0.25.1` | Impact on existing projects |
| --- | --- | --- |
| **New code-graph MCP tools** | Added `code_map` (byte-budgeted symbol/edge/test map), `find_files` (prefix/glob indexed file listing), and `symbol_references` (named symbol reference & caller lookup) across `orchestrator`, `worker`, and `reviewer` roles. | **Automatic.** Restart your AI app so the updated MCP tool catalog loads. |
| **SQLite schema v16 (`symbols_fts`)** | Automatic migration from schema v15 to v16 adds `symbols_fts` with identifier-token search and named symbol reference edges. | **Automatic & non-destructive.** Runs on first open; run `catenext index` (or let auto micro-reindex refresh dirty files) to populate symbol references on existing checkouts. |
| **Auto micro-reindex & `claim_task` auto-context** | Graph queries automatically perform a fast git-aware micro-reindex for small dirty-file sets, and `claim_task` auto-includes a priority-truncated `context_pack` by default with fallback seeds. | **Automatic.** Reduces manual `catenext index` runs and eliminates extra round-trip calls on claim. |
| **New CLI subcommands & flags** | Added `catenext graph` (`search`, `neighbors`, `impact`, `summary`, `map`, `files`), `catenext task brief <id>`, and `catenext search --path <prefix> --compact`. | **Additive.** Existing CLI scripts and flags continue working unchanged. |
| **Task slicing guardrails & session hygiene** | Added optional `overrides.max_scope_files` (`1–20`, or `null`) in `.catenext/config.yaml` and session-rotation guidance in entry prompts. | **Backward compatible.** Run `catenext sync --platform <id> --fix --yes` to refresh stubs and entry pointers. |

### 4. From `0.24.1` → `0.25.0`

| Area | What changed in `0.25.0` | Impact on existing projects |
| --- | --- | --- |
| **Worktree isolation** | Fresh `catenext init` now defaults to `isolation.mode: epic` (`max_worktrees: 2`) with managed epic checkouts, detached parking after handoff, and exact-SHA integration on `review approve`. | **No forced change.** Configs without `isolation` keep legacy `task` mode automatically. Re-running `init` or `sync` never switches your existing mode. |
| **Token-lean prompts & repo context** | Added `catenext detect`, `catenext prompt bootstrap`, `.catenext/init-answers.yaml` (v1), `catenext context verify`, compact `Repo context` in `AGENTS.md`, and `<= 400`-token confirmed persona stubs. | **Backward compatible.** Unconfirmed legacy stubs stay byte-frozen. You only get the new slim stubs if you confirm repo context via `init --answers`. |
| **Compact MCP payloads** | Role-scoped `tools/list` (`orchestrator`, `worker`, `reviewer`) is cursor-paginated within ADR byte budgets; `session_brief` returns a single compact approval card. | **Automatic.** If an older MCP client struggles with pagination, set `CATENEXT_MCP_COMPACT=0` in its env to restore the legacy unpaginated catalog. |
| **Versioned Markdown sections** | MCP `save_document` supports `section`, `section_content`, `archive`, and `archive_section`. | **Automatic.** Existing docs (`sync-board`, `blueprint`, etc.) keep working with no migration needed. |
| **Isolation hardening (F1–F7)** | Allowlisted setup/verify env (including `NO_PROXY`, `no_proxy`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`), pinned integration tip + conflict/drift recovery hints, `core.fsmonitor=false`, merge driver refusal, and stderr warnings on `files_modified > 15`. | **Automatic safety improvements.** |

### 5. If you are upgrading from `0.24.0` or `0.23.x`

Two important changes from `0.24.1` also apply when jumping straight to `0.26.2`:

- **`catenext approve` (`--watch`, `--bell`) was removed in `0.24.1`:**
  Approvals now use the **`1 / 2 / 3` chat flow** (or opt-in `catenext approval mode chat`). When you reply `1` in chat, the orchestrator runs `catenext task|review approve <id> --if-snapshot <hex> --json` (which runs directly with no `[y/N]` prompt).
- **Claude Code stub bytes & `permissions.ask` changed:**
  `catenext sync --platform claude-code --fix --yes` restores `Bash(catenext task approve *)` and `Bash(catenext review approve *)` in `permissions.ask` and updates `.claude/agents/` stubs so `catenext verify` passes.

### 6. If you are upgrading from `0.23.0` or `0.22.x` or older

- **Node.js `>= 22.16.0` is required** (raised in `0.23.0` because `node:sqlite` `DatabaseSync.isTransaction` is needed for migrations). Upgrade Node before running `catenext`.
- **`sync` and `init` require `--yes` in non-interactive scripts** (or confirm `[y/N]` in a TTY).
- **MCP launcher flags:** `--mcp-command` takes a single executable verbatim, with repeatable `--mcp-arg` flags. Run `catenext sync --platform <id> --fix --yes` to repair older entries.

---

## Optional: adopting new `0.25.0` features in an old project

You do **not** have to adopt these right away, but if you want them on an existing project:

### A. Add confirmed repo context & `<= 400`-token slim stubs

1. Inspect detected stack, commands, and depth-`<= 3` folder ownership without modifying files:

   ```bash
   catenext detect --json
   ```

2. Either re-run `catenext init` interactively (choose `use` / edit suggestions at the repo step) or create `.catenext/init-answers.yaml` (with `confirmed: true`) and preview first:

   ```bash
   catenext init --answers .catenext/init-answers.yaml --dry-run
   catenext init --answers .catenext/init-answers.yaml
   ```

3. Confirm repo context passes:

   ```bash
   catenext context verify
   ```

### B. Try `epic` worktree isolation on an existing `task`-mode project

- **For one claim only** (without changing config):

  ```bash
  catenext claim <task_id> --as be --isolation epic
  ```

- **As the project default:** only switch after finishing or pruning active `task`-mode worktrees (`catenext worktree status`), then configure `isolation` (`mode: epic`, `max_worktrees: 2`) cleanly via `catenext init --answers ... --reconfigure isolation` or `catenext config`.

### C. Try `inplace` mode for sequential work on the root checkout

- **For one claim only:** run `catenext claim <task_id> --as <persona> --isolation inplace`.
- **As the project default:** set `isolation.mode: inplace` through `catenext init --answers .catenext/init-answers.yaml --reconfigure isolation`. This mode does not create worktrees and allows one coding task per repo at a time.

---

## Verifying the upgrade worked

After restarting your AI app, open a **new chat from your project root** and confirm:

1. `catenext --version` prints `0.26.2`.
2. `catenext verify --platform <id>` reports no stub or MCP drift errors.
3. In chat, running `quick-start` or `session_brief` succeeds cleanly.

---

## Upgrade troubleshooting

| Symptom after upgrade | Fix |
| --- | --- |
| `catenext verify` fails with `stubs.claude.drift` | Run `catenext sync --platform claude-code --fix --yes`, then `catenext verify --platform claude-code`. |
| AI chat still uses old MCP tools or old schema | Quit the AI app **completely** (check system tray / Dock) and reopen it from the project root folder. |
| `corrupt_state` / `isTransaction` error on startup | Check `node -v` and upgrade Node.js to **22.16.0** or newer. |
| `catenext approve` says unknown command | Expected since `0.24.1` — reply `1` / `2` / `3` in chat, or run `catenext task|review approve <id> --if-snapshot <hex>`. |
| `catenext context verify` reports stale `folder_map` | Ensure `folder_map` globs stay at depth `<= 3` (matching `catenext detect --json`) and re-apply via `--reconfigure folder_map`. |
