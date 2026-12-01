# Upgrading Catenext to v0.25.0

This guide explains **what changed in `v0.25.0`** compared to earlier versions and **how to update safely** without losing tasks, documents, or existing workflows.

---

## Quick update checklist (from `v0.24.1` or `v0.24.0`)

Run these steps in order:

```bash
# 1. Update the global CLI
npm install -g catenext@latest

# 2. Check installed version (should show 0.25.0)
catenext --version

# 3. Inside EACH initialized project, sync MCP config, instructions, and stubs
#    (replace claude-code with your platform ID: cursor, codex, opencode, antigravity, vscode)
cd ~/code/your-project
catenext sync --platform claude-code --fix --yes

# 4. Verify your project setup
catenext verify --platform claude-code
catenext doctor
```

5. **Restart your AI app completely** (quit and reopen) so it starts the `0.25.0` MCP server binary.

Your `.catenext/catenext.sqlite` database (epics, tasks, handoffs, docs, skills, audit log) is **never overwritten or wiped** during an upgrade.

---

## What changed from earlier versions?

### 1. From `0.24.1` → `0.25.0`

| Area | What changed in `0.25.0` | Impact on existing projects |
| --- | --- | --- |
| **Worktree isolation** | Fresh `catenext init` now defaults to `isolation.mode: epic` (`max_worktrees: 2`) with managed epic checkouts, detached parking after handoff, and exact-SHA integration on `review approve`. | **No forced change.** Configs without `isolation` keep legacy `task` mode automatically. Re-running `init` or `sync` never switches your existing mode. |
| **Token-lean prompts & repo context** | Added `catenext detect`, `catenext prompt bootstrap`, `.catenext/init-answers.yaml` (v1), `catenext context verify`, compact `Repo context` in `AGENTS.md`, and `<= 400`-token confirmed persona stubs. | **Backward compatible.** Unconfirmed legacy stubs stay byte-frozen. You only get the new slim stubs if you confirm repo context via `init --answers`. |
| **Compact MCP payloads** | Role-scoped `tools/list` (`orchestrator`, `worker`, `reviewer`) is cursor-paginated within ADR byte budgets; `session_brief` returns a single compact approval card. | **Automatic.** If an older MCP client struggles with pagination, set `CATENEXT_MCP_COMPACT=0` in its env to restore the legacy unpaginated catalog. |
| **Versioned Markdown sections** | MCP `save_document` supports `section`, `section_content`, `archive`, and `archive_section`. | **Automatic.** Existing docs (`sync-board`, `blueprint`, etc.) keep working with no migration needed. |
| **Isolation hardening (F1–F7)** | Allowlisted setup/verify env (including `NO_PROXY`, `no_proxy`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`), pinned integration tip + conflict/drift recovery hints, `core.fsmonitor=false`, merge driver refusal, and stderr warnings on `files_modified > 15`. | **Automatic safety improvements.** |

### 2. If you are upgrading from `0.24.0` or `0.23.x`

Two important changes from `0.24.1` also apply when jumping straight to `0.25.0`:

- **`catenext approve` (`--watch`, `--bell`) was removed in `0.24.1`:**
  Approvals now use the **`1 / 2 / 3` chat flow** (or opt-in `catenext approval mode chat`). When you reply `1` in chat, the orchestrator runs `catenext task|review approve <id> --if-snapshot <hex> --json` (which runs directly with no `[y/N]` prompt).
- **Claude Code stub bytes & `permissions.ask` changed:**
  `catenext sync --platform claude-code --fix --yes` restores `Bash(catenext task approve *)` and `Bash(catenext review approve *)` in `permissions.ask` and updates `.claude/agents/` stubs so `catenext verify` passes.

### 3. If you are upgrading from `0.23.0` or `0.22.x` or older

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

---

## Verifying the upgrade worked

After restarting your AI app, open a **new chat from your project root** and confirm:

1. `catenext --version` prints `0.25.0`.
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
