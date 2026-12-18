# Changelog

All notable changes to Catenext are recorded here, one section per CLI release
(`catenext` on npm). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and versions follow [SemVer](https://semver.org/).

Rule: every PR that changes behavior adds a line under **Unreleased**. When preparing a release,
that section is replaced by a version heading plus date (`## [X.Y.Z] - YYYY-MM-DD`), and the *Release CLI*
workflow rejects a tag whose version is not in this file. A version entry does not mean the package is already published on npm.
See [docs/STATUS.md](docs/STATUS.md) for publication status.

## [1.1.1] - 2026-12-18

Patch release. No database migration (schema stays 17) and no config change.

### Security
- **Transitive `cross-spawn` override (test-only `devDependency`):** pins `cross-spawn` to `>=7.1.1 <8.0.0` (resolving to `7.1.2`) in root and CLI mirror `pnpm-workspace.yaml` to address Dependabot Windows argument/command injection alerts (`#1`, `#2`) pulled transitively via `@modelcontextprotocol/sdk` (`StdioClientTransport`, used only in tests and not bundled in `dist/`).

## [1.1.0] - 2026-12-18

### Added
- **Markdown indexing (`catenext index`):** indexes `.md` and `.mdx` files via `DOC_EXT` / `INDEXABLE_EXT` (keeping `CODE_EXT` code-only for `symbol-diff`), extracting unfenced ATX headings (`#`–`###`) as `heading` symbols and relative links as graph edges across full, freshness, and micro-reindex flows.
- **Version-upgrade auto-refresh:** `catenext sync` and `catenext init` detect version changes before planning and automatically refresh all Catenext-managed artifacts across all 6 platforms — including project blocks, `CATENEXT.md`, entry pointers (with `projectContext`), stubs, obsolete config keys, retired MCP servers, and existing managed global Antigravity stubs — while preserving unmanaged user files and honoring `--dry-run`.
- **Mandatory `scribe` docs-steward & non-destructive `CHANGELOG.md`:** includes `scribe` (role `docs`) in `minimal`/`matched`/`all` seeds and ensures it on `init`/`sync`/`--reconfigure` with a doc-tidy hint; creates a minimal Keep a Changelog `CHANGELOG.md` only when missing (never overwrites existing history) plus an `insertChangelogUnreleasedEntry` helper.
- **Post-`DONE` automation (`catenext review approve`):** automatically reindexes stale graphs (`micro`/`incremental`, respecting `CATENEXT_NO_AUTO_REINDEX`) without failing committed approvals, and emits optional `epic_completed`, `epic_id`, and `next_steps` when the final task of an epic completes (prompting `sync-board` summary, `@scribe` audit, and session rotation).
- **On-demand L2 skills:** adds `orchestrator-playbook` (direct-edit vs epic, critical partner, parallel waves, anti-AI-slop, formatting, low-token `REPORT`, session rotation) and `config-reference` (safe `.catenext/config.yaml` and `.catenext/init-answers.yaml` guide) to `DEFAULT_SKILLS` (6 total, 0 tokens until loaded via `load_skill`).
- **Security policy (`SECURITY.md`):** adds supported version table, private vulnerability reporting via GitHub Security Advisories, and response scope.

### Changed
- **Concise English task brief & lifecycle CLI:** `catenext task brief` and `task start`/`record`/`block`/`reset` outputs are now English-only, deduplicate `VERIFY` in `DONE WHEN` (`VERIFY passes`), tighten `CONSTRAINTS` to `RULES`, unify `ASK` format (`ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>`), and minify `--json` output by default.
- **Token-efficient `search_context`:** defaults MCP text and CLI `search` output to compact single-line plain text (`formatSearchHitsText`), rounds scores to 3 decimals, omits duplicate `title` and `false` flags, drops `origin: "local"`, minifies CLI `--json`, and includes `"code"` in default `sources`.
- **All-platform stubs, `AGENTS.md`, and `CATENEXT.md`:** adds `search_context` + `get_document("sync-board")` discovery guidance and crisp delegation workflow across all 6 platforms, softens the `AGENTS.md` boot-order rule to skip redundant re-reading when auto-loaded, aligns `ASK` format, and keeps `CATENEXT.md` thin.
- **Safe `.env.example` template access (Claude Code):** retires the broad `Read(**/.env.*)` rule and legacy prefix globs (`Read(**/.env.dev*)`, `.test*`, `.staging*`, `.prod*`, `.secret*`) into `CLAUDE_DENY_RULES_RETIRED` (auto-pruned on `sync --fix`/upgrade) and replaces them with 30 explicit `Read` and `Grep` secret `.env` deny patterns (65 total deny rules) so `.env.example`, `.env.sample`, `.env.template`, and `.env.dist` remain readable and editable. *(Trade-off: because deny beats allow in Claude Code, unlisted `.env.<custom>` files remain readable unless added to `permissions.deny`.)*
- **L1 orchestrator & senior subagent upgrades:** adds direct-edit threshold (`<= 2 files, <= ~50 lines`, plus trivial mechanical edits up to `3–4 files`), critical-partner discussion-first guidance, parallel `2–3` subagent wave rules (isolated workspace vs shared checkout without `git index.lock` races), raised `scope_files` guidance (`<= 12–15`, hard cap `30`), session rotation triggers, senior fast-execution & anti-AI-slop rules, and `edit_file`/`write_file` (Antigravity) + `edit` (VS Code) orchestrator tools — all within existing token budgets.

### Fixed
- **Post-`DONE` auto-reindex & graph freshness:** inspects `handoff.files_modified` and `git diff-tree` against the last indexed commit (falling back to incremental index above 25 dirty files) so newly committed files and older committed files in large repos are not skipped; read-only graph tools now catch `state_busy`/`preview_read_only` to fall back cleanly instead of crashing; obeys `CATENEXT_NO_AUTO_REINDEX` across read-only graph tools and treats `0`/`false` as enabled in git hooks; caps best-effort auto-reindex `lockTimeoutMs` to 150 ms.
- **Approval parity, archive guards & lock/rollback safety:** chat elicitation and `catenext ui` approvals now return `unlocked_task_ids` (plus optional `epic_completed`/`epic_id`/`next_steps`) and trigger best-effort post-`DONE` auto-reindex; adds `archived_at` guards (`already_archived`) to `updateTask`, `cancelTask`, `setTaskDependencies`, and `updateEpic`; eliminates the TOCTOU dual-lock window in `tryRecoverStaleLock` via an exclusive `.recover` lock and `dev`/`ino`/raw re-check; wraps `ROLLBACK` / `ROLLBACK TO SAVEPOINT` in `try/catch` so auto-aborted SQLite transactions do not mask the original error.
- **Docs & skill contract alignment:** aligns `README.md`, `apps/cli/mirror/README.md`, `REFERENCE.md`, `WORKFLOW.md`, `UPGRADE.md`, `docs/STATUS.md`, `bootstrap.ts`, `DEFAULT_SKILLS`, and local `.catenext/skills/` templates with the 30-pattern `.env` `Read`/`Grep` rules, `overrides.max_scope_files` (`1–30`), `catenext ui` loopback dashboard capabilities, `project_context` nesting, `scribe` read-only execution split, and `1.0.x → 1.1.0` upgrade notes.

### Security
- **`catenext ui` & backup restore hardening:** rejects `GET`/`POST` requests with missing or non-loopback/wrong-port `Host` headers (HTTP 403, mitigating DNS rebinding), compares UTF-8 byte lengths before `timingSafeEqual` in `tokensEqual`, returns a generic `"Internal server error"` on HTTP 500, and hardens `loadBackup` against absolute paths, backslashes, NUL bytes, and symlinks (`lstat`/`realpath`/`isWithinRoot`/`O_NOFOLLOW`).
- **MCP `allowedTools` & secret scrubbing:** enforces `catalog.allowedTools` on `resources/list`, `resources/read`, and `completion/complete` (wired via `mcp/server.ts`); extends `scrubUrlCredentials` to redact secret query/fragment parameters and 12 high-confidence token rules; scrubs thrown MCP tool error messages and resource titles with `scrubText()`.

## [1.0.2] - 2026-12-14

Patch release. No database migration (schema stays 17) and no config change. Run `catenext sync --platform claude-code --fix --yes` to refresh the orchestrator stub.

### Fixed
- **Claude Code orchestrator model:** the orchestrator stub keeps `model: inherit` instead of copying the default model from `~/.claude/settings.json`, which only froze the main session's model into the stub. A global agent file named `orchestrator` can still set its model.
- **Global agent routing:** a global Claude Code or OpenCode agent whose name matches a local persona's role (for example a global `backend` next to a local `be` with role `backend`) is no longer listed as an extra persona. Global agents marked `<!-- catenext:global-orchestrator -->` stay out of the routing list.
- **Tests:** the OpenCode version probe tests use a longer timeout so they no longer fail when the machine is busy.

## [1.0.1] - 2026-12-14

Patch release on top of 1.0.0. No database migration (schema stays 17) and no config change. Run `catenext sync --platform <id> --fix --yes` to refresh persona stubs and agent instructions.

### Added
- **`catenext task brief <id> --delta`:** a compact revision brief for a subagent that still has the task open (revision number, feedback, base branch and commit, VERIFY, REPORT format). It requires feedback from `catenext revise`. The orchestrator rules now send it after a revision instead of the full brief.
- **`WORKDIR` in the brief:** tasks that target another workspace root get a `WORKDIR:` line and a `workdir` JSON field, resolved by root label, then folder name, relative to the orchestrator root. It is never trimmed.
- **OpenCode 2 support:** `init`, `sync`, `start`, and persona updates run `opencode --version` once (from `PATH`, never inside the repo, 3 s timeout; any failure keeps the 1.x form). On major version 2 or later, specialist stubs use the ordered `permissions` rules (`shell` allow, `edit` deny for read-only personas, `catenext_*` deny). `CATENEXT_OPENCODE_VERSION` overrides the check.
- **Advisory host permissions** in the bootstrap prompt: what to allow permanently, ask about each time, and deny for subagents. Catenext still writes no allow rules.

### Changed
- **Brief byte budget:** `--max-bytes` trims by priority (extra constraints, then contracts, then graph hints) and never cuts GOAL, FILES, WORKDIR, VERIFY, or the fixed execution rule. Empty sections are omitted, and `--json` reports the trimmed sections in `trimmed`.
- **Persona stubs (all platforms):** compact-first Git inspection, VERIFY before any full suite, every command from WORKDIR without `cd`, and an extended never-list (`git reset --hard`, `git clean`, forced checkout/switch, file rewrites via `sed -i`/`perl -pi`/heredoc/`python -c`/`node -e`). Implementers still commit. Stubs stay within 550 tokens (lean stubs within 420).
- **Antigravity:** stubs rely only on the documented `tools` allowlist; `inheritMcp` and `disallowedTools` are no longer written. `verify` reports old stubs as a fixable warning and `sync --fix` removes the fields. A global `disallowedTools` list is subtracted from `tools`.
- **Docs:** the public README, workflow guide, reference, upgrade guide, and benchmark notes were rewritten for 1.x.

## [1.0.0] - 2026-12-14

Catenext 1.0.0 is the first stable release. Catenext is now orchestrator-only: the orchestrator plans with the code graph and delegates one compiled brief per task (`catenext task start` → `catenext task brief` → `catenext task record`); persona subagents execute the brief without calling Catenext.

The CLI helps the orchestrator understand the project and compose briefs, so subagents do not repeat context gathering.

### Upgrade notes (read before updating)
- **Back up first (`catenext backup <file>`),** then run `catenext sync --platform <id> --fix --yes` and `catenext verify --platform <id>`. `sync` removes the `catenext-worker` MCP server and the `Bash(catenext epic run start *)` deny rule, and rewrites persona stubs. The old skill files `.catenext/skills/quick-start.md` and `cross-agent-sync.md` are not deleted automatically; delete them yourself if unused. Before that, `verify`/`doctor` flag the old entry as `mcp.claude.worker`.
- **Schema stays at 17.** A 0.27.0 database opens without migration; the old `task_runs`/`epic_runs` tables are kept but no longer written. `IN_PROGRESS` tasks from old leases show as delegated tasks; return them to the queue with `catenext task reset <id>` if their old session is dead.
- **Worktrees created by older Catenext versions are not deleted automatically.** Check them with `git worktree list` and delete them yourself when no longer used.
- **The `isolation` and `lease` config keys are ignored** (still accepted so old configs stay valid). `init` no longer asks for or writes `isolation`, the `solo`/`team`/`strict` presets no longer set it, and the `--reconfigure isolation` slice is removed.

### Removed
- **Worker path:** `catenext next`, `claim`, `run`, `done`, `release`, and leases (`--lease`); MCP `claim_task`, `complete_handoff`, `report_blocker`, `release_task`, `get_ready_tasks`; the MCP `worker` and `reviewer` roles (`--role` is now only `orchestrator`) along with the `catenext-worker` server.
- **`catenext epic run`** (CLI and MCP `epic_run`).
- **Worktree manager:** `catenext worktree list|status|prune`, MCP `worktree_status`, the `epic`/`task`/`inplace` isolation modes, and epic integration branches. Isolation is now the host's job (IDE worktree or the current checkout).
- **Worker review queue:** `catenext review claim` and `review test-scoped`, plus `brief --test-scoped`.
- **Run logs:** `.catenext/runs/` and its cleanup in `gc`.
- **Built-in skills** `quick-start` and `cross-agent-sync` are no longer installed (built-in skills are now `docs-hygiene`, `safe-edit-impact`, `human-approval-flow`, `board-tidy`).

### Added
- **Orchestrator-owned delegation cycle:** `catenext task start <id>` (→ `IN_PROGRESS`, records `delegation {repo, alias, startedAt}`), `task record <id> --commit --branch --verify` (subagent report → handoff, `NEEDS_REVIEW`; changed files are taken from Git), `task block <id>` (for `ASK`), and `task reset <id>` (cancel the delegation). MCP `manage_task` gains the `start`/`record`/`block`/`reset` actions.
- **`catenext task brief <id>` as a complete execution package:** `TASK_ID`, `GOAL`, `FILES`, `GRAPH_HINTS` (impact count, symbols, related tests), `CONTRACTS`, prerequisite handoffs, `VERIFY`, `CONSTRAINTS`, `DONE WHEN`, and the `REPORT` format; `--max-bytes` (default 3000).
- **`catenext explain`:** a `delegation` entry (aliases `delegate`, `worktree`, `lease`, `claim`) and the error codes `task_not_startable`, `task_stale`, `epic_has_active_lease`, `epic_has_run`.

### Changed
- **Per-role decision template:** persona stubs on all six platforms now use the same template. It covers the scan decision (work directly from FILES/GRAPH_HINTS, no whole-repo scan), the role decision (default, when ambiguous, trade-offs, prohibitions), and the verify gate (at most 2 retries, then `ASK`). Recognized roles: backend, frontend, mobile, testing, security, reviewer, docs, architect, devops, and general. Per-project customization still goes through `catenext persona set`. The `persona_stub` budget rises from 400 to 550 tokens (lean version at most 350). Run `catenext sync` to update stubs.
- **Persona stubs** for all IDEs: the orchestrator's brief is the entire context; subagents do not run `catenext`, do not call Catenext MCP, and do not re-read `AGENTS.md`, and reply with a `REPORT` or `ASK` block. Claude Code stubs use a `tools:` allowlist (implementer: `Read, Edit, Write, Grep, Glob, Bash`; read-only: `Read, Grep, Glob, Bash`) instead of `disallowedTools`. Stubs with confirmed context are shorter (no stack line and no "Default repo").
- **Per-host permission parity for persona stubs:** read-only personas (reviewer, docs/scribe, architect) can run VERIFY but cannot edit on OpenCode (`bash: allow`, `edit: deny`), Antigravity (`run_command` kept, `commandExecutionPolicy: sandbox`), and VS Code (`read`, `search`, `execute`). Persona subagents no longer see Catenext MCP tools on OpenCode (`tools: "catenext_*": false`) and Antigravity (`inheritMcp: false`). The VS Code orchestrator lists `catenext/*` and uses the current built-in tool names (`agent`, `read`, `search`, `execute`, `web`, `edit`). The OpenCode orchestrator asks before `catenext * approve *`.
- **Orchestrator stub:** host-managed isolation, the `task start → task brief → task record` flow, and the PR | merge | revise | next landing choice, always asked of the human.
- **Claude Code:** `.mcp.json` contains only `catenext`; `settings.local.json` allows 18 read tools and asks for confirmation on 11 tools that change data.
- **MCP tool count:** 29 (33 with `--allow-crud`).
- **`watch`/`ui`/`board`** show delegated tasks instead of leases.
- **`catenext sync --fix`** removes the obsolete pre-1.0 config keys `isolation`, `lease`, `project_context.isolation`, and `mcp.modules.worktree` (comments and other values are kept); plain `sync` reports them as fixable. Fresh `config.yaml` comments are now English.

### Fixed
- **Agent session benchmark (`pnpm bench:sessions`)** now measures the `task start → task brief → task record` flow: `delegation` metrics (orchestrator calls, brief bytes, subagent prompt bytes, and Catenext calls by subagents, which should be 0).
- The `GRAPH_HINTS` line in `task brief` no longer writes `( impact=2)` with an extra space.
- The CI bundled smoke check no longer calls the removed `worktree` command; a cross-process persistence test retries lock timeouts (`state_busy`) on slow runners.

### Known limitations
- The Settings tab in `catenext ui` can still change `isolation`, even though the value is ignored.

## [0.27.0] - 2026-12-13

### Upgrade notes (read before updating)
- **Back up first (`catenext backup <file>`):** the first v0.27.0 command that **writes** to the project database (for example `catenext claim`, `task create`, `index`, or `gc`) migrates it to schema 17 and prints one notice line; after that, 0.26.x rejects it with `unsupported_schema`. Read-only or preview commands (`--dry-run`, `brief`, `board`, `verify`, `doctor`, `worktree status`, `backup`) do not migrate. To go back: install 0.26.6, then `catenext restore <file> --force` (changes made after the backup are lost). A team should upgrade together.
- **Run `catenext sync` after upgrading** to refresh agent files. In 0.26.6 and older, `sync` could crash with `EEXIST` when `CATENEXT.md` was created by another version; v0.27.0 fixes this.
- **Teammates still on 0.26.6 who run `sync --force`** still replace `CLAUDE.md`, which now contains a managed block (the old copy is in `.catenext/backups/<id>`; restore it with `catenext restore <id>`).
- **Workspace roots are stored as absolute paths:** after moving or copying a project, check them with `catenext root list`.

### Added
- **`catenext run <task_id>`:** one command to check a task: scope (`scope_files`), lint, build, then `verify_command` without a shell (without `verify_command`: the project's `test` command; `--full` adds the full test suite). Per-step logs in `.catenext/runs/`, short PASS/FAIL output (`--json` is one line, including errors), a code content fingerprint, and `--resume`, which reuses passing steps on the same code. Exit code `0` only for PASS.
- **Approved commands only:** a `verify_command` that a human has not approved in its current form is rejected with `verify_command_unapproved`. The lease-holding agent can add steps with `--add-step` (only named commands `build|lint|test|test_scoped` or `file_exists`) and remove them with `--remove-step`; reviewers see removed steps.
- **Handoff evidence from runs:** `catenext done` without `--verify` uses the last fully passing run on the same code and steps; earlier step failures stay visible in the evidence. MCP `claim_task` returns `next_step_hint` for tasks with a `verify_command`.
- **`catenext gc` cleans run logs:** all runs of DONE/archived/cancelled tasks, and for active tasks, runs beyond the 3 most recent or older than 7 days (the last run is kept for `--resume`). `.catenext/runs/` is added to `.gitignore`.
- **Dev:** `pnpm bench:sessions` runs real agent sessions with and without Catenext (see [docs/benchmark.md](docs/benchmark.md)).

### Changed
- **Agent instructions generated by `init`/`sync`** now mention `catenext run` before handoff; an orchestrator session asked to do a task itself may follow the worker path.
- **SQLite schema 17:** new `task_run_plans` and `task_run_steps` tables (automatic migration).
- **The release workflow** no longer falls back to `NPM_TOKEN`; publishing happens only through OIDC Trusted Publishing.

### Fixed
- **Previews and read commands no longer migrate the database:** `sync --dry-run`, `brief`, `board`, and other read commands read an old database through a temporary copy, so 0.26.x can still open it; `worktree status` no longer rejects old databases. The first real migration prints one notice line on stderr.
- **Help text:** `init --help` states the default isolation is `inplace` (not `epic`), the `git_scope` message from `catenext run` no longer suggests a flag that does not exist, and `gc --help` mentions cleanup of `catenext run` logs.
- **User-owned `CLAUDE.md`:** `init`/`sync` add a small managed block instead of skipping or replacing the file; `sync --force` no longer replaces its contents, and `remove` only removes that block.
- **`sync` no longer crashes (`EEXIST`)** when `CATENEXT.md` changes; the old file is still copied to `.catenext/backups/<id>`.

### Verified in this release (local, macOS only)
- One real project (Go + Next.js): lint, build, and test PASS in about 20 seconds; `--resume` with unchanged code skips all steps; failures name the failing test or the file and line.
- Bytes returned to the agent: about 590 instead of 3,200 on PASS, but one short TypeScript error returned 1,145 bytes for 250 bytes of output. The benefit is one command with trustworthy evidence, not a token-saving percentage.
- One real agent session used `catenext run` on its own initiative and handed off with run evidence.
- Windows: the test runner, database, and managed files now run in Windows CI; the first GitHub run result was not available when this note was written.

## [0.26.6] - 2026-12-11

### Added
- **MCP tool `read_symbol` (AST/symbol-level code slicing):** adds the read-only `read_symbol` tool in the `graph` module for all roles (`orchestrator`: 31/35, `worker`: 18, `reviewer`: 15, unscoped: 36/40) and the `standard`/`full`/`code-intel` profiles, with path boundary and symlink validation, automatic micro-reindex, exact search plus case-insensitive/partial suggestions (`suggestions`), an optional import block (`include_imports`), a `max_lines` limit (default 120) and an `8192 B` UTF-8 limit, and secret scrubbing via `scrubText`.
- **Smart Test & Build Log Truncator (`truncateVerifyOutput`):** smartly condenses failing `verify_command` output (vitest, jest, tsc, biome, node) by removing ANSI escape codes, passing-test lines (`✓`, `PASS `, `ok `), and internal `node_modules/` / `node:internal/` frames, while keeping error headers, TypeScript diagnostics (`error TS...`), workspace stack frames (default max 15), the summary footer, a 2048 B UTF-8 limit, and `scrubText`; wired into `catenext done` and verification evidence normalization in `LocalWorkflow`.
- **Structural Symbol Diff Summary (`<300` tokens) on handoff and `context_pack`:** adds `computeStructuralSymbolDiff` / `computeCommitSymbolDiff` and an optional `symbol_diff?: string[]` field (`<= 1200 B`, 100% backward-compatible) on the handoff schema, filled automatically (best-effort) during `complete_handoff` and forwarded to dependent tasks' `context_pack` within the byte budget.
- **Parallel `inplace` `verify_command` conflict detector:** `claim_task` in parallel `isolation.mode: inplace` now detects shared-resource conflicts (`detectInplaceVerifyConflict`). It rejects hard conflicts (package install / DB migration such as `pnpm install`, `npm ci`, `prisma migrate`, `drizzle-kit push`) and suggests `isolation.mode: epic` or sequential work, and attaches non-blocking `warnings?: string[]` for full test/build commands without a filter or target file.
- **Visual MCP Tool Picker and `work_style` in `catenext ui`:** the **Settings & Health** tab now separates **Main Settings** from **Advanced Settings (Optional)**, adds plain-language explanations to each field, a `project_context.work_style` control (`lean|balanced|thorough`) with a YAML diff preview, and replaces the `include_tools`/`exclude_tools` text inputs with a **Visual MCP Tool Picker** grouped by module, with search, filters, and live effective-status badges (`listMcpToolCatalogSummary`).
- **Dual `lean` profile and cross-platform *active-only isolation*:** confirmed persona stubs in Cursor, Codex, OpenCode, VS Code, and Claude Code now support `lean` mode (`work_style: lean`) and print only the active isolation mode (`inplace`/`epic`/`task`); OpenCode `renderOrchestratorAgent` is trimmed from ~3.6 KB to ≤ 1.5 KB by referencing `AGENTS.md`.

### Changed
- **Token savings and runtime performance:** the `mcp.profile: standard` profile now excludes 8 rarely used administrative tools (`interview_setup`, `epic_run`, `upsert_persona`, `remove_persona`, `archive_document`, `restore_document`, `manage_roots`, `save_repo_skill`) so it differs from `full`; `paginateToolsList` is optimized from O(N²) to O(N); three-way duplication between `CATENEXT.md`, `AGENTS.md` (condensed `docs_index` on `lean`), and `SERVER_INSTRUCTIONS` (~208 tokens) is trimmed; `/api/stream` uses a shared SSE broadcaster (max 16 clients, HTTP 503 when full); `discoverCustomPrompts` uses a stat/mtime cache; `completion/complete` is limited to 512 characters plus a 1.5-second candidate cache; `runDoctor` uses a single-walk file scan for `arch.boundaries` and `arch.size`.
- **Cross-platform permission and frontmatter consistency:** the Antigravity orchestrator now defaults to `subagent: false`, `mainAgent: true`, `inheritMcp: true`, and `tools: [read_file, run_command, invoke_subagent, define_subagent, manage_subagents, send_message, manage_task, ask_question, search_web]` (both workspace and global sync, plus validation in `verify.ts`), while coding personas force `write_file`/`edit_file`/`run_command` and read/verify personas reject `commandExecutionPolicy`; OpenCode read/verify adds `bash: deny`; Cursor read/verify adds `readonly: true`; the VS Code orchestrator adds `'agent'` to `tools` so it can delegate to subagents, and the Codex orchestrator gains `model`/`GRAPH_HINTS`; `scribe`/`docs` rules are aligned with the read-only MCP boundary.
- **Concise English CLI `--help` and command descriptions:** every `.description()`, `.option()`, `.argument()`, `.addHelpText()`, and the `explain` output formatter across all CLI commands now use dense, AI-agent-friendly English (112 lines shorter, without changing command names, flags, exit codes, or the `--json` schema).

### Fixed
- **Runtime `mcp:` config and MCP security:** `runMcpServer` now reads and applies `config.mcp` dynamically (including multi-root); the LRU cache uses `samePath` and evicts only after `loader` succeeds; `parseRootsListResult` rejects credentials, UNC paths, and non-local `file://` hostnames; `prompts.ts` adds `scrubText` to built-in prompts, non-negative integer validation for `board-tidy` `keep_recent`, anti-TOCTOU (`O_NOFOLLOW`/`fstat`), and a YAML alias limit (`maxAliasCount: 10`).
- **`catenext ui` bugs and security:** removes a stale `options.config` reference after `/api/settings/save`, fixes Quick Presets (applies `work_style`, resets old manual overrides, and keeps YAML comments), adds `try/catch` around `decodeURIComponent` (HTTP 400), writes `config.yaml` atomically, tightens `Origin` to the exact server port plus `Sec-Fetch-Site: same-origin`, and adds a `Content-Security-Policy` header with a script nonce.
- **CLI DX (`doctor`, `start`, `init`, `context_drift`):** `catenext doctor` / `catenext start` no longer exit 1 just because of non-critical warnings (`arch.size`, `approval.chat_mode`); `catenext start` without `--platform` keeps the platform already configured in `config.yaml`; `init --reconfigure isolation` does not overwrite `max_parallel`/`epic_branch`/`max_worktrees`; the `package.json` fingerprint hashes only relevant fields so routine version bumps do not trigger `context_drift`.

## [0.26.5] - 2026-12-09

### Added
- **Dynamic MCP `roots/list` and multi-root LRU cache:** the MCP server now reads the client's `roots` capability (`hasRootsCapability` / `hasRootsListChangedCapability`), requests `roots/list` after `initialize` and refreshes automatically on `notifications/roots/list_changed`, replaces the single cached context in `run.ts` with a bounded LRU cache (max 4 roots) that checkpoints SQLite WAL on eviction/shutdown, supports `--root auto` with fail-closed behavior when the root is empty or ambiguous, and shows explicit `repo_root` and `repo_name` in `session_brief` and `get_project_context` (still backward-compatible with a fixed `--root <path>`).
- **Flexible `mcp:` configuration and dynamic tool filtering:** adds an optional strict `McpConfigSchema` (`profile`: `minimal|standard|full|code-intel`, `root_strategy`: `fixed|client_roots|auto`, `modules` toggles for `graph`/`docs`/`review`/`worktree`/`personas`/`skills`, `include_tools`/`exclude_tools`, and `compact`: `auto|always|off`) in `.catenext/config.yaml`, filtering the tool catalog and `cursorScope` per configuration without ever loosening role boundaries or the invariant that MCP cannot approve tasks.
- **Custom repo prompts (`.catenext/prompts/*.md`) and `completion/complete`:** `prompts/list` and `prompts/get` now discover custom Markdown prompts in `.catenext/prompts/*.md` with YAML frontmatter + `SlugSchema` validation, symlink protection, a 16 KiB per-file size limit, secret scrubbing (`scrubText`), and protection so built-in prompts cannot be overridden; the server also advertises the `completions` capability and serves `completion/complete` for the `epic_id`, `task_id`, `personas`/`persona`, and `slugs`/`slug` arguments.
- **Beginner presets in `catenext start` and a Settings/Health tab in `catenext ui`:** adds 3 workflow presets (`solo`, `team`, `strict`) via `--preset` on `catenext start` and `interview-setup.ts`, and prints a ready-to-paste *First Task Prompt* after setup; adds a **Settings & Health** tab to `catenext ui` (`GET /api/settings`, `POST /api/settings/preview`, `POST /api/settings/save` with CSRF and a loopback Origin guard, YAML diff preview before saving, `CatenextConfigSchema` validation, and plain-language hints).

### Fixed
- **Antigravity coding subagent frontmatter:** `buildAntigravityFrontmatter` now explicitly declares `tools: [read_file, write_file, edit_file, run_command, send_message]`, `inheritMcp: true`, and `commandExecutionPolicy: auto` for coding personas so they do not fall back to read-only mode in Antigravity, while *read/verify* personas (`architect`, `reviewer`, `scribe`, `docs`) stay locked with `disallowedTools: [write_file, edit_file, run_command]` and `inheritMcp: true`; the `global-discovery.ts` parser, `verify.ts`, and the `explain` catalog (`invalid_config`) are updated too.

## [0.26.4] - 2026-12-09

### Added
- **Antigravity and OpenCode platform modularization:** all configuration, paths, frontmatter, prompts, global sync, and verify are split into `apps/cli/src/platforms/antigravity/` and `apps/cli/src/platforms/opencode/` (alongside `platforms/claude-code/`).
- **Opt-in Antigravity global agents and skills setup:** `platforms/antigravity/global-sync.ts` plus the CLI flags `--global`, `--global-agents`, `--global-skills` on `init`/`sync` (with a `--dry-run` preview and an explicit approval step in `interview-setup.ts`) to sync/clean `~/.gemini/config/agents/*.md` (project-agnostic) and `~/.gemini/config/skills/<name>/SKILL.md` (native frontmatter) carrying the `<!-- catenext:global -->` safety marker, while workspace `.agents/agents/*.md` is still generated as a per-repo override.
- **Dual-profile master prompt and token-saving workflow (Antigravity):** `platforms/antigravity/prompts.ts` provides a `balanced` profile (default, ~51% cold-start token savings: 474 vs 967 tokens) and `lean` (ultra-lean, ~66% savings: 326 tokens, active when `work_style: lean`), removes three-way duplication, and prints only the active isolation mode (`inplace`/`epic`/`task`), without changing other platforms' output.
- **Antigravity-specific `verify` and `doctor`:** `platforms/antigravity/verify.ts` checks frontmatter validity and read-verify `disallowedTools`, version/body drift and legacy `.agents/catenext`, non-blocking global sync status, and warns when the Antigravity MCP config points to a different repo root.
- **Global-first config and agents discovery with a recommendation (`use_existing` vs `create_new`):** scans the user's global configuration and agents/subagents first for **Antigravity/Gemini** (`~/.gemini/config/agents`, `~/.gemini/antigravity/agents`, `~/.gemini/agents`), **Claude Code** (`~/.claude/agents`, `~/.claude/settings.json`), and **OpenCode** (`~/.config/opencode/{agents,agent}`, `opencode.jsonc|json`); shows the detected global agents and a recommendation to **use existing (`use_existing`)** vs **create new (`create_new`)** in `init` and `interview-setup`, and inherits model/frontmatter configuration when a local persona does not override it.

## [0.26.3] - 2026-12-08

### Added
- **Parallel `inplace` with disjoint `scope_files`:** `isolation.mode: inplace` now supports more than one active coding task at a time, up to `isolation.max_parallel` (range `1–8`, default `2`), as long as all active tasks are in the same epic (when `epic_branch: true`) and have non-empty `scope_files` that do not overlap (exact match or directory prefix). Tasks without `scope_files` stay exclusive; conflicts are rejected with `scope_overlap` or `repo_busy`, and the SQLite consistency check supports multiple `inplace` leases.
- **Automatic per-epic holding branch (`isolation.epic_branch`):** by default (`epic_branch: true`), the first coding task claim in `inplace` mode automatically creates and checks out the `catenext/epic/<epic_id>/integration` branch at the root (rejecting with `checkout_dirty` if the working tree is dirty when switching branches). Later parallel claims in the same epic keep working on that branch without another checkout.
- **Non-blocking warning on handoff outside `scope_files`:** in `inplace` mode, `complete_handoff` / `catenext done` check `files_modified`, `git status`, and the commit diff against `scope_files` and return warnings in `warnings?: string[]` (shown in the CLI with a `! ` prefix) without failing the handoff.

### Changed
- **New init isolation default:** a new `catenext init` now writes `isolation: { mode: inplace, max_parallel: 2, epic_branch: true }` (old configs without an `isolation` block still use `task`, and existing configs are not changed).

## [0.26.2] - 2026-12-08

### Fixed
- **Duplicate indexing of nested `workspace_roots`:** when a `workspace_root` is inside `primaryRoot` (or another registered root), the parent root now skips subdirectories owned by the child root (`excludeDirs` in `collectRootTargets`, `excludeAbsDirs` in the walker). Each file is indexed once, as `@<label>/...` or without a prefix, in the graph indexer, code search sync, `keywordFallback` (rg and the Node fallback), freshness checks, and micro-reindex; old duplicate rows are marked stale and cleaned up on reindex.
- **`catenext benchmark` baseline for `@<prefix>/...` paths:** the new `resolveIndexedPath` helper maps prefixed paths to the correct root (with root boundary checks), so the baseline reads the physical file and no longer falls back to `baselineTokens = 1`.

### Changed
- **`graph_impact` latency:** enumerating all paths via a recursive CTE is replaced by a per-level BFS (depth ≤ 3) with the same output contract and tie-break rules (minimum distance, `via_path` with the largest `in_edges`, then path ASC). On a dense 55-file hub, latency drops from ~1 second to ~5 ms.
- **`search_context` token budget:** local search snippets are limited to `LOCAL_SNIPPET_MAX_CHARS = 280` characters (including the ellipsis; previously 800), centered on the first matching keyword and cut at a word boundary. An 8-result payload drops from ~1,815 to ~767 tokens; the output shape is unchanged.

## [0.26.1] - 2026-12-05

### Added
- **Leases and sequential work isolation:** the default lease duration is now 10 minutes and can be set via `lease.ttl_minutes` (`1–120`). `isolation.mode: inplace` runs one coding task on the root branch checkout without a worktree; claims stay serial per repo and worktree markers are rejected with `inplace_no_worktree`.
- **Force-release leases:** `catenext release <task_id> --force` and `manage_task` `force_release` let the orchestrator/human release an active lease, with an `expected_lease_expires_at` check and an audit event. Worker/reviewer MCP cannot use this action.

## [0.26.0] - 2026-12-02

### Added
- **Daily developer flow (`start`, `ui`, `explain`, `board`, `test_scoped`, `auto-reindex`, templates and pre-flight):**
  - `catenext start`: one beginner-safe command that runs `init`, `sync`, `index`, `doctor`, and `verify` in order (`--platform`, `--dry-run`, `-y/--yes`; automatic dry-run outside an interactive terminal).
  - `catenext ui`: a local web dashboard with separate menu navigation (**Summary**, **Kanban Board**, **Approvals**, **Documents** with a Markdown reader, **Archive** for epics and documents, **Team & Personas**, and a live SSE **Activity Log**) on a loopback address (default `http://127.0.0.1:4173`), with **Approve & Revise** support verified by `approval_snapshot` and a per-session CSRF token (chat `1/2/3` and CLI approval remain available). Run it with `catenext ui`, or `catenext ui --open` to open the browser directly (`--port`, `--host`, `--interval`, `--epic`, `--open`/`--no-open`).
  - `catenext explain [topic]`: explains CLI error codes (e.g. `snapshot_changed`, `git_missing`, `stale_commit`) and core Catenext terms with fix steps (`-l/--list`, `--json`, `--pretty`, `--no-color`).
  - **`task` and `epic` templates:** stack-aware `catenext task templates` and `catenext task create --template <name>` (`migration`, `crud-endpoint`, `permission`, `page-component`), plus extended `catenext epic templates` / `epic create --template <id>` (e.g. `fitur-login`, `crud-api`).
  - **`test_scoped` verification and handoff evidence:** `catenext review test-scoped <task_id>` (`--sha`, `--base`, `--cmd <argv...>`, `--no-setup`, `--timeout`, `--keep`, `--json`) and `catenext brief --test-scoped [--no-setup]` run targeted tests at the handoff SHA in a clean worktree before the approval card is printed.
  - **Auto-reindex via git hooks and `session_brief`:** `catenext index --install-hooks` / `--uninstall-hooks` install `post-commit`, `post-checkout`, and `post-merge` hooks (chaining existing hooks without overwriting them), plus an incremental micro-reindex trigger on `session_brief`.
  - **`board` UX and epic pre-flight:** `catenext board` adds status colors (`--no-color`), filters `--status`, `--persona`, `--repo`, `--epic`, `--task`, a `--watch [--interval <ms>]` mode, and a *Next steps* suggestion line; plus *pre-flight* checks in the `epic run` flow and worktree claims with fix suggestions.
  - **`doctor --deep` diagnostics:** pings third-party MCP servers in `.mcp.json`, checks git hooks, and verifies `AGENTS.md` references.
- **Project setup from scratch (`init`, clean-code baseline, poly/monorepo, guardrails, roadmap, presets):**
  - **New-project interview and ADRs:** a new-project requirements interview in `catenext init` / `interview_setup` persisted to `.catenext/init-answers.yaml` with replay (`--answers`, `--reconfigure`), stack recommendations with *trade-offs*, custom choice resolution, and ADR writing via `save_document`.
  - **Explicit `polyrepo` vs `monorepo` choice:** `layout` selection and validation in `init`, `config`, and `context verify`.
  - **Clean-code, security, and stack-aware persona baseline:** a cross-stack scaffold generator (`biome.json`, strict `tsconfig.json`, `phpstan.neon`, `analysis_options.yaml`, `.gitleaks.toml`, `.env.example`, `commitlint.config.js`, `pre-commit`/`commit-msg` hooks, a `CHANGELOG.md` template, a security `.gitignore`, layer rules, and a `DRAFT` task planner), plus persona and rule generation adapted to the stack and layout.
  - **Web, Extension, and APK scaffold presets:** configuration presets for web (Vitest, Playwright smoke), browser extensions (manifest lint, unit tests, Playwright E2E), and APK/mobile (EAS, Capacitor, Gradle/Flutter with a CI workflow and a secret-based keystore example).
  - **`doctor` guardrails and roadmap planner:** `catenext doctor` checks architecture layer boundaries, file/class size (`400`/`200` lines by default), and `folder_map` ownership *drift* against personas; plus a multi-epic feature roadmap planner saved to `sync-board`.

### Changed
- **`schema_version: 2` upgrade (`config.yaml` and `init-answers.yaml`):** raises `CONFIG_SCHEMA_VERSION` and `INIT_ANSWERS_SCHEMA_VERSION` to `2`. Users who update or run `catenext sync --fix` / `catenext init` / `catenext start` are upgraded to `schema_version: 2` automatically, while v1 files are still read safely.

## [0.25.1] - 2026-12-01

### Added
- **Bounded code graph and search MCP tools (`code_map`, `find_files`, `symbol_references`):**
  - `code_map`: combines symbols, `imports`/`imported_by` edges, impact counts, related test files, and code and document snippets within a JSON size budget (`max_bytes`, default `4096 B`).
  - `find_files`: finds indexed files by `prefix`, glob `pattern`, or `extensions`, with symbol counts and an `is_test` marker.
  - `symbol_references`: traces symbol definitions and cross-file reference edges (`imports_symbol` and `references`). All three tools are read-only and available to all roles (`orchestrator`: `30` / `34` with `--allow-crud`, `worker`: `17`, `reviewer`: `14`, without `--role`: `35` / `39`).
- **SQLite schema v16 (`symbols_fts` and symbol reference edges):** automatic migration to **schema v16** with an FTS5 virtual table `symbols_fts` using identifier tokenization (`camelCase`, `snake_case`, and digit splitting, with automatic backfill), plus named symbol edge extraction (`imports_symbol`, `references`) in TS/JS indexing and micro-reindex.
- **CLI subcommands `catenext graph`, `task brief`, and `search` filters:**
  - `catenext graph search|neighbors|impact|summary|map|files` with `--compact` and `--json` options.
  - `catenext task brief <task_id> [--json]` to compose a ready-to-paste delegation brief (goal, scope, graph snippets, and verify command).
  - `--path <prefix>` and `--compact` flags on `catenext search`.
- **Task splitting guardrail (`overrides.max_scope_files`):** an `overrides.max_scope_files` option (`1–20` or `null`) in `.catenext/config.yaml` limits `scope_files` per task during planning, plus per-phase/epic session rotation guidance in `CATENEXT.md` and `AGENTS.md`.

### Changed
- **Benchmark v0.25.1:** the dev suite measures the first-page schema for the `reviewer` role (566 estimated tokens, alongside `worker` 587, `orchestrator` 701, and no role 5,752) plus the latency and response size of `code_map`, `find_files`, and `symbol_references`. The local repo benchmark saves 93.8% of estimated tokens. A/B evaluation saves 62.25% on the `small` fixture and 92.01% on `medium`. See [results and fixture limitations](apps/cli/mirror/docs/BENCHMARKS.md).
- **Auto-context on `claim_task` (`include_context` default `true`):** `claim_task` and `catenext claim` now automatically include a `context_pack` (`<= 4,096 B`) with `repo_slice`, `epic_summary`, `sync_board_excerpt`, `doc_hints`, `test_files`, and `graph_slice`, with prioritized trimming and a seed fallback when `scope_files` is empty.
- **Git-aware auto micro-reindex and bounded graph queries:** graph queries automatically run an incremental micro-reindex for small sets of dirty files, support a `direction` filter on `graph_neighbors`, multi-seed `paths[]` with a recursive CTE on `graph_impact`, and `symbol_search` match modes (`exact`, `prefix`, `contains`, `fts`).
- **Prompt, persona stub, and Claude Code permission alignment:** updates `CATENEXT.md`, the concise subagent stubs (`<= 400` tokens), the `kickoff-brainstorm` prompt, `catenext claim` output, and Claude Code permission rules (`18` allow + `12` ask on `catenext`, `17` allow on `catenext-worker`, and `21` non-read-only tools in `disallowedTools` in `.claude/agents/`). Run `catenext sync --platform <id> --fix --yes` after upgrading so stub markers stay in sync.

### Fixed & Security
- **`graph_neighbors` deduplication and benchmark baseline:** removes duplicate `files` arrays in single-path `graph_neighbors` responses, and extracts edge paths in `extractPaths` in `catenext benchmark` so the `graph_neighbors` baseline includes files pointed to by graph edges.
- **Graph output redaction hardening and path traversal prevention:** redacts (`scrubText`) symbol names, paths, reference targets, document slugs/titles, `repo_slice`, and snippets in `symbol_search`, `symbol_references`, `find_files`, `code_map`, and `claim_context`; rejects traversal input (`../` and paths outside the root) in `find_files` and `code_map`; and limits raw import resolver edge queries to file-level edges only.

## [0.25.0] - 2026-12-01

### Added
- **Per-epic worktree isolation (`isolation.mode: "epic"`):**
  - A new project's `catenext init` now defaults to `isolation.mode: "epic"` (`max_worktrees: 2`), while old configs without `isolation` keep `task` mode (re-init does not change an existing mode). Override a single claim with `catenext claim --isolation epic|task`.
  - Managed epic checkouts (`apps/cli/src/worktrees/epic.ts`) and dependency setup based on the lockfile hash (`apps/cli/src/worktrees/setup.ts`).
  - Task claims in epic mode use or create the epic checkout, then park it detached after `complete_handoff`; `catenext review approve` integrates the exact handoff SHA into the epic integration branch (not `main`).
  - Automatic cleanup with `cleanup.after: integrate` (runs `verify.integrate` if configured, holds the checkout if verification fails, keeps the integration branch). `worktree status` and `session_brief` report `kind` (`epic` / `task`).
- **Agent-driven setup, project detection, and repo context (`init-answers.yaml`):**
  - `catenext detect [--json]`: read-only detection of stack, commands (argv arrays), folder ownership (depth `<= 3`), conventions, and the document index, without writing files.
  - `catenext prompt bootstrap [--lang <code>]`: prints a bootstrap prompt so an agent can help with initial setup before MCP is installed.
  - The `.catenext/init-answers.yaml` answer schema (v1), `catenext init --answers <file> [--reconfigure <slice>]`, an interactive TTY wizard for repo context, and `catenext context verify [--json]` to verify `project_context` against the repo.
- **Versioned Markdown section edit and archive (`save_document`):** support for the `section`, `section_content`, `archive`, and `archive_section` parameters on the `save_document` MCP tool so partial updates of documents such as `sync-board` use fewer tokens.

### Changed
- **Token-saving prompts (`AGENTS.md` and persona stubs):** when `project_context` is confirmed, L1 `AGENTS.md` shows a concise `Repo context` block and confirmed persona stubs (`implementer` / `reviewer` / `read-verify`) are rendered concisely (`<= 400` tokens); unconfirmed legacy stubs stay byte-identical.
- **Compact MCP (`tools/list` and `session_brief`):** per-role `tools/list` is paginated with a cursor according to the page budget (`4096 B` orchestrator, `2560 B` worker/reviewer; set `CATENEXT_MCP_COMPACT=0` for the full legacy catalog), and `session_brief` is condensed to single approval cards.
- **CLI and npm mirror documentation:** `apps/cli/mirror/README.md`, `apps/cli/mirror/docs/WORKFLOW.md`, `apps/cli/mirror/docs/BENCHMARKS.md`, `apps/cli/mirror/docs/UPGRADE.md`, and `apps/cli/mirror/docs/REFERENCE.md` are written in beginner-friendly English for the `v0.25.0` flow, token/speed benchmark evidence, and upgrade guidance from earlier versions, plus alignment of `README.md` and the `catenext search --source` help.

### Fixed & Security
- **Epic isolation hardening (F1–F7):** an env allowlist for setup and `verify.integrate` (including `NO_PROXY`, `no_proxy`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, plus case-insensitive `GIT_*` filtering and secret-typed variables), pinning of the integration branch tip (`integration_moved` / `integration_drift` / `integration_conflict` + recovery hints), rejection of merge drivers, `core.fsmonitor=false` in the git helper, a per-call `session_brief` hint cache, a non-fatal `--create-worktree` warning in epic mode, and a stderr warning when `files_modified` exceeds 15 entries.

## [0.24.1] - 2026-11-30

### BREAKING
- **`catenext approve` is removed** (including `--watch` and `--bell`, and the a/r/s/v/q queue keys). That command from 0.23.0/0.24.0 no longer exists; scripts that call it must switch to `catenext task|review approve <id> --if-snapshot <hex>`. (96a93431)
- **Persona and orchestrator stubs changed (all platforms):** the Claude Code stub content hash changes too, and `catenext verify` reports drift until you run `catenext sync --platform claude-code --fix --yes` (for other platforms: `catenext sync --platform <id> --fix --yes`). (9516635e, 5bc1791f)

### Changed
- **Approval only through the chat `1/2/3` flow** (1 approve / 2 revise / 3 next): the orchestrator runs `catenext task|review approve <id> --if-snapshot <hex> --json` only on an explicit human `1`/approve reply for that card; `2` and `3` never approve. Stubs, boot prompts, seed skills, MCP instructions, and `approval_hint` in `session_brief` use the same wording. (96a93431, 9516635e, 6c3952e)
- **`catenext task|review approve --if-snapshot` runs immediately without a `[y/N]` prompt** (`--yes` is only a no-op); `--if-snapshot` is still required and the snapshot is rechecked inside the transaction. The human terminal gate remains only for `catenext approval mode` and `catenext unlock`. (96a93431)
- **The `Bash(catenext task approve *)` and `Bash(catenext review approve *)` rules are back in `permissions.ask`** (local and shared `.claude/settings.json`). (ea6a93a, 4f00039)
- **MCP prompts tolerate slash-command arguments split on spaces** (no longer fail validation; a one-line splitting note is shown). (755d7db, 597e08f)
- **Session entry point:** `CATENEXT.md` opens with a MANDATORY FIRST STEP (read `AGENTS.md` in full; orchestrator role, persona subagents excepted); every platform entry file states the mandatory order `CATENEXT.md` then `AGENTS.md`, and Claude Code's `CLAUDE.md` adds `@CATENEXT.md` / `@AGENTS.md` imports. (5bc1791f)
- README, mirror README, and STATUS are aligned with this flow.
- **Residual risk:** approval now depends on the orchestrator honoring explicit human replies and on the host's `ask` rules, not on a terminal gate. Do not run the orchestrator in auto/bypass permission mode.

### Changed
- **`request_approval`:** `declined`/`cancelled` results now include `response_ms`; if the client answers in < 1000 ms, a static `message` marks it as possibly automatic (not a human decision) and points to the `1/2/3` reply in chat. This is only an extra hint; it does not change status or the gate.

## [0.24.0] - 2026-11-30

### Added
- **`manage_task release_stale` + `catenext release <id> --stale [--yes] [--json]`:** the orchestrator/human releases a dead session's lease (expired or worktree missing) without a token; `expected_lease_expires_at` is required. `session_brief` flags stale leases (`lease_state`, `lease_expires_at`, `stale_lease_task_ids`).
- **Worktree base warning on claim:** `claim_task` / `catenext claim` give a non-fatal warning (`warnings` + `warning_details`, code `worktree_base_behind_default`) when the worktree base is behind the local default branch; text mode prints it to stderr once; claims are never blocked.
- **`catenext worktree status --planned [--json]`** and MCP `worktree_status {planned}`: detect overlap in planned `scope_files` (TODO/REVISION_REQUESTED/IN_PROGRESS, including glob-vs-glob); one new hint in `session_brief`.
- **`catenext board --task <id> --json`** and `get_project_board` with `task_id` include the full handoff (notes, files_modified, branch, commit, verification).
- **Opt-in chat approval via MCP elicitation (`approval.mode: "chat"`, default `"terminal"`):**
  - The `catenext approval mode [terminal|chat]` command (changing the mode requires a human terminal; it rejects agent hosts, non-TTY, and `tmux`/`screen`/`zellij`) sets `approval.mode` in `.catenext/config.yaml`.
  - An `orchestrator`-only MCP tool `request_approval` (in `permissions.ask`, blocked in subagents) that sends `elicitation/create` (`mode: "form"`) with `approve` / `revise` / `skip` choices and optional `feedback`, rechecks `ifSnapshot` inside the SQLite transaction, and records a `task_events` audit (`actor: "human"`, `detail.via: "elicitation"`, `client_name`, `client_version`).
  - An `approval.chat_mode` warning in `catenext doctor` and `catenext verify` when `approval.mode: "chat"` is active, plus updated orchestrator instructions (`SERVER_INSTRUCTIONS`, `packages/shared/src/orchestrator.ts`, platform stubs, and the `human-approval-flow` skill).
  - Unit and E2E stdio MCP test suites (`apps/cli/src/commands/approval-mode.test.ts`, `apps/cli/src/mcp/elicitation.test.ts`, `apps/cli/src/cli/cli-chat-approval-stdio.test.ts`).
- **`session_brief` groups approval cards by epic:** each card carries `epic_id`; a new `approvals_by_epic` field (`epic_id`, `epic_title`, `draft`/`needs_review` counts, max 10 epics, counting all pending cards); NEEDS_REVIEW cards now include `files_modified_count` and `notes_excerpt` (redacted, max 80 characters). Order: by epic, DRAFT before NEEDS_REVIEW; the 5+5 display limit is unchanged.
- **`catenext task update`:** `--scope-files <paths...>`, `--verify <cmd>`, `--doc-refs <refs...>` flags to replace values, and `--clear-scope-files`, `--clear-verify`, `--clear-doc-refs` to clear them (combining clear and set for the same field is rejected). MCP `update_task` accepts `verify_command: null`.
### Changed
- Worktree-mode claims are no longer rejected with `repo_busy` by non-worktree leases (e.g. read-only claims); two non-worktree claims still lock each other.
- Branches already merged into the local default branch no longer count as worktree overlap.
- Persona stubs and the orchestrator block forbid `git stash` (shared across all worktrees). Run `catenext sync --platform claude-code --fix --yes` after upgrading (the stub content hash changes).
- Read/verify personas (reviewer, scribe, docs, architect) may claim without a worktree even with a branch reservation, a monorepo layout, or an active worktree lease held by another task; two worktree-less claims in the same repo are still rejected with `repo_busy`. Writer personas are unchanged.
### Fixed
- The `review_pull_request` `refresh` action reads the handoff even when no review note exists yet (it no longer fails with "Review tidak ditemukan di repo ini.", i.e. "Review not found in this repo."); synthetic reviews use the repo's default branch via absolute git.
- The worktree base warning on claim, the worktree line in `session_brief`, and the stale-lease ask now redact secrets in branch names, paths, and aliases.

## [0.23.0] - 2026-11-30

### BREAKING
- **Node.js 22.16.0 minimum** (previously 22.12.0): `node:sqlite` `DatabaseSync.isTransaction`, used by schema and FTS migrations, only exists in Node 22.16. On Node 22.12–22.15 every state open fails with `corrupt_state` (`cannot start a transaction within a transaction`). `engines`, README, and the `CATENEXT.md` pointer are updated.
- **`catenext sync` / `catenext init` require confirmation:** without `--yes`, a terminal (TTY) shows the plan and then asks `[y/N]`; non-TTY stdin (CI, scripts, agents) **writes nothing and exits with code 1**. Add `--yes` to scripts/CI that call `sync`/`init` without `--dry-run`.
- **`catenext verify` checks Claude Code stub drift (`stubs.claude.drift`):** stubs without a version marker, with a version different from the CLI, with a mismatched content hash (hand-edited), or with a wrong `name`/`description`/`model` now fail verify. Fix with `catenext sync --platform claude-code --fix --yes`; after every CLI upgrade, rerun `sync --fix`.
- **Orchestrator stub (all platforms):** the old text `1) approve 2) revise 3) next` / `approve / revise / next` is replaced by the terminal queue flow (summarize the card read-only, point the human to `catenext approve [--watch]`, fall back to `catenext task|review approve <uuid> --if-snapshot <hex>` for older CLIs). The frozen snapshot in `stubs-platforms.test.ts` is intentionally updated; the content hash in the Claude Code stub version marker changes too.
- **New approval flow (terminal queue):** the orchestrator no longer asks for a `1/2/3` reply in chat; it only notifies and points the human to `catenext approve` / `approve --watch` in their own terminal. The `permissions.ask` rules `Bash(catenext task approve *)` and `Bash(catenext review approve *)` are removed from the generated `.claude/settings.json` and `.claude/settings.local.json` (pruned by `catenext sync --platform claude-code --fix`). Updated: the orchestrator block, the `human-approval-flow` skill, the mirror README, STATUS. Note: `catenext approve` is available from 0.23.0 (it does not exist in 0.22.0); `catenext task|review approve <id> --if-snapshot <hash>` still exists and only runs from a human terminal.
- **Approve documented as human-terminal only:** the orchestrator no longer runs `catenext task|review approve` through Bash or relies on `permissions.ask`. The approve command is shown for the human to run in their own terminal app (Terminal.app/iTerm), then answer `y` at the `[y/N]` prompt; agents and non-TTY stdin are rejected with `approval_requires_human`. Updated: the orchestrator block, MCP instructions, the `human-approval-flow` skill, the default permission matrix, the mirror README, and STATUS. The 0.22.0 entry about the non-TTY path is superseded by this policy. Limitations: `~/.claude` settings and bypass mode at session start are not detected; on Windows the gate also reads the process table (CIM `Win32_Process`) and refuses (fail-closed) when the table cannot be read.
- **The approve gate also rejects tmux/screen/zellij and the Claude desktop panel:** `$TMUX`, `$STY`, `$ZELLIJ`, or a tmux/screen/zellij parent process (also after `env -u TMUX`) are rejected with `approval_requires_human`, because other processes owned by the same user could type into the pane or read its cards.
- **`--mcp-command` is taken as-is + new `--mcp-arg`:** `catenext init --mcp-command` is now a single program used verbatim (spaces in the path are kept, no whitespace splitting, no shell). Arguments are passed with the repeatable `--mcp-arg` flag. Old `"prog arg"`-style strings are rejected with an example, unless the whole value is an existing file. Migration: `--mcp-command "node path/to/x.js"` becomes `--mcp-command node --mcp-arg path/to/x.js`.
- **UNC/device roots rejected:** `manage_roots` rejects `\\?\`, `\\.\`, `\\host\share`, `\\wsl$` and WebDAV roots before any fs call, on all OSes; on POSIX, roots starting with `//` or `/??/` are also rejected. On Windows, reserved DOS device names (NUL/CON/COMn/LPTn) are rejected. Limitations: drive letters mapped to SMB shares and old roots already stored in the DB are not revalidated.
- **`.cmd`/`.bat` MCP launchers rejected:** MCP launchers with a `.cmd`/`.bat` extension (and, on Windows, bare `npx`/`npm`/`pnpm`/`yarn`/`catenext` shims) are rejected with `McpConfigError`; use `--mcp-command node --mcp-arg <script>`.
- **Stub content hash changes again (`## Tool hygiene` section):** after upgrading, run `catenext sync --platform claude-code --fix --yes` (this combines with the `sync --fix` step above; once is enough).

### Added
- **`catenext approve`:** an interactive queue of all pending cards (DRAFT and NEEDS_REVIEW) with keys `a` approve, `r` revise, `s` skip, `v` view details, `q` quit; cards are re-rendered when the snapshot changes. **`catenext approve --watch`** updates the queue live (polling) and exits with `q`/Ctrl-C. Human terminal only.
- **`session_brief`:** a `pending_approvals_total` field (uncapped count) and `approval_hint`; approval cards are now informational only.
- **Setup drift plan (`apps/cli/src/init/drift.ts`):** `sync --dry-run` and `init --dry-run` show a per-file list (`+` add, `~` change, `-` retire, `!` user-owned, untouched) with a full diff for each file; changes that need `--fix` are shown separately. An "Old setup detected" header ("Setup lama terdeteksi") appears when a stub carries an old version marker.
- **`--json` for `sync` and `init`:** one report with `ok`, `applied`, `dry_run`, `files` (POSIX paths on all OSes), `findings`, `skipped`, `next_steps`.
- **Claude Code stub version marker:** persona stubs carry `<!-- catenext:version X body:<sha256-12> -->` (the orchestrator only the version); frontmatter always writes `model:` (`inherit` when empty).
- **`claim_task` with `create_worktree`:** creates a managed worktree and returns its path.
- **Windows: `catenext unlock`:** a command (human terminal only) to remove a state lock owned by a process that is no longer running; it never removes a lock owned by a verified live owner.
- **More informative `state_busy`:** shows the lock owner (PID, age, identity); `doctor` reports lock details and win32 diagnostics.
- **Windows CI/docs:** a Windows job on `windows-latest` (`check` and `macOS` on self-hosted), the `docs/windows-runner.md` runbook, and Windows notes in the README.

### Changed
- **Atomic setup apply:** `sync` applies MCP, settings, gitignore, stubs, and pointers in one transaction; files are staged in temporary files and then renamed, and already-replaced files are restored if a later step fails. In `init`, agent stubs are still written in a second transaction after the DB seed.
- **`sync --fix` adds a missing `--platform <id>`** to `catenext`/`catenext-worker` MCP entries (other args and user-owned servers are untouched); `verify` warns (exit 0) for entries without `--platform`.
- **Persona stubs (all platforms): `## Tool hygiene` section:** subagents are asked to search code with the host's search tool when available, otherwise with grep/rg through the shell (not assuming tools missing from their list), and in an isolated worktree to run git as a single plain command from the worktree root (no `cd`, `-C`, or command chains) so host guardrails do not reject it. The frozen snapshot in `stubs-platforms.test.ts` is intentionally updated; the content hash in the Claude Code stub version marker changes.
- **Security: git/rg are invoked via absolute paths:** every git/rg spawn (epic-run, review diff, merge dry-run, CLI fallback, skill revisions, doctor) uses the absolute binary from PATH (never cwd/repo, no `.cmd`/`.bat` on Windows); `doctor` shows the git/rg paths used. The scrubber now also masks Azure AccountKey/SharedAccessKey, SAS `sig=`, `cmdkey /pass:`, and `net use` passwords.
- **Security (Windows): owner-only state files:** state files (SQLite DB, backups, restore staging) created by catenext get an owner-only ACL; `verify`/`doctor` warn when a state file/directory grants access beyond user/SYSTEM/Administrators and print an `icacls` fix.
- **Security (Windows): approve gate:** agent hosts are detected via the process table (CIM `Win32_Process`), fail-closed when the table cannot be read.
- **Windows: bounded retries for rename/rm/unlink** when a file is locked (EPERM/EBUSY/EACCES/ENOTEMPTY); repo-files rollback failures now surface as a `RollbackError` naming the affected file.
- **Windows: the DB lock** records the owning process's creation time so a reused PID does not hold a stale lock; if the process cannot be inspected, the lock is kept.
- **Windows: `approve --watch`** runs in the Windows console (CR as Enter, no raw mode); ASCII glyphs on legacy consoles, override with `CATENEXT_ASCII=1/0`.
- **Windows: `worktree list`** uses porcelain `-z`.
- **Shared path model (`core/paths.ts`):** path comparison is safe against case and 8.3 names on Windows; scope overlap detection in briefs is case-insensitive on Windows (POSIX stays case-sensitive).

### Fixed
- **Windows:** paths in `sync`/`init --json` reports now use `/` (previously `.claude\agents\be.md`).
- **Test:** `scripts-smoke.test.ts` uses its own temp directory so `catenext-bench-*` folders from other tests are not counted as leaks (flaky in full runs).
- **Windows (CRLF):** stub marker/hash parsing tolerates CRLF and the sync plan ignores EOL differences, so `autocrlf` no longer reports false stub drift.
- **Windows (Wave 7–9):** an existing bare `catenext` MCP entry no longer crashes `sync` (`doctor` warns, and the obsolete `win32.degraded` warning is removed); the Windows lock probe checks only one PID and retries transient NTFS errors (`EPERM`/`EBUSY`/`EACCES`); the ACL parser/check supports principals with spaces, service accounts, and SIDs without spawning `icacls` on DB reopen; the `merge-dry-run` timeout on Windows is raised.
- **Internal (test-only):** the test suite is faster and more reliable on Windows (`rmTemp`, git-template fixture, win32 timeouts, win32 `maxWorkers`, deterministic ACL probe).

## [0.22.0] - 2026-11-29

### BREAKING
- **Approval only from a human terminal (`apps/cli/src/commands/approval-host.ts`, `commands/shared.ts`):** `catenext task approve` / `catenext review approve` now reject with `approval_requires_human` when run under an agent host (env `CLAUDECODE`/`CLAUDE_CODE_*`/`AI_AGENT` or a `claude` parent process), however they are invoked (`catenext`, `npx`, `pnpm exec`, `node dist/index.js`), and always when stdin is not a TTY. Run the approve command in your own terminal app and type `y`. Limitations: user `~/.claude` settings and bypass mode at session start are not detected; on Windows only env markers are checked.

### Added
- **Per-platform persona display names:** the `Persona.platform_display_names` field (schema **v15**), and the flag `catenext persona set <alias> --platform claude-code --display-name <name>` (`""`/`inherit` clears it). Claude Code stubs show the display name in `description` (e.g. `"be" (Sairi, role backend) … Use when asked "Sairi"`); `persona list`/`matrix` show a name column.
- **`catenext worktree prune --merged [--delete-branch]`:** clean worktrees whose branch is already merged into the default branch are now eligible for pruning; per-path skip reasons (`skip_reasons`) and hints in `worktree list` and `session_brief`.
- **`catenext gc`:** an `estimated_reclaimed_bytes` field (estimate on `--dry-run`); dry-run output now reads "GC preview — would …".
- **CI:** a bundle size gate (entry `dist/index.js` < 1,000,000 B).

### Changed
- **CLI bundle split (esbuild splitting):** `dist/index.js` drops from ~993 KB to ~170 KB; rarely used modules load lazily from `dist/chunks/`. The npm package now contains many files in `dist/`.
- **Graph indexes (schema v14):** indexes on `symbols(project_id, file_id)` and the `edges` FK columns; reindexing/deleting files no longer does a full scan. Two duplicate indexes are removed.
- **`manage_roots add`** rejects `/`, `$HOME` and its parents, credential/system folders (`~/.ssh`, `~/.aws`, `~/.config`, `/etc`, `/usr`, …), and folders without `.git`.
- **Release workflow:** `release-cli.yml` is split into a `validate` job (no secrets) and a `push` job (no dependency code, git hooks disabled, token in only one step); the mirror `publish.yml` installs npm `11.21.2` for npm Trusted Publishing (OIDC) and `npm publish --ignore-scripts` (the old npm token is temporarily a fallback).
- **Test:** timing assertions (p50/lock/micro-reindex) only run with `CATENEXT_PERF=1`; protocol tests wait for responses by JSON-RPC id.

### Fixed
- **`catenext gc` size report (`apps/cli/src/retention/gc.ts`):** the WAL is checkpointed before measuring `before_bytes`/`after_bytes` (previously `after_bytes` double-counted and `reclaimed_bytes` was always 0); compact/delete counts are taken from `.changes` within one transaction.
- **`worktree list/prune`:** gitignored files (`node_modules/`, `dist/`) no longer make a worktree count as dirty.
- **Expired leases** on other tasks in the same repo are returned automatically (event `lease_expired`) instead of blocking all claims with `repo_busy`.
- **Lock-free reads** are now a single snapshot (`BEGIN DEFERRED`), preventing false `corrupt_state` during concurrent commits.
- **Lock file:** a lock owned by a live process is no longer taken over after 30 seconds; owner identity = PID + process start time (+ command hash on macOS), so reused PIDs are recognized. Embedding and FTS writes use short per-batch locks; file walking happens outside the lock.
- **Scrubber:** credentials in URLs (`user:token@host`) are now masked even in fields that are normally excluded (`url`, `path`, `branch`, `ref`).
- **`persona set --no-sync`** now actually skips stub regeneration.

## [0.21.1] - 2026-11-29

### Fixed
- **MCP client compatibility (`apps/cli/src/mcp/handlers/tools.ts`):** returns compact JSON in `content[0].text` alongside `structuredContent` on compact tool calls (no longer replaces `content[0].text` with `"ok"`), so MCP clients that only read `content` (including Antigravity) still receive the full payload.

## [0.21.0] - 2026-11-29

### BREAKING
- **Approve gate (`catenext task approve` / `catenext review approve`):**
  - `--if-snapshot <sha256>` (64 lowercase hex) is now required on every path (`--yes` and the env override are removed).
  - The snapshot mismatch error code changes from `stale_approval` to `snapshot_changed` (along with `already_archived`, `invalid_transition`, and `approval_declined`).
  - An interactive terminal (`isTTY`) asks for `[y/N]` confirmation on stderr; non-TTY calls skip the `[y/N]` prompt but still validate `--if-snapshot` inside the SQLite transaction, so the Claude Code `permissions.ask` dialog (**Allow**) works as the human gate.
  - The orchestrator no longer runs `approve` without a snapshot/confirmation; on platforms without a host Bash permission prompt, the human runs `catenext task|review approve <id> --if-snapshot <approval_snapshot>` in their own terminal.

### Added
- **Beginner-friendly MCP slash prompts and new built-in skills (`apps/cli/src/mcp/handlers/prompts.ts`, `apps/cli/src/seed-skills.ts`, `apps/cli/mirror/README.md`):**
  - Adds 5 new MCP prompts (`quick-start`, `status`, `plan-epic`, `impact-check`, `board-tidy`) alongside the 3 existing prompts (`kickoff-brainstorm`, `rc-review`, `docs-hygiene`) for 8 ready-to-use prompts across IDEs/CLIs.
  - Adds 4 new built-in skills (`quick-start`, `safe-edit-impact`, `human-approval-flow`, `board-tidy`), seeded automatically by `catenext init` / `sync` together with `cross-agent-sync` and `docs-hygiene`.
  - Restructures `apps/cli/mirror/README.md` to be beginner-friendly at the top (a 30-second explanation, 3 quick-start steps, a table of 8 MCP prompts and IDE/CLI compatibility, an approval cheat sheet, 6 built-in skills, and a *When Stuck* summary) and moves advanced CLI/configuration reference to the bottom.
- **Two-tier DB retention, `epic_summary_fts` recall, and CLI/MCP token trimming (schema v13):**
  - **SQLite Schema v13 (`apps/cli/src/db/schema.ts`, `migrate.ts`):** adds 5 composite indexes (`idx_epics_project_archived`, `idx_tasks_project_epic_archived`, `idx_tasks_project_archived_status`, `idx_task_deps_project_task`, `idx_embedding_chunks_project_model`) and an FTS5 virtual table `epic_summary_fts` with automatic backfill and write-through sync.
  - **Context recall without losing history (`packages/shared/src/search.ts`):** `search_context` now includes `"epic_summary"` in the default `sources` (`["document", "skill", "task", "epic_summary"]`) and searches via `epic_summary_fts` (falling back to `summary_json`), so decisions and outcomes of archived/compacted epics stay findable.
  - **Two-tier retention (`apps/cli/src/retention/`, `packages/shared/src/config.ts`, `commands/epic.ts`, `commands/ops.ts`):**
    - *Tier 1 (soft-archive):* adds `retention` (`keep_recent_done_epics`, `auto_archive_done`) to `.catenext/config.yaml` and `catenext epic archive --done [--keep <n>] [--dry-run] [--json] [--pretty]`.
    - *Tier 2 (physical compaction):* adds `catenext gc [--dry-run] [--compact-history] [--json] [--pretty]` to clear `instruction`/`handoff_json`/`review_json`/`feedback`/`scope_files_json` blobs and non-milestone `task_events` on archived `DONE` tasks (while keeping `epics.summary_json`, `epic_summary_fts`, `documents`, and `integrated_commit_json`), delete orphaned `embedding_chunks`, and run `VACUUM`.
  - **Compact CLI and MCP defaults (`commands/inspect.ts`, `apps/cli/src/cli/`, `mcp/handlers/tools.ts`, `packages/shared/src/{mcp-tools,brief}.ts`):** `catenext board` now hides 100%-`DONE` epics by default (`--all` to show all, `--verbose` for the full payload), `board --json` and `brief --json` print one-line JSON (`--pretty` for indentation), and `get_project_board`, `session_brief`, `get_project_context`, `claim_task`, and `search_context` use compact defaults without duplicating the `content[0].text` payload when `structuredContent` is active.
- **MCP effectiveness benchmark and evaluation suite (`catenext benchmark` and `pnpm bench`, `docs/benchmark.md`):**
  - Adds a bloat-free opt-in telemetry hook `onToolMetric` in `apps/cli/src/mcp/` and the `catenext benchmark` command (`--iterations`, `--json`, `--pretty`, `--save`, `--root`) to measure `p50`/`p95` latency and token savings on the active repo while keeping `dist/index.js < 1 MB`.
  - Adds `scripts/benchmark/` (`pnpm bench`) for a `small`/`medium`/`large` fixture generator, `StdioClientTransport` cold start, per-role schema token breakdown, and deterministic A/B evaluation (`% Token Saved`, `Recall@5`, `Precision@5`, `MRR`, `Turns Saved`, `Drift Catch Rate`).
- **Two MCP servers and a managed settings writer for Claude Code (PR #93, PR #96, ADR v3):**
  - `.mcp.json` now manages `catenext` (`--role orchestrator`) and `catenext-worker` (`--role worker`), both with an absolute `--root`.
  - Adds `.claude/settings.local.json` (in `.gitignore`) for `enabledMcpjsonServers`, `permissions.allow`, and `permissions.ask` (including `Bash(catenext task approve *)` and `Bash(catenext review approve *)`), and `.claude/settings.json` for shared `permissions.deny` (`Bash(catenext epic run start *)`, `Edit(...)` rules on `.mcp.json`/`.claude/`/`.catenext/`, `Read(**/.env)`, and `Read(**/.env.*)`, which also blocks `.env.example`).
  - Adds Claude Code-specific `verify` / `doctor` checks (`mcp.claude.worker`, `settings.claude.local`, `settings.claude.shared`, `settings.claude.conflicts`, `settings.claude.trust`, `stubs.claude.tools`) with automatic fixes via `catenext sync --platform claude-code --fix` and stub previews in `sync --dry-run`.

### Changed
- **Claude Code persona `disallowedTools` stubs (PR #95):** every persona stub blocks 20 non-read-only `mcp__catenext__*` tools; read-only personas (`architect`, `reviewer`, `scribe`) block `Edit`, `Write`, `NotebookEdit` (removing the deprecated `MultiEdit`; `Bash` writes become a documented *soft boundary*), while the orchestrator stub blocks `catenext-worker` mutators.

### Fixed
- **Absolute `--root` path in Claude Code `.mcp.json` (PR #92):** `catenext init` / `sync` always write an absolute `--root` in Claude Code MCP entries.

## [0.20.2] - 2026-11-28

### Added
- **Zero-dep CLI UI, logo banner, and ergonomic setup flow (`apps/cli/src/ui/`):**
  - Adds UI primitives based on `node:util` `styleText`/`stripVTControlCharacters` (`color.ts`, `table.ts`, `badges.ts`, `banner.ts`) that respect `NO_COLOR`, `FORCE_COLOR=0`, `TERM=dumb`, `--json`, and `!process.stdout.isTTY`.
  - Adds `renderCatenextBanner` (Unicode chain-link logo + `catenext` wordmark), a numbered `[1/3]`–`[3/3]` interview flow with `[default: ...]` (`apps/cli/src/interview.ts`), visual sections in `formatInitDryRunPreview` (`apps/cli/src/init/preview.ts`), and a `Next Steps` block after `catenext init` (`apps/cli/src/commands/init.ts`).
- **CLI `claim`/`done` context parity and E2E tests (`apps/cli/src/fallback.ts`):**
  - `taskClaim` and `claimNewWorktree` send `compact: true` and `include_context: true`, and `renderClaim` shows `scope_files`, `verify_command`, `doc_refs`, and a condensed `context_pack` (without changing `--json`).
  - `taskDone` adds a `resolveDoneGitCwd` fallback to the active lease's `worktree_path` when run from the main root.
  - Adds a parallel multi-agent `--create-worktree` E2E test (`apps/cli/src/cli-stdio.test.ts`), `NO_COLOR`/non-TTY/`--json` regressions, and a `boundClaimContextPack` overflow test (`apps/cli/src/mcp/context-benchmark.test.ts`).

### Changed
- **CLI dashboard and status display upgrade:** updates `boardShow` (`planning.ts`), `formatWatchSnapshot` (`watch.ts`), `formatWorktreeStatus` (`worktree-status.ts`), `formatDoctorReport` (`doctor.ts`), `formatChecks` (`verify.ts`), `taskLog`/`renderPermissions` (`fallback.ts`), and non-`--json` `epic run` (`commands/epic.ts`) to use `renderTable`, `statusBadge`, `checkBadge`, and `formatRelativeTime`.
- **Unified persona capability policy (`@catenext/shared`):** centralizes `isReadVerifyPersona` and `getPersonaPermission` in `packages/shared/src/persona.ts`, classifying `architect` as `read/verify` together with `reviewer`, `scribe`, and `docs`.
- **Subagent delegation token trimming:** `claimResponse` (`apps/cli/src/local-claim-response.ts`) empties duplicated `persona.rules` when `compact: true`; `renderSubagentBody` (`apps/cli/src/subagents.ts`) and `renderMasterPrompt` (`apps/cli/src/agents/entry-pointers.ts`) trim repeated boilerplate, fix CLI examples (`--create-worktree`, `cd <worktree_path>`, `--verify`), separate the non-reviewer `read/verify` flow, and add a `diff_meta.scope_drift` and `task_verify_command` checklist for `reviewer`.
- **SQLite retention migration consolidation (schema v12):** merges `ensureRetentionColumns` into `SCHEMA_MIGRATIONS` v9 and v12 (`SCHEMA_VERSION = 12` in `apps/cli/src/db/schema.ts` and `apps/cli/src/db/migrate.ts`).

### Fixed
- **`PersonaModelNameSchema` and YAML/TOML frontmatter hardening:** tightens persona model name validation (`packages/shared/src/mcp-tools.ts`) and adds control-character-aware `yamlScalar` quoting and `tomlQuote` in `apps/cli/src/subagents.ts`.
- **Antigravity `orchestrator.md` frontmatter, `clientInfo` sanitization, and the `EpicRunOutput` schema:** removes `subagent: true` / `mainAgent: false` from `renderOrchestratorStub` for Antigravity (`apps/cli/src/subagents.ts`), filters control characters from MCP `clientInfo` (`apps/cli/src/mcp/server.ts`), and tightens the `EpicRunOutput` schema (`z.strictObject`).

## [0.20.1] - 2026-11-28

### Added
- **Platform-aware orchestrator and per-platform persona models (PR #90):**
  - **`runtime.platform` detection:** adds `--platform <id>` to the MCP configuration (`mcp-config.ts`) with a `clientInfo` fallback from MCP `initialize` (`mcp/server.ts`), and exposes `runtime` (`platform`, `client_name`, `client_version`, `subagent_dir`) in `session_brief` and `get_project_context`.
  - **Per-platform persona models and `persona matrix` (SQLite schema v11):** adds `personas.platform_models_json`, `PersonaSchema.platform_models` (default `"inherit"`), the `catenext persona set <alias> --platform <id> --model <model>` / `upsert_persona` option, and the `catenext persona matrix` command.
  - **Per-platform subagent stub rendering:** `apps/cli/src/subagents.ts` renders `platform_models[platform]` into native stubs across platforms and aligns the orchestrator hint with `runtime.platform`.

### Changed
- **Cross-platform native permission and tool frontmatter (`apps/cli/src/subagents.ts`):** aligns permission/tool frontmatter in subagent stubs for `opencode` (`mode: subagent` + `permission.edit`), `claude-code` (`disallowedTools` for `read`/`verify`), `vscode` (a `tools` list for `read`/`verify` vs `implementer`), `codex` (`sandbox_mode` `read-only` vs `workspace-write`), and `antigravity` (kept as-is).

## [0.20.0] - 2026-11-28

### Added
- **Opt-in Hybrid Progressive Semantic Embeddings (PR #87, `0751b1b`):**
  - Adds optional `embeddings` configuration (`ollama` | `gemini` | `openai`, API keys only from the `GEMINI_API_KEY`/`OPENAI_API_KEY` env vars, endpoint validation) in `Packages/shared` and `apps/cli/src/config.ts`.
  - Adds the SQLite **schema v10** `embedding_chunks` table (`sha256`, `model`, `dims`, `vector` BLOB) with a zero-dependency `fetch` client in `apps/cli/src/embeddings.ts`.
  - Adds `catenext index --embeddings` (incremental `sha256` chunk caching), hybrid Vector Cosine + FTS5 BM25 ranking via *Reciprocal Rank Fusion* (`RRF_K = 60`) in `search_context` with automatic fallback to FTS5, and optional `context_pack` reranking within the `4,096 B` limit.
- **`@catenext/shared` unit tests (PR #86, `6cba49d`):** adds `brief.test.ts` (`findScopeFileOverlaps`, `briefText`) and `review.test.ts` (`PullRequestUrlSchema`).

### Changed
- **Lock-free reads and SQLite efficiency (PR #86, `6cba49d`):** routes read-only MCP calls without `lease_id` through lock-free `store.read`, caches `tableColumnNames` per `DatabaseSync` handle (`WeakMap`), adds `LocalStore.taskTransaction` (`loadTask`/`saveTask`), and bounds `checkGraphFreshness` with a 5-second TTL + an `mtime` signature of `.git/index`/`.git/HEAD`.
- **CLI modularization and `--role orchestrator` default (PR #85, `294fad4`):** moves subcommands from `apps/cli/src/index.ts` (1,905 → 51 lines) to `apps/cli/src/commands/*`, defaults to `--role orchestrator` and `stableScriptPath` in the MCP configuration, and adds an interactive `prompts/get` fallback (`kickoff-brainstorm`, `rc-review`).
- **`reviewer` stub and CI test speed (PR #86, `6cba49d`):** distinguishes the `reviewer` stub flow (`review_pull_request` / `catenext review`), adds `disallowedTools: [write_file, edit_file]` to Antigravity read/verify stubs, and moves the CRUD/index test matrix in-process (`server.test.ts`, `graph-index.test.ts`).

### Fixed
- **Scrubber, lock, and CLI review hardening (PR #86, `6cba49d` and PR #87):** filters unregistered MCP tool input (`DEFAULT_SCRUB_SKIP_KEYS`), MCP tool output and `resources/read`, embeddings `network_error` messages, and quoted multi-word secrets; serves `catenext://handoffs/{task_id}` via `loadTask`; enforces `0o600` in `withWriteLock` and rejects hardlinked lock files (`st.nlink !== 1`); aligns `detail_pointers.git_diff_command` with `diffMeta.base_ref` and adds `.choices(["approve", "request_changes"])` to `--decision`.

## [0.19.0] - 2026-11-28

### Added
- **MCP vNext (`apps/cli/src/mcp/`):**
  - Adds `--role reviewer` (**11** read-only/review tools) to `catenext mcp`.
  - Adds the MCP tools `worktree_status` (read-only inspection of worktree and lease dirty/ahead/overlap state, plus a `git merge-tree --write-tree` conflict dry-run) and a bounded `epic_run` (`preview`, `resume`, `pause`, `close`; `start` must go through the CLI).
  - Adds `resources/subscribe` with `notifications/resources/updated` notifications, and `logging/setLevel` with `notifications/message` notifications.
  - Adds an interactive fallback to `prompts/get` (`apps/cli/src/mcp/handlers/prompts.ts`) when `goal` or `task_id` is not provided (PR #85, `294fad4`).
- **Overlap warnings in `session_brief`:** detects `scope_files` and worktree collisions lock-free in `hints`.
- **Graph micro-reindex and test scope mapping:** adds `microReindexModifiedFiles` (`<= 10` files) for `--summary`/`--impact` and `mapScopeFilesToTests` to fill `ClaimContextPack.test_files` within the `4096 B` limit.
- **Regression and benchmark CI gate (`apps/cli/src/mcp/context-benchmark.test.ts`):** asserts a warm-cache latency budget of `< 15 ms` p50, lock-free `enrichReviewResult`, micro-reindex, `ClaimContextPack` byte limits, and the CLI bundle size limit (`< 1 MB`, `876.5kb`).

### Changed
- **MCP RBAC and catalog:** tightens `--role worker` to **14** tools (without `save_repo_skill`); the total catalog is now **31** default tools (**35** with `--allow-crud`).
- **`--role orchestrator` default, `stableScriptPath`, and CLI modularization (PR #85, `294fad4`):** generated MCP configuration now defaults to `--role orchestrator` with `stableScriptPath` (`apps/cli/src/init/mcp-config.ts`, `mcp-entry.ts`, `node-command.ts`), and `apps/cli/src/index.ts` is modularized into `apps/cli/src/commands/*`.
- **Compact `get_project_board`:** supports a condensed, filtered mode to save response tokens.
- **`buildReviewContextPack` free of the SQLite writer lock + LRU cache:** moves git diff retrieval and pack enrichment (`enrichReviewResult`) outside the SQLite writer transaction, with a 64-entry LRU cache keyed by `(task_id, head_sha)` (review claim p50 `3.31 ms` from a `118.99 ms` baseline).

### Fixed
- **Git subprocess, `realRoot` boundary, and scrubber hardening:** clears all `GIT_*` env vars, applies `--end-of-options` / `--` / `--no-ext-diff` / `--no-textconv`, filters unsafe `handoffFiles` paths in the `handoff_only` fallback, and extends `scrubText` to diff, worktree, overlap, and review output.
- **`epic run` lint guard (PR #85, `294fad4`):** replaces a non-null assertion in `handleEpicRun` with a runtime `requireEpicRunField` guard.
- **`review-context.test.ts` LRU test stability:** parallelizes cache filling per batch so it does not hit the 5000 ms timeout during full parallel runs.

## [0.18.0] - 2026-11-28

### Added
- **MCP Protocol v2 (`apps/cli/src/mcp/`):**
  - Adds `resources/list`, `resources/read`, and `resources/templates/list` (`catenext://documents/{slug}`, `catenext://handoffs/{task_id}`), plus protocol-gated (`>= 2025-06-18`) `resource_link` emission for large payloads.
  - Adds `prompts/list` and `prompts/get` (`kickoff-brainstorm`, `rc-review`, `docs-hygiene`) with `-32602` parameter validation.
  - Adds standard MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) to all 33 tools in `catalog.ts`.
  - Adds `structuredContent` to `tools/call` and a compact `outputSchema` to `tools/list` for `>= 2025-06-18` clients, with full compatibility for `< 2025-06-18` clients.
- **Antigravity stub tool declarations:** `apps/cli/src/subagents.ts` now declares `tools` frontmatter by role: workers (`read, search, write, edit, terminal`) vs `reviewer`/`scribe` (`read, search, verify`).
- **Measured MCP and bundle benchmarks:** adds context-pack, compact handoff, and CLI bundle size benchmarks in `apps/cli/src/mcp/context-benchmark.test.ts` and `docs/benchmarks/`.

### Changed
- Splits `apps/cli/src/mcp/server.ts` into a thin JSON-RPC router and domain handlers (`handlers/types.ts`, `handlers/protocol.ts`, `handlers/resources.ts`, `handlers/tools.ts`, `handlers/prompts.ts`).
- Splits `LocalService` into `local-claim-response.ts` and `local-review-workflow.ts`, and splits `graph-index.ts` into `graph-parser.ts` and `graph-import-resolver.ts`.
- Strips 63 unused Zod locale modules in `apps/cli/build.mjs` (`zodEnOnlyLocalesPlugin`) so `dist/index.js` drops to ~849.9 KB.
- Optimizes `buildReviewContextPack` latency by combining `git diff`/`diff-tree --raw --numstat -z -M` and removing redundant `git` calls (~73% faster at p50).
- Moves `discoverSkillCatalog` outside the SQLite writer transaction in `claim_task`, prioritizes task-ID lines/headings in the `sync-board` excerpt, and allows spaces in handoff `git_paths` while still rejecting control characters and code declarations.

### Fixed
- Resets `supportsStructuredContent = false` on transport reconnect in `apps/cli/src/mcp/server.ts`.
- Removes 11 Biome `noNonNullAssertion` warnings and raises the `context-benchmark.test.ts` timeout to `60_000` ms for Windows CI stability.

## [0.17.0] - 2026-11-28

### Added
- **Bounded local epic run:** the `catenext epic run` command (preview/start/resume/pause/close/review/verify) with an `epic_runs` SQLite table (**schema v8**, kept in **v9**) that binds a worktree checkout to one open epic per repo.
- **Unified skill catalog with provenance:** `discoverSkillCatalog` unifies project skills (`.catenext/skills` + native) and, when allowed, global user-installed skills, without copying, modifying, or executing source files.
- **Compact reviewer context pack:** `review_context_pack` on reviewer claim/refresh (bound to `head_sha`, with a UTF-8 JSON byte limit) so review delegation saves tokens without loading the full board.
- **Versioned epic summary + reversible local archive:** an `epics.summary_json` column and `archived_at` on epics/tasks (**schema v9**) with a reversible local archive/restore flow.

### Fixed
- Windows `assertRunCheckout`: normalizes worktree paths via `git rev-parse --show-toplevel` and hardens porcelain/path keys (including `\\?\` forms, slashes, and short vs long names) so epic run claims do not fail with false negatives on Git-for-Windows.

## [0.16.0] - 2026-11-27

### Added
- **Token-saving subagent delegation (1-shot claim):**
  - On MCP `claim_task`, send `task_id`, `agent_alias` for persona-owned tasks, and `worktree` (`session_id`, `branch`) when required, for example in a monorepo. Add `include_context: true` to request an optional `context_pack` (`epic_summary`, `sync_board_excerpt`, `skills_hint`, `graph_slice`); `compact: true` condenses dependency handoffs. The 4,096-byte UTF-8 JSON limit applies only to `context_pack`; optional context trimmed to fit this limit is marked `truncated: true`.
  - `graph_slice` can include `symbol_locations` (max 3 1-based starting line numbers per file) when the index and file metadata support it and it still fits within the context limit. These locations are not returned by `graph_neighbors`.
  - `create_tasks` and `update_task` accept structured scope metadata (`scope_files`, `verify_command`, `doc_refs`); `claim_task` returns them on the `task` object when stored. An idempotent **SQLite schema v7** migration adds `scope_files_json`, `verify_command`, and `doc_refs_json` to the `tasks` table.
  - `session_brief.hints` (max 6 short hints) warn when the code graph index is stale or file overlap between worktrees is detected.
- **Code Graph v2:**
  - Upgrading to the v2 graph parser refreshes the project index, including `* (<spec>)` symbol labels and `reexport` deduplication for wildcard barrels `export * from "<spec>"`.
  - Resolution of `tsconfig.json` `references[]` (max depth 8, max 64 configs, staying within the `realRoot` boundary).
  - A `prefix` filter on `graph_summary` (and a `prefix=` scope note in `renderArchitectureMarkdown`).
  - Batching for `graph_neighbors` via `paths[]` (1–5 files at once) and an `include_symbols` option (`files[]` with up to 12 symbols per file).
  - A fast path for `catenext index --summary` / `--impact` that skips re-indexing when the index is still fresh (`--force` to force a rebuild), plus explicit validation that rejects `--impact --depth > 3`.
- **Worktree hygiene:** `catenext worktree status [--json]` (`apps/cli/src/worktree-status.ts`) detects commit-ahead files relative to the base branch (`ahead_count`, `ahead_files` max 50) and combines them with dirty files when computing `overlaps` across worktrees.

### Changed
- The worker stub (`apps/cli/src/subagents.ts`) uses the direct-claim flow when `TASK_ID` is present in the brief (`compact: true`, `include_context: true`), and the orchestrator brief template is condensed to `TASK_ID` / `WORKTREE` / `GOAL` / `FILES` / `CONTRACTS` / `VERIFY` / `CONSTRAINTS` / `DONE WHEN`.
- MCP catalog descriptions (`apps/cli/src/mcp/catalog.ts`) for `claim_task`, `graph_neighbors`, and `graph_summary` are aligned with the new features.

## [0.15.0] - 2026-11-27

### Added
- Monorepo and `tsconfig.json` import resolution in `apps/cli/src/db/graph-index.ts`: reads `pnpm-workspace.yaml`, `package.json` (`workspaces`, `exports`, `main`, `module`, `types`, including mapping `dist/`/`build/`/`out/`/`lib/` and `.d.ts` back to `src/`), and `tsconfig.json` (`baseUrl`, `paths`, `extends` with safe JSONC comment stripping) within a strict `realRoot` boundary + symlink guard.
- Barrel re-export extraction (`export * from`, `export type * from`, `export * as <ns> from`, `export { ... } from`) as symbols and `reexport` edges, so barrel `index.ts` files no longer report `0` symbols or break dependency edges.
- A bounded index freshness checker `checkGraphFreshness` (max 100 files via `lstat`/`realpath`/`mtime_ms` without reading file contents; 64 directories / 256 entries when not yet indexed) that adds optional `stale` and `stale_reason` hints (`not_indexed`, `missing_files`, `modified_files`) to `graph_summary`, `graph_impact`, `graph_neighbors`, and `symbol_search`.
- The read-only MCP tool `graph_impact` (`depth` 1–3, default `2`; `limit` 1–40, default `20`; `include_tests` default `false`) to trace transitive reverse dependents before a refactor (the catalog is now **29** default tools; **33** with `--allow-crud`), with the CLI `catenext index --impact <path> [--depth <n>] [--limit <n>] [--include-tests] [--json]`.
- The read-only command `catenext worktree status [--json]` (`apps/cli/src/worktree-status.ts`) to inspect the branch, dirty file count (`dirty_count`), the `modified_files` list (max 50), active SQLite lease enrichment, and `OVERLAP` warnings for files changed concurrently in several worktrees.

### Changed
- `graph_summary` token optimization (`packages/shared/src/brief.ts`, `apps/cli/src/db/graph-summary.ts`): raises the `depth` limit from `3` to `5` (default `2`) for finer monorepo grouping and filters test files (`include_tests: false` by default) so they do not inflate production hubs and Mermaid diagrams; the `catenext index --summary` CLI supports `--include-tests`.
- Documentation alignment of `README.md`, `apps/cli/README.md`, `apps/cli/mirror/README.md`, `docs/blueprint.md`, and `docs/STATUS.md`.

### Fixed
- Builds the `google_api_key` test fixture in `apps/cli/src/scrubber.test.ts` dynamically so it still tests redaction without triggering GitHub Secret Scanning / Push Protection false positives.
- Normalizes missing/prunable worktree paths in `apps/cli/src/worktree-status.ts` on Windows and adds a `20_000` ms timeout to the multi-process test in `apps/cli/src/local-service.test.ts`.
- Adds `paths-ignore` for documentation/license changes in `.github/workflows/ci.yml` and `apps/cli/mirror/.github/workflows/ci.yml`.

## [0.14.1] - 2026-11-27

### Fixed
- Replaces the `<script>` tag regex in `extractSfcScriptBlocks` (`apps/cli/src/db/graph-index.ts`) with a linear character/index scanner (`findTagClose`, `isAllowedScriptType`) to close the CodeQL `js/bad-tag-filter` alert, handling closing-tag variants (`</script >`, `</SCRIPT ...>`), quoted `>` in attributes, and tag name boundaries (`<scripture>`).

## [0.14.0] - 2026-11-27

### Added
- Polyglot code graph and FTS5 search: support for `.php` (`use` resolution via `composer.json` PSR-4 `autoload`/`autoload-dev` within the `realRoot` boundary), `.vue`/`.svelte` (`<script>` block extraction with line offsets), `.java`/`.kt` symbol extraction, and local import resolution for Go (`go.mod`), Rust (`mod`, `crate::`, `super::`, `self::`), and local/relative Python, without creating false edges to the stdlib or external dependencies.
- FTS5 `TEXT_EXT` extensions in `code-search.ts`: `.php`, `.vue`, `.svelte`, `.astro`, `.graphql`, and `.proto`.
- Token-saving architecture map: the read-only MCP tool `graph_summary` (`depth`, `max_hubs`, `include_mermaid`) in the `orchestrator` and `worker` catalogs (28 default tools in total; 32 with `--allow-crud`), plus the `catenext index --summary`, `--write-doc [slug]` (default `architecture`, `kind: "architecture"`), `--depth <n>`, `--max-hubs <n>`, and `--json` flags.
- An isolated bundle smoke check (`--version`, `init`, and `mcp` JSON-RPC `initialize`) in `apps/cli/mirror/.github/workflows/ci.yml`.

### Changed
- Standalone SQLite handles in `code-search.ts`, `graph-index.ts`, and `graph-summary.ts` close via `checkpointWalAndClose` to prevent leftover `-wal`/`-shm` files, and Markdown table cells (`|`, backtick, CR/LF) are sanitized in `renderArchitectureMarkdown`.
- Documentation alignment of `README.md`, `apps/cli/README.md`, `apps/cli/mirror/README.md`, `docs/blueprint.md`, and `docs/STATUS.md`.

## [0.13.0] - 2026-11-27

### Added
- SQLite schema v6 (`code_search_files` + `code_search_fts` FTS5 `unicode61` with a `LIKE` fallback via `SAVEPOINT`) replaces the `.catenext/cache/*.json` JSON cache (safe pruning that keeps `cli-session-id`).
- A shared `.gitignore`-aware `workspace-walk` for graph indexing and code search (root + nested `.gitignore`, extra skip dirs, a 256 KiB per-file limit, and `lstat`/`realpath` guards against symlink loops).
- `catenext backup <out>` (`VACUUM INTO`, atomic rename, `0o600` permissions, `--force` guard) and `catenext restore <file>` (regular non-symlink file validation, SQLite header, `integrity_check`, Catenext table verification, and a backup copy before the `--force` swap).
- Cross-platform CI (`Linux ARM64`, `macOS`, `Windows`) and a CLI bundle smoke check (`.github/scripts/smoke-cli-bundle.mjs` + LF `.gitattributes`).

### Changed
- SQLite WAL lifecycle: `PRAGMA wal_checkpoint(TRUNCATE)` in the CLI `postAction` (except `doctor`/`watch`/`mcp`/`config`/`verify`) and on MCP shutdown (`beforeExit`/`SIGINT`/`SIGTERM`).
- Security and MCP stdio: extended `scrubber.ts` redaction patterns (`url_password` + provider tokens while preserving PR links, commit SHAs, UUIDs), a 1 MiB stdio frame limit (`STDIO_DEFAULT_MAX_LINE_SIZE`) with `StdioBufferError` + JSON-RPC `-32600` recovery, and removal of the obsolete `apps/cli/AGENTS.md`.
- **Master Prompt** upgrade in `apps/cli/mirror/README.md` plus alignment of `README.md` and `apps/cli/README.md`.

## [0.12.0] - 2026-11-27

Single release of Epic A (DX onboarding) + Epic B (document lifecycle) + Epic C (persona/skill CRUD).

### Added
- `catenext init --dry-run`: previews the SQLite persona seed and the agent stub plan through the same helper as apply, without writing config, state, or stub files.
- `catenext doctor` and `catenext verify`: a read-only inventory of onboarding artifacts (`CATENEXT.md`, the `AGENTS.md` block, platform entry pointers, agent stubs) plus numbered fix tips (`sync --force`, `verify`, …); also reports invalid skills and missing persona stubs.
- First-class VS Code support: `.vscode/CATENEXT.md`, `.github/agents` stubs (Copilot-native), a **Quick start** row in the README; `init`/`sync` no longer treat `vscode` as MCP-only.
- SQLite schema v5: a `documents.archived_at` column for soft-archiving project documents (idempotent migration; old rows stay active).
- MCP `archive_document` / `restore_document`; an optional `include_archived` filter on `get_project_context` and `search_context` (archived items hidden by default).
- CLI `catenext doc archive|restore`, `doc list --include-archived`, and `doc get --outline` / `--section`, wired to the same MCP reads.
- The `docs-hygiene` repo skill: real archive/restore, audits via `get_project_context` + `include_archived`, and guidance for splitting long documents.
- `catenext persona remove` (CLI + MCP) with an active-lease / workspace-root-owner guard; IDE stub regeneration after `persona set|remove` (`--no-sync` / `--platform`).
- CLI `catenext skill list|create|set|remove` (+ `load`) for Markdown skills in `.catenext/skills/`.

### Changed
- `init` interview: platform recommendations follow the detected platform; the persona seed defaults to **`matched`**; platform entry pointers are planned only through `planInit` (a single planning path).
- Documentation: the short master prompt paste is aligned with `renderMasterPrompt` / `CATENEXT.md`; locale tips (`session_prefs.locale`) in the mirror README and a VS Code platform row in the platform guide.
- The default document index (`doc list`, MCP context, search) excludes archived slugs; `save_document` preserves `archived_at`.
- Mirror README: the **Quick start** row and the **Documents and skills** section explain outlines, sections, archive/restore, persona/skill CRUD, template import filters, and the CLI ↔ MCP tool command mapping.

## [0.11.1] - 2026-11-27

### Changed
- Public documentation (mirror README): **Quick start**, a starter prompt guide for humans, an agent flow diagram, and documentation for `template export|import` and `catenext watch`.
- Internal CLI README: a `catenext watch` example.

## [0.11.0] - 2026-11-27

### Added
- `catenext template export` / `catenext template import` for persona + repo skill bundles (JSON `catenext.persona-skills` v1) with secret scrubbing; `--dry-run`, `--personas-only`, `--skills-only` options.
- More native IDE agent stubs: Cursor (`model: inherit`), Antigravity (`.agents/agents` + subagent flag), Codex (`.codex/agents/*.toml`), and an enriched Claude Code entry pointer.
- `catenext watch` (`--interval`, `--once`, `--epic`, `--json`): a terminal summary of the board, active leases/worktrees, pending approvals, and recent `task_events` via read-only SQLite polling without locking the writer.

## [0.10.0] - 2026-11-27

### Added
- Managed worktrees: `claim --create-worktree` / `--worktree`, `worktree list`, and `worktree prune` (preview by default; `--apply` only removes eligible managed checkouts — not primary/active/dirty/unmanaged ones — and does not delete branches).
- `catenext doctor` (read-only; `--fix` only applies safe state file mode/permission fixes; never prunes worktrees).
- Stable Node launcher: `init`/`sync` pick ServBay/nvm `current` or `node` on PATH instead of the versioned `process.execPath`; override with `--mcp-command`.
- MCP planning CRUD (`update_task`, `update_epic`, `set_dependencies`, `cancel_task`) is hidden/rejected unless the process is launched with an explicit `--allow-crud` (the worker role is still rejected); approval stays CLI-human-only.
- SQLite schema v4: task `position` persistence and project-namespaced persona ID resolution.

### Changed
- Doctor uses the Git worktree registration inventory (not the full lifecycle inventory) so it stays read-only and independent of SQLite availability.

## [0.9.0] - 2026-11-27

### Added
- Optional MCP catalog filtering via `catenext mcp --role <orchestrator|worker>`; without the flag, all tools remain available.
- `get_document` can return a Markdown heading outline (`outline_only`) or a single section (`section`). `claim_task` with `compact: true` returns a summary of dependency handoffs; full handoffs remain the default and can be read through `get_project_context` with an active lease.
- `catenext log` supports `--event`, `--actor`, and `--since` filters, and `--format table|json|csv` output. The `--json` option is still available.

### Changed
- A more compact MCP `tools/list` catalog: shorter descriptions and less repeated JSON Schema metadata, without loosening input validation.
- The MCP server uses a lightweight internal stdio implementation. The CLI package is bundled with no runtime npm dependencies.
- MCP policy consistently rejects `approve_plan` and `approve`, and directs users to `catenext task approve` and `catenext review approve` in the CLI.
- Stricter repo skill validation: the index reports duplicate names or invalid skills, and reads and writes check paths, skill content, and signs of secrets.

## [0.8.0] - 2026-11-27

### Added
- Local Task & Epic CRUD: `catenext epic update`, `catenext task update` (`--title`, `--prompt`, `--persona`, `--role`, `--repo`, `--clear-stale`), `catenext task cancel`, and `catenext task deps`, with dependency validation, DAG cycle detection, and `task_events` audit events.
- Ready-made epic templates (`EPIC_TEMPLATES`: `fitur-login`, `crud-api`) via `catenext epic templates` and `catenext epic create --template <id>`, plus inline task creation via flags on `catenext task create` (`--title`, `--prompt`, `--persona`, `--role`, `--repo`, `--depends-on`, `--requires-approval`).
- Optional exposure of `session_prefs.locale` in the MCP `session_brief` and `get_project_context` responses.
- A `--force` flag on `catenext sync` to force updates of the MCP entry, the `AGENTS.md` block, `CATENEXT.md`, platform pointers, and agent stubs.
- Dedicated unit test suites for `verify.ts`, `interview.ts`, `planning.ts`, and `agents/entry-pointers.ts`, plus new test coverage for CRUD, `sync --force`, `planRemove`, `SUBAGENT_DIRS`, and multi-Git PR URL validation.

### Changed
- `planRemove` now cleans stubs on all selected platforms along with `CATENEXT.md` and `PLATFORM_ENTRY_FILES`; `planSync` uses a `Set` comparison for platform changes; and `SUBAGENT_DIRS` for `codex`/`vscode` no longer falls back to `.claude/agents`.
- `PullRequestUrlSchema` is generalized for GitHub, GitLab (`/merge_requests/`, `/-/merge_requests/`), Bitbucket (`/pull-requests/`), and Gitea (`/pulls/`), and `PullRequestRefSchema.url` becomes optional to support local reviews without a PR URL.

## [0.7.0] - 2026-11-27

### Added
- The MCP tool `search_code` with contextual code snippets (`context_lines`), plus `workspace_roots` support in `catenext index` and a Node.js fallback when `rg` is unavailable.
- Worktree metadata on leases (`worktree.session`, `worktree.branch`, `worktree.base_branch`, `integrated_commit`), automatic cleanup of expired leases, and a dirty tree warning on handoff.
- SQLite `WAL` mode, `busy_timeout = 5000`, `foreign_keys = ON`, `0o600` file permissions (`.sqlite`, `-wal`, `-shm`), stale lock recovery based on PID + timestamp + symlink/hardlink checks, a read-only read path without `.lock`, partial diff writes (`saveProjectDiff`), and idempotent schema migrations (`v1 -> v2 -> v3`).
- A `task_events` audit table in SQLite recording `claim`, `release`, `block`, `handoff`, `manage_task`, `review_pull_request`, and `lease_expired`, with the CLI command `catenext log [task_id] [-n/--limit] [--json]`.
- The CLI subcommand `catenext permission` (`list`, `set`, `grant`, `revoke`) to manage the local permission matrix, plus a `0o600` SQLite file mode check in `catenext verify` on POSIX.

### Changed
- Code graph fixes: `.js`/`.ts`/`.tsx`/`.jsx` and `index.*` extension resolution, accurate `graph_neighbors` depth=2, incremental re-indexing based on mtime/hash, and multi-language symbol extraction (TS/JS, Python, Go, Rust).
- `scrubber.ts`: redacts secret values in quoted JSON/object keys (`"api_key": "..."`, `'token': '...'`) without breaking valid JSON or double-redacting; unifies `SCRUB_TOOL_FIELDS` and `DEFAULT_SCRUB_SKIP_KEYS` (including `path` and `query`) across the MCP server and `LocalService`.
- Permission matrix enforcement on `upsert_persona` and agent-driven settings, plus `manage_roots add` validation so it only accepts real non-symlink directories.

## [0.6.2] - 2026-11-27

### Added
- README: an **Updating Catenext** section (CLI upgrade + `sync --force` + IDE restart).

### Changed
- Public mirror README: Catenext logo/wordmark + npm badge in the header.
- Master prompt / orchestrator rules: if research, fetch, browser, or other access
  is unavailable, ask the user for permission/help (`ACCESS NEEDED`) — do not invent results.
- Explicit rule: **never publish** credentials or critical secrets
  (handoffs, docs, git, PRs, issues) — a path is enough; the scrubber remains best-effort.
- Master prompt cheat sheet: a CLI upgrade line.

## [0.6.1] - 2026-11-27

### Changed
- Default persona seed **`matched`**: only subagents that match the stack/repo
  (e.g. React → `fe`+`reviewer`; Go API → `be`+`reviewer`). Other roles (`tester`,
  `security`, `scribe`, …) are added later via `catenext persona set` + `sync`.
- `init` / `interview_setup` interview: options `matched` (recommended), `minimal`, `all`, `none`.
- Android stack detection (`build.gradle`, `AndroidManifest.xml`, …).

## [0.6.0] - 2026-11-27

### Added
- Default SQLite state `.catenext/catenext.sqlite` (one-time migration from `state.json` → `*.bak`).
- `catenext init` interview (TTY) + `--yes`; persona seed `be`/`fe`/`tester`/`android`/`security`/`reviewer`/`scribe`.
- MCP/CLI: `interview_setup`, `session_brief` / `catenext brief`, `manage_roots` / `catenext root`, `graph_neighbors`, `symbol_search`, `catenext index`.
- English multi-platform agent stubs (Claude/Cursor/Antigravity/OpenCode) + orchestrator stubs; stack in agent context.
- Root `CATENEXT.md` master prompt for new sessions; platform entry files (`CLAUDE.md`, `.cursor/CATENEXT.md`, …) redirect there, then to `AGENTS.md`.
- `session_brief.pending_approvals` with approve/revise/next options for human chat gates.
- An initial README Master Prompt for cold-start chats (copy-paste), including **Bootstrap (install/init)**.
- Parallel subagents require separate worktrees; the orchestrator monitors all worktrees, integrates, then asks the human: PR | merge | revise | next.
- Kickoff brainstorm + `sync-board` / `cross-agent-sync` skill; a `scribe` persona + `docs-hygiene` skill for tidying documents.

### Changed
- CLI and stdio MCP share local task, handoff, persona, and document state in SQLite.
- Compact MCP JSON (no pretty-print); board titles/blockers truncated unless `verbose`.
- `init`, `sync`, `verify`, and `remove` accept `--platform` for MCP setup.
- `approve` / `approve_plan` only through the human CLI; the agent MCP path is rejected.
- Task/review lease tokens are hashed (`sha256.…`) in state; callers still use the plaintext token.
- Public mirror README (`catenext-cli`): local SQLite guide, the `CATENEXT.md` master prompt,
  parallel worktrees, human approval; removes the Cloud/login/dashboard flow.
- Master prompt (`renderMasterPrompt` / README): a Bootstrap section so agents can `npm install -g catenext`
  + `init`/`verify` from chat before orchestration.

### Removed
- Web dashboard, Cloud API, browser login, premium quotas, and deployment configuration.
- Existing cloud data is not migrated automatically.
- Default JSON `state.json` as the canonical store (legacy migration only).

## [0.5.0] - 2026-11-26

### Added
- Semantic search: an embedding cache (`embedding_cache`) + project index
  (`embedding_index`), the MCP tool `search_context`, `POST /api/v1/agent/search`, a Web **Search** page,
  CLI `catenext search`, and a local code index in `.catenext/cache/code-embeddings/`.
- Optional rerank (`CATENEXT_RERANK_API_KEY`); without a key → degraded (cosine only).
- `search_queries_per_day` and `indexed_chars` quotas.
- Docs `/docs/search`. API migration `0009_embedding_search.sql`.

## [0.4.0] - 2026-11-26

### Added
- Projects: `layout` `monorepo` | `polyrepo` (default). Monorepo: `claim_task` / `catenext claim`
  require a worktree (`worktree_required`). Polyrepo: worktrees stay optional. Set in the Web app
  (project settings), not autodetected.
- `complete_handoff` / `catenext done` require `pull_request` (`--pr` + `--base`); status stays
  `NEEDS_REVIEW` until a human approves/merges the PR. No extra ship status before commit.
- Web: a **Copy orchestrator prompt** button per task (a delegation prompt for the subagent, including
  worktree/PR for monorepos).
- Web: a product documentation page `/docs` (concepts, quick start, orchestrator and subagents, multi-repo,
  revisions, project documents, PR review, command list, data, quotas, and troubleshooting), linked
  from the landing header and footer. The public page header/footer/fonts moved to
  `components/site/chrome.tsx`.
- API migration `0008_project_layout.sql`.

### Changed
- CLI: `catenext doc save` uses `--expected-version` (not `--version`, which clashes with the CLI version flag).
- Kanban: an **Awaiting PR review** column; DONE from NEEDS_REVIEW goes through the PR panel, not an Approve drag.
- MCP/CLI/subagent: aligned claim/handoff instructions (committing on the branch is fine; hand off via PR).
- Public mirror README `catenext-cli`: master prompt flow, orchestrator and personas, multi-repo,
  revisions, project documents, CLI ↔ MCP command table, data sent, and troubleshooting.

## [0.3.0] - 2026-11-25

### Added
- Orchestrator: the session's main agent becomes the orchestrator, and personas become subagents. `catenext init`
  writes orchestrator rules into the `AGENTS.md` block; the Web app shows the same **master prompt**
  after a project is created (the *Master prompt* button on the project page).
- MCP `manage_task` (CLI `catenext revise`, `catenext assign`): revision moves a
  NEEDS_REVIEW/DONE task to the Revision column without creating a new task, optionally changing the persona;
  `assign` sets the persona/role of a task that has not been started.
- Multi-repo: project personas own repos (`repos`, CLI `catenext persona set --repo be`); tasks
  without a `target_repo` are routed to the persona's repo; claims from another repo's checkout are rejected
  (`persona_repo_mismatch`). MCP `get_project_board` (CLI `catenext board`) shows a cross-repo board
  for the orchestrator.
- Project documents in the Cloud (blueprint, ERD, architecture, API contracts, decisions): MCP
  `get_document`/`save_document` (CLI `catenext doc list|get|save`) with `expected_version`
  so other sessions do not overwrite them; a *Documents* tab in the Web app. `get_project_context` carries
  `project_repos` and the document index.
- Per-feature Free quotas: 2 documents (max 5,000 characters), 2 repos per project, 5 revisions per month,
  1 task in progress at a time. Pro/Team are relaxed.

### Changed
- `upsert_persona` / `catenext persona set` without rules now keeps the existing rules; new project
  personas inherit the rules of the master (workspace) persona with the same alias. Send `rules: []` to
  clear them.
- Claude Code subagents (`catenext sync`) include the repos they own and the subagent boundaries.
- Web: the `/` landing page states the literal value proposition (task orchestration across AI coding agents), the
  Catenext brand in the hero, a problem→solution section, tidied features, Bricolage/Figtree typography only on the
  landing page (the dashboard keeps the system stack), and aligned SEO metadata.

## [0.2.0] - 2026-11-25

### Added
- CLI and MCP: queueing, claiming, decisions, and GitHub PR merge checks. A handoff through a PR holds
  downstream tasks until the merge is verified and approval at the exact SHA is met.
- `catenext claim --worktree` uses session leases and branch reservations so independent tasks
  can run in parallel in one repo. `catenext release` releases a lease for another session.
- `catenext skill load --revision <sha>` and MCP `load_skill` read the same skill version from Git.
  The shared index is published via `sync` from the updated origin default branch.
- Dashboard: a Pull request tab, implementation progress up to merge, and per-commit approval.
- A responsible persona per task (`persona_id`). The task role follows the persona; when only one
  persona matches the role, it is assigned automatically. Chosen in the new task form and the task
  drawer, shown as a badge on the card.
- Agents: `get_ready_tasks`/`claim_task` with `agent_alias` only take tasks owned by that persona
  (claiming another persona's task is rejected with 403); `claim_task` returns the persona rules; `create_tasks`
  accepts `persona` (alias). CLI: `catenext next --as <alias>` and `catenext claim <id> --as <alias>`.
- `catenext sync` creates a Claude Code subagent per persona in `.claude/agents/<alias>.md`, so
  the orchestrator only needs to call the persona (e.g. "adel, kerjakan", i.e. "adel, work on it"). `catenext remove` cleans them up too.
- Web: a public landing page at `/` (previously a redirect to `/projects`): hero, how it works, features,
  quick start with CLI commands, pricing from `PLAN_LIMITS`, and a footer linking to the CLI mirror + npm.
  The header shows "Open dashboard" when logged in. The dashboard stays at `/projects`.
- Web: SEO metadata for the landing page (title, description, OpenGraph, Twitter) with `metadataBase`
  from `PUBLIC_URL`; `app/robots.ts` and `app/sitemap.ts` (allow `/`, `/login`, `/signup`;
  block the dashboard and `/api`).
- Dashboard: rename a project (pencil icon next to the title), and edit and delete epics from the epic
  card. Deleting an epic asks for confirmation and states how many tasks will be deleted with it.
- API: `DELETE /epics/:id` refuses (409 `epic_in_progress`) when a task in that epic is being
  worked on by an agent, the same as deleting a task.

### Fixed
- API: `PATCH /projects/:id` and `PATCH /personas/:id` no longer clear `detected_stack` /
  `rules` that were not sent (the update schema from Zod 4 `.partial()` still filled default values).
- Release CLI workflow: typecheck/test run through turbo so `@catenext/shared` is built first;
  the monorepo root is renamed `catenext-monorepo` so `--filter catenext` does not also run the root.
- `scripts/build-cli-mirror.mjs` copies files with plain read/write instead of `fs.cpSync`, which failed
  with EACCES in the self-hosted runner workspace.
- CI and Release CLI use `shell: bash` (in the container, the default `sh` failed with "Bad substitution"
  on `${GITHUB_SHA::7}` when pushing to the mirror).

### Changed
- Web: the Plans & quotas page (`/upgrade`) now shows handoff retention for each plan;
  plan pricing and feature labels moved to `apps/web/lib/plans.ts` and are shared with the landing page.
- CI and Release CLI in the `catenext` repo run on a self-hosted runner (`docs/runner.md`);
  jobs run in a `node:22-bookworm` container (Postgres via the service name, the pnpm store in a local Docker volume without the GitHub cache). npm publishing stays on a GitHub runner for provenance.

## [0.1.2] - 2026-11-25

### Fixed
- `npx catenext init` now writes the MCP entry `npx -y catenext mcp`. In 0.1.1 the entry pointed to
  a script in the `~/.npm/_npx/...` cache that could be deleted at any time, stopping the MCP server.
  Reinstall with `npx -y catenext@latest sync --fix` or rerun `init`.

### Changed
- CLI README: per-repo installation flow without a global install.

## [0.1.1] - 2026-11-25

### Fixed
- The CLI now connects to the official server `https://catenext.mapan.digital` by default. In 0.1.0
  the default was `http://localhost:8787`, so `catenext login` needed `--api-url`.
  A local server can still be used via `--api-url http://localhost:8787` or `CATENEXT_API_URL`.

### Added
- `CHANGELOG.md` and `docs/STATUS.md`; a CLI release fails if its version is not recorded in the changelog.
- The npm package includes `CHANGELOG.md`.

## [0.1.0] - 2026-11-25

First public release. Web + API live at https://catenext.mapan.digital (Free plan; Pro/Team
are built but locked, "Coming soon").

### Added
- **CLI `catenext`**: browser `login` (device flow, API key sent encrypted with X25519 +
  AES-GCM, `--with-key`/`--no-browser` options), `init` (MCP configuration for Claude Code, Cursor,
  OpenCode + `AGENTS.md` block), `verify`, `sync` (`--dry-run`/`--fix`), `remove`,
  epic/task/persona commands, and a no-MCP fallback: `next`, `claim`, `done`, `block`.
- **MCP server (stdio)**: project context and upstream handoffs, fetch/claim/complete tasks, epic
  → task planning, personas, `load_skill` and `save_repo_skill` (repo skills in `.catenext/skills/`).
- **API** (Hono + Better-Auth + Drizzle, Postgres with per-workspace RLS): projects, epics, tasks
  with dependencies (`is_ready`, `blocked_by`), handoffs, personas, API keys, activity with agent
  names, SSE.
- **Free plan quotas** (1 project, 1 active epic, 25 tasks/month, 500 write calls, 5,000 reads,
  60 req/minute, 14-day retention) with 402/429 and a ≥80% warning header.
- **Web**: project dashboard, 6-step onboarding, 2 epic templates (login feature, CRUD API), quota
  card, plans page, Security & Access, and a `/device` approval page for CLI login.
- **Deploy**: Docker Compose + Caddy, VPS scripts, random `.env`, daily encrypted backups, restore,
  update; a runbook for a shared VPS behind nginx.
- **npm release** via the public mirror `TenkuryuCode/catenext-cli` with SLSA provenance.

### Notes
- The 0.1.0 default API URL is still `http://localhost:8787` (fixed in 0.1.1).
