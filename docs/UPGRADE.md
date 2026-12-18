# Upgrading Catenext

How to upgrade Catenext safely, without losing tasks, documents, or your workflow, and what changed in each version.

- [Quick upgrade checklist](#quick-upgrade-checklist)
- [1.0.x → 1.1.0](#10x--110)
- [1.0.0 → 1.0.1](#100--101)
- [0.27.0 → 1.0.0](#0270--100)
- [0.26.6 → 0.27.0](#0266--0270)
- [Older versions (0.23 – 0.26)](#older-versions-023--026)
- [Verifying the upgrade](#verifying-the-upgrade)
- [Upgrade troubleshooting](#upgrade-troubleshooting)

---

## Quick upgrade checklist

Run these steps in order:

```bash
# 1. In EACH initialized project, back up the database with the version you have now
cd ~/code/your-project
catenext backup ./catenext-backup.sqlite

# 2. Update the global CLI
npm install -g catenext@latest
catenext --version

# 3. In EACH project, refresh MCP config, instructions, and agent stubs
#    (replace claude-code with your platform ID: cursor, codex, opencode, antigravity, vscode)
catenext sync --platform claude-code --fix --yes

# 4. Check the project
catenext verify --platform claude-code
catenext doctor
```

5. **Restart your AI app completely** (quit and reopen) so it starts the new MCP server.

An upgrade never deletes `.catenext/catenext.sqlite` (epics, tasks, handoffs, docs, skills, audit log), but it can migrate it to a newer schema that older versions refuse. Keep the backup from step 1 until everyone who shares the project has upgraded. To roll back, reinstall the old version and run `catenext restore ./catenext-backup.sqlite --force`; changes made after the backup are lost.

---

## 1.0.x → 1.1.0

No database migration (schema stays 17) and no breaking config change. Run `catenext sync --platform <id> --fix --yes`, then start a fresh chat session.

| Area | What changed | What to do |
| --- | --- | --- |
| **Version-upgrade auto-refresh** | `catenext sync` and `catenext init` detect version changes before planning and automatically refresh all Catenext-managed artifacts across all 6 platforms (project blocks, `CATENEXT.md`, entry pointers, persona stubs, obsolete config keys, retired MCP servers, and existing managed global Antigravity stubs) while preserving unmanaged user files and honoring `--dry-run`. | Run `catenext sync --platform <id> --fix --yes` and restart your AI app. |
| **Claude Code `.env` deny rules** | Retires the broad `Read(**/.env.*)` rule and legacy prefix globs (`Read(**/.env.dev*)`, `Read(**/.env.test*)`, `Read(**/.env.staging*)`, `Read(**/.env.prod*)`, `Read(**/.env.secret*)`) into `CLAUDE_DENY_RULES_RETIRED`, replacing them with 30 explicit `Read` and `Grep` secret `.env` deny patterns so `.env.example`, `.env.sample`, `.env.template`, and `.env.dist` stay accessible. Because deny beats allow in Claude Code, unlisted `.env.<custom>` files remain readable unless added to `permissions.deny`. | `sync --fix` / `init` auto-prunes the retired rules. Add any custom `.env.<custom>` secret filenames to `permissions.deny`. |
| **Built-in skills & `scribe`** | Adds `orchestrator-playbook` and `config-reference` skills (6 total in `.catenext/skills/`, loaded on demand) and ensures the `scribe` (`docs`) persona. Existing skill files are not overwritten automatically. | Refresh older `.catenext/skills/` files (`config-reference.md`, `docs-hygiene.md`, `human-approval-flow.md`) if desired. |
| **Scope & indexing** | Raises `overrides.max_scope_files` to `1–30` (`<= 12–15` recommended). `catenext index` now indexes `.md`/`.mdx` headings and relative links, and `search_context` defaults to compact plain text including `"code"`. | Optional: adjust `overrides.max_scope_files` in `.catenext/config.yaml`. |
| **Post-`DONE` & security** | `review approve`, chat elicitation, and `catenext ui` approvals return `unlocked_task_ids` + `epic_completed`/`next_steps` and run best-effort auto-reindex (set `CATENEXT_NO_AUTO_REINDEX=1` to disable). Adds `SECURITY.md`, strict `Host` header validation in `catenext ui`, symlink/traversal checks in `loadBackup`, MCP `allowedTools` enforcement on resources/completions, and expanded secret scrubbing. | Nothing required; keep `catenext ui` bound to loopback. |

---

## 1.0.0 → 1.0.1

No database migration (schema stays 17) and no config change. Run `catenext sync --platform <id> --fix --yes` so persona stubs and agent instructions pick up the changes below.

| Area | What changed | What to do |
| --- | --- | --- |
| **Revision briefs** | `catenext task brief <id> --delta` prints a short follow-up for a subagent that still has the task open: revision number, your feedback, the base branch and commit, VERIFY, and the report format. The orchestrator uses it after `catenext revise` instead of resending the full brief. | Nothing; `sync` updates the orchestrator rules. |
| **Brief size** | `--max-bytes` now shortens sections by priority (extra constraints, then contracts, then graph hints) and never cuts the goal, files, VERIFY, or the execution rule. Empty sections are left out; `--json` lists what was shortened in `trimmed`. | Nothing. |
| **Polyrepo `WORKDIR`** | Tasks that target another workspace root get a `WORKDIR:` line (and a `workdir` JSON field), resolved by root label or folder name. Subagents run every command from there instead of chaining `cd`. | Check your roots with `catenext root list`. |
| **Persona stubs** | Stubs now tell subagents to inspect Git compact-first, run VERIFY before any full suite, work from `WORKDIR` without `cd`, and never run `git reset --hard`, `git clean`, forced checkouts, or file rewrites through `sed -i`, heredocs, or inline scripts. Implementers still commit their own work. | `sync --fix` rewrites the stubs. |
| **Host permissions advice** | The setup prompt suggests which commands to allow, ask about, or deny in your AI app. Catenext still writes no allow rules. | Optional: apply the advice in your app's settings. |
| **Antigravity** | Stubs rely only on the documented `tools` allowlist. `inheritMcp` and `disallowedTools` are no longer written; `verify` shows a fixable warning for old stubs. | Run `catenext sync --platform antigravity --fix --yes`. |
| **OpenCode 2** | `init`/`sync` check `opencode --version` once. On OpenCode 2 or later, stubs use the new `permissions` rules (`shell` allow, `edit` deny for read-only personas, `catenext_*` deny); otherwise the 1.x form stays. `CATENEXT_OPENCODE_VERSION` overrides the check. | After upgrading OpenCode itself, run `catenext sync --platform opencode --yes`. |

---

## 0.27.0 → 1.0.0

1.0.0 is the first stable release and a major version: **only the orchestrator calls Catenext**, and persona subagents execute the brief it sends.

**Before you upgrade:**

- **Back up first** (`catenext backup <file>`). The schema stays 17, so a 0.27.0 database opens without migration.
- **Run `catenext sync --platform <id> --fix --yes`, then `catenext verify --platform <id>`.** This removes the `catenext-worker` MCP server and the old `epic run` deny rule, and rewrites persona stubs. Until then, `verify`/`doctor` flag the old server as `mcp.claude.worker`.
- **Worktrees from older versions stay.** Check `git worktree list` and remove leftovers yourself. Tasks left `IN_PROGRESS` by a dead session go back to the queue with `catenext task reset <id>`.
- **Old skill files** `.catenext/skills/quick-start.md` and `cross-agent-sync.md` are no longer installed but not deleted; remove them if unused.

| Area | What changed | Impact |
| --- | --- | --- |
| **Delegation** | The orchestrator runs `catenext task start <id>`, sends `catenext task brief <id>` verbatim, and records the REPORT with `catenext task record <id> --commit <sha> --branch <b> --verify "<cmd: output>"` (plus `task block` and `task reset`). | **Breaking.** Agent instructions change; run `sync --fix`. |
| **Worker flow removed** | `next`, `claim`, `run`, `done`, `release`, leases, MCP `claim_task`/`complete_handoff`/`report_blocker`/`release_task`/`get_ready_tasks`, and the `worker`/`reviewer` MCP roles are gone. | **Breaking.** Subagents never call Catenext. |
| **Isolation** | The worktree manager, isolation modes, epic integration branches, `epic run`, `review claim`, `review test-scoped`, and `brief --test-scoped` are gone. Isolation belongs to your app. | **Breaking.** Existing worktrees stay until you remove them. |
| **MCP** | One `catenext` server (`--role orchestrator` only): 29 tools, 33 with `--allow-crud`. | `sync` removes `catenext-worker`. |
| **Persona stubs** | Claude Code stubs use a `tools:` allowlist without Catenext tools. Every stub carries the same per-role template (context and scan, role decisions, verify gate with at most 2 retries) and fits in 550 tokens. | Refreshed by `sync --fix`; customize with `catenext persona set`. |
| **Per-app permissions** | Read-only specialists can run VERIFY but not edit on OpenCode, Antigravity, and VS Code; OpenCode and Antigravity specialists no longer see Catenext tools; the OpenCode orchestrator asks before `catenext * approve *`; VS Code agents use the current built-in tool names. | Refreshed by `sync --fix`. |
| **Config cleanup** | `isolation`, `lease`, `project_context.isolation`, and `mcp.modules.worktree` are ignored (old configs stay valid). `sync --fix` removes them and keeps your comments; plain `sync` lists them as fixable. `init` no longer asks about isolation, and `--reconfigure isolation` is gone. | Run `catenext sync --fix`. |

---

## 0.26.6 → 0.27.0

**Before you upgrade:** the first 0.27.0 command that **writes** to the project database migrates it to schema 17 and says so once; 0.26.x then refuses it with `unsupported_schema`. Reads and previews (`--dry-run`, `brief`, `board`, `verify`, `doctor`, `backup`) do not migrate. Back up first and upgrade the whole team together.

| Area | What changed | Impact |
| --- | --- | --- |
| **`catenext run`** | Ran a task's checks (scope, lint, build, `verify_command`) with a short PASS/FAIL report and logs in `.catenext/runs/`. **Removed again in 1.0.0.** | Historical. |
| **User-owned `CLAUDE.md`** | `init`/`sync` add a small managed block to your own `CLAUDE.md` instead of skipping or replacing it; `remove` takes out only the block. | A teammate still on 0.26.6 must not run `sync --force`: it replaces the file (the old copy is kept in `.catenext/backups/<id>`; restore with `catenext restore <id>`). |
| **`sync` crash** | Fixed `EEXIST` when `CATENEXT.md` was written by another version. | Upgrade and run `catenext sync`. |
| **Workspace roots** | Stored as absolute paths. | After moving or copying a project, check `catenext root list`. |
| **SQLite schema 17** | Adds run tables (no longer written since 1.0.0). | **One-way migration:** back up first. |

---

## Older versions (0.23 – 0.26)

Upgrading from any of these straight to the latest version is supported: back up, install, `sync --fix`, verify. Features listed here that 1.0.0 removed (leases, worktree isolation, worker roles) are marked.

| Version | Main changes | What it means today |
| --- | --- | --- |
| **0.26.5** | MCP `roots/list` support and `--root auto`; optional `mcp:` config block (`profile`, `root_strategy`, `modules`, `include_tools`/`exclude_tools`, `compact`); custom prompts in `.catenext/prompts/`; `start --preset solo\|team\|strict`; **Settings & Health** tab in `catenext ui`. | Still current. Configs without `mcp:` keep the default catalog. |
| **0.26.4** | Setup checks existing global agents (Antigravity/Gemini, Claude Code, OpenCode) and suggests reusing them; optional `--global`, `--global-agents`, `--global-skills` for Antigravity; leaner Antigravity prompts. | Still current; global sync is opt-in. |
| **0.26.1 – 0.26.3** | `catenext start`, the local dashboard, `explain`, task/epic templates, board filters and `--watch`, auto-reindex hooks, nested `workspace_roots` indexed once under `@<label>/...`, faster `graph_impact`, 280-character `search_context` snippets. Also `inplace` isolation, lease TTLs, and `release --force`. | Isolation and lease features were **removed in 1.0.0**; the rest is current. After nested-root changes, `catenext index --force` cleans old duplicate rows. |
| **0.25.0 – 0.25.1** | `code_map`, `find_files`, `symbol_references`; schema 16 with `symbols_fts`; automatic micro-reindex; `catenext graph`, `task brief`, `search --path --compact`; `overrides.max_scope_files`; `catenext detect`, `prompt bootstrap`, `init-answers.yaml`, `context verify`; paginated `tools/list`; section-level `save_document`. | Still current (the `worker`/`reviewer` roles were **removed in 1.0.0**). If an old MCP client struggles with pagination, set `CATENEXT_MCP_COMPACT=0`. |
| **0.24.1** | The `catenext approve` terminal queue was removed; approvals use the `1 / 2 / 3` chat flow or opt-in chat mode. | Still current. `sync --fix` restores the `ask` rules for `catenext task approve *` and `catenext review approve *`. |
| **0.23.0** | Node.js **22.16.0** or newer is required (`node:sqlite` features used by migrations); `sync`/`init` need `--yes` in non-interactive scripts; `--mcp-command` takes one executable plus repeatable `--mcp-arg`. | Still current. Run `sync --fix` to repair older MCP entries. |

### Optional: confirmed repo context for an old project

Projects created before 0.25 can adopt confirmed repo context and the shorter stubs:

1. See what Catenext detects (writes nothing):

   ```bash
   catenext detect --json
   ```

2. Re-run `catenext init` and accept or edit the suggestions at the repo step, or write `.catenext/init-answers.yaml` with `confirmed: true` and preview it:

   ```bash
   catenext init --answers .catenext/init-answers.yaml --dry-run
   catenext init --answers .catenext/init-answers.yaml
   ```

3. Check it:

   ```bash
   catenext context verify
   ```

---

## Verifying the upgrade

After restarting your AI app, open a **new chat from the project root** and check:

1. `catenext --version` prints the version you installed.
2. `catenext verify --platform <id>` reports no stub or MCP errors.
3. The `quick-start` prompt or `session_brief` works in chat.

---

## Upgrade troubleshooting

| Symptom | Fix |
| --- | --- |
| `catenext verify` reports stub drift (for example `stubs.claude.drift`) | Run `catenext sync --platform <id> --fix --yes`, then `catenext verify --platform <id>`. |
| Antigravity warning about `inheritMcp`/`disallowedTools` | Old 1.0.0 stub fields. Run `catenext sync --platform antigravity --fix --yes`. |
| OpenCode stubs still use the 1.x syntax after upgrading OpenCode | Run `catenext sync --platform opencode --yes` so the new version is detected, or set `CATENEXT_OPENCODE_VERSION`. |
| The chat still shows old MCP tools | Quit the AI app **completely** (check the system tray or Dock) and reopen it from the project root. |
| `unsupported_schema` | The database was migrated by a newer CLI. Upgrade this CLI, or restore the backup with `catenext restore <file> --force`. |
| `catenext claim` / `run` / `done` / `worktree` is an unknown command | Expected since 1.0.0: the orchestrator uses `task start` / `task brief` / `task record`. Run `catenext sync --fix` so agent files stop naming old commands. |
| `catenext approve` is an unknown command | Expected since 0.24.1: reply `1` / `2` / `3` in chat, or run `catenext task\|review approve <id> --if-snapshot <hex>`. |
| `CLAUDE.md` lost your notes after a `sync --force` from an old version | Restore the copy that `sync` named with `catenext restore <id>` (from `.catenext/backups/<id>`), then run `catenext sync` with the current version. |
| `corrupt_state` or an `isTransaction` error at startup | Upgrade Node.js to **22.16.0** or newer (`node -v`). |
| `catenext context verify` reports a stale `folder_map` | Keep `folder_map` globs at depth 3 or less (as `catenext detect --json` shows) and re-apply with `--reconfigure folder_map`. |
