<p align="center">
  <img src="docs/assets/catenext-wordmark.svg" alt="Catenext" width="320" />
</p>

<h1 align="center">Catenext CLI</h1>

<p align="center">
  A local team of AI coding agents for your project — planned, briefed, and always under your control. No cloud required.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/catenext"><img alt="npm" src="https://img.shields.io/npm/v/catenext?color=0D9488" /></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/npm/l/catenext?color=0F766E" /></a>
  <a href="https://nodejs.org/"><img alt="node" src="https://img.shields.io/node/v/catenext?color=0D9488" /></a>
</p>

[npm](https://www.npmjs.com/package/catenext) ·
[Beginner Workflow](docs/WORKFLOW.md) ·
[Token & Speed Proof](docs/BENCHMARKS.md) ·
[Upgrade Guide](docs/UPGRADE.md) ·
[Technical Reference](docs/REFERENCE.md) ·
[Changelog](CHANGELOG.md) ·
[Report an issue](https://github.com/TenkuryuCode/catenext-cli/issues)

<p align="center">
  <img src="docs/assets/catenext-demo.gif" alt="Catenext 17-second workflow demo: catenext start, session_brief delegation, and 1/2/3 human approval" width="760" />
</p>

<p align="center">
  <img src="docs/assets/catenext-agent-flow.jpg" alt="Catenext workflow: You, orchestrator, and specialist agents" width="720" />
</p>

---

This guide covers **Catenext 1.0**, the first stable release. It is written for beginners: follow the steps from top to bottom. No prior experience with multi-agent tooling is needed.

## Table of contents

1. [What is Catenext?](#1-what-is-catenext)
2. [What you need first](#2-what-you-need-first)
3. [Install Catenext (once)](#3-install-catenext-once)
4. [Set up a project (once per project)](#4-set-up-a-project-once-per-project)
5. [Build your code map the first time](#5-build-your-code-map-the-first-time)
6. [Enter MCP mode](#6-enter-mcp-mode)
7. [Check that MCP mode is connected](#7-check-that-mcp-mode-is-connected)
8. [Everyday workflow](#8-everyday-workflow)
9. [Upgrading to 1.0](#9-upgrading-to-10)
10. [Quick command cheat sheet](#10-quick-command-cheat-sheet)
11. [Troubleshooting](#11-troubleshooting)
12. [Mini glossary](#12-mini-glossary)
13. [Links](#13-links)

---

## 1. What is Catenext?

Imagine you have a small team of AI assistants working on your code. Catenext is the team's shared **task board** and **rulebook**:

- One lead assistant (the **orchestrator**) breaks your request into tasks, sends each specialist (like backend, frontend, tester, or reviewer) one complete brief, and reports back to you.
- Specialists **execute the brief right away**: they don't call Catenext or re-explore your repo, so no context is gathered twice.
- **Nothing moves forward without your approval.** You stay the boss.
- Everything stays on your own computer in `.catenext/catenext.sqlite` — no account, no cloud API, and no transcript copy-pasting.

### Benchmark results

Measured on v0.25.1 (the code-graph tools are unchanged in 1.0). Normally, an AI coding agent wastes time and tokens by running repeated `grep` searches, opening whole files (`2,000–6,000+` tokens each), and re-reading long chat history to remember past decisions. Catenext replaces guesswork with indexed, role-scoped answers from local SQLite:

| Measurement (proxy tokens `ceil(bytes / 4)`) | Result |
| --- | --- |
| **Live repo (`catenext benchmark` on Catenext)** | **93.8% saved** (2,810 vs 45,615 baseline), with 96.8% for `graph_neighbors` and 97.7% for `graph_impact` |
| **A/B eval (`150` files, `50` tasks, `15` queries)** | **`92.01%` tokens saved** (`258.27` vs `3,232.27` avg) · **`62.25%`** saved on `20`-file repo |
| **Fewer wasted agent turns** | **`2.33` turns saved/query** on average, up to **`5` turns saved** on impact analysis (`Recall@5: 0.91–0.93`) |
| **New read-only graph tools (150-file fixture)** | `code_map` 11.16 ms · `find_files` 2.21 ms · `symbol_references` 11.58 ms (p50) |
| **Slimmer agent startup & tool schemas** | First-page `tools/list` for `orchestrator` measured 701 proxy tokens (v0.25.1; subagents load no Catenext tools since v1.0.0) |

**Why agents stop "thinking too long" and act faster:**

1. **Exact answers instead of blind file reads:** `graph_impact`, `graph_neighbors`, and `symbol_search` return callers, impacted files, and start line numbers from the index (`99.64%` saved on `symbol_lookup`, `90.17%` on `impact_analysis` at 150 files).
2. **No noise flooding the model's context window:** Role-scoped paginated `tools/list`, compact single-card `session_brief`, `DONE`-epic hiding on `get_project_board`, and `<= 550`-token persona stubs keep prompts small so the LLM spends less time sifting through irrelevant text.
3. **One brief per task & instant memory recall:** `catenext task brief` hands the specialist goal, files, graph hints, contracts, dependency handoffs, and the verify command in one message while `search_context` recalls past decisions from SQLite FTS5 (`0.56`–`0.67` Recall@5 vs `0.00` for raw `rg` + `git`).

Verify it on your own repository anytime with `catenext benchmark`, or see the full breakdown in **[Token & Speed Proof (docs/BENCHMARKS.md)](docs/BENCHMARKS.md)**.

---

## 2. What you need first

Prepare these four things:

**a. Node.js 22.16 or newer.** Check your version:

```bash
node -v
```

What happens: you see a version such as `v22.16.0`. If the command is not found or the version is lower, install Node.js 22.16+ from [nodejs.org](https://nodejs.org/).

**b. Git.** Check that Git is installed:

```bash
git --version
```

What happens: you see a Git version. If not found, install it from [git-scm.com](https://git-scm.com/) (Windows users: [Git for Windows](https://git-scm.com/download/win)).

**c. A project folder that uses Git.** If your project is not a Git repository yet, enter the folder and run:

```bash
git init
```

What happens: Git starts tracking history in that folder.

**d. One of the supported AI apps:** Claude Code, Cursor, Codex, OpenCode, Antigravity, or VS Code (see the table in step 4).

---

## 3. Install Catenext (once)

1. Install Catenext globally:

   ```bash
   npm install -g catenext
   ```

   What happens: the `catenext` command becomes available in any folder.

2. Verify the install:

   ```bash
   catenext --version
   ```

   What happens: the installed version prints out (for example, `1.0.0`). If you see `command not found`, see [Troubleshooting](#11-troubleshooting).

---

## 4. Set up a project (once per project)

1. Open your terminal and move into your project folder:

   ```bash
   cd ~/code/your-project
   ```

2. Find your AI app's platform ID in this table:

   | AI app | Platform ID | Status |
   | --- | --- | --- |
   | Claude Code | `claude-code` | Supported |
   | Cursor | `cursor` | Supported |
   | Codex | `codex` | Supported |
   | OpenCode | `opencode` | Supported |
   | Antigravity | `antigravity` | Supported |
   | VS Code | `vscode` | Supported |
   | Windsurf | `windsurf` | **Not auto-configured.** Catenext does not edit Windsurf's global config; configure MCP manually if needed. |

3. Initialize Catenext using **one** of these two methods:

   **Option A — Terminal wizard (simplest):**

   ```bash
   catenext init
   ```

   What happens: an interactive wizard asks for your chat language, work style, AI app(s), persona team, and repo facts. Catenext detects commands and folder ownership automatically as suggestions only — **it never installs packages or executes project commands during init**. Review the planned files and estimated token changes before confirming. Once applied, your v1 answers are saved to `.catenext/init-answers.yaml` (if it does not already exist).

   **Option B — AI-assisted setup before MCP is connected:**

   ```bash
   catenext prompt bootstrap
   ```

   Add `--lang <code>` (for example `catenext prompt bootstrap --lang id` or `--lang pt-BR`) if you want a chat-language hint; instructions and persona stubs stay English. This command only prints text and writes nothing. Paste its output into your AI chat: the agent scans your repo read-only with `catenext detect --json`, drafts `.catenext/init-answers.yaml`, previews `catenext init --answers .catenext/init-answers.yaml --dry-run`, and asks your permission before writing any files. See [Terminal or agent-assisted setup](docs/REFERENCE.md#terminal-or-agent-assisted-setup).

### Example `.catenext/config.yaml`

`catenext init` creates this file in the project root. Here is a small example with the main settings explained; your generated file may include additional project context and options:

```yaml
schema_version: 2                 # Config format version understood by this Catenext CLI.
project_id: 00000000-0000-4000-8000-000000000000 # Unique local project ID; init generates it.
project_name: my-project          # Display name used in Catenext summaries.
repo_name: my-project             # Short repo identifier used on the task board.
layout: polyrepo                  # Repository layout: polyrepo or monorepo.
stack: [node, typescript]         # Technologies detected or confirmed during setup.
platforms: [codex]                # IDEs that should receive Catenext MCP setup.

state_file: .catenext/catenext.sqlite # Optional shared state database path; omit to use this default.

retention:
  keep_recent_done_epics: 3       # Keep this many completed epics before archive suggestions.
  auto_archive_done: false        # Leave automatic archival disabled unless you opt in.

overrides:
  default_agent_alias: be         # Default persona alias; replace with one in your project.
  default_role: backend           # Default role associated with that persona.
  max_scope_files: 8              # Recommended maximum files per task (1–20, or null for no limit).
```

Isolation is host-managed: Catenext creates no worktrees or branches. Configs from older versions may still carry `isolation` / `lease` keys; they are ignored, and `catenext sync --fix` removes them.

4. Verify your setup (replace `claude-code` with your platform ID):

   ```bash
   catenext verify --platform claude-code
   catenext context verify
   ```

   What happens: `verify` checks MCP config, settings, and agent stubs; `context verify` checks that your saved repo context matches the project. Green checkmarks (`✓`) mean ready. Warnings (`!`) or errors (`✗`) tell you what to fix — see [Troubleshooting](#11-troubleshooting).

---

## 5. Build your code map the first time

Run this once after step 4:

```bash
catenext index
```

What happens: Catenext reads your repository locally and builds a symbol/import map in SQLite (schema v17 with `symbols_fts` and named symbol references) so agents quickly find related files via `code_map`, `find_files`, `symbol_references`, and `catenext graph`. Everything runs 100% offline on your machine.

When to run it again:

- After major code changes (for small dirty-file edits, graph queries auto micro-reindex automatically).
- When `session_brief` shows `Code graph index is stale`.

> **Workspace isolation:** Catenext manages no worktrees or branches. Specialists work on the checkout your IDE or agent host gives them, and the orchestrator gives each file one owner at a time. See [Beginner Workflow](docs/WORKFLOW.md) or [Delegation, revisions & epics](docs/REFERENCE.md#delegation-revisions--epics).

---

## 6. Enter MCP mode

"MCP mode" means your AI app is connected to Catenext and can call its tools directly.

1. **Fully quit** your AI app, then **open it again**.
2. If the app asks whether to allow or trust the `catenext` MCP server, choose **Allow / Trust**.
3. Open a **new chat from the project root folder** (the main folder where you ran `catenext init`, not a subfolder).
4. Send this starter message:

   > Check the Catenext status for this project and help me get started.

Where Catenext saves MCP settings and how to run the built-in `quick-start` prompt in each app:

| AI app | Project config file | How to call `quick-start` |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `/mcp__catenext__quick-start` |
| Cursor | `.cursor/mcp.json` | Plain chat, e.g. *"Run Catenext quick-start"* |
| Codex | `.codex/config.toml` | Plain chat |
| OpenCode | Default: `opencode.jsonc` at project root (or existing `opencode.json`, `.opencode/opencode.jsonc`, `.opencode/opencode.json`). See [Reference](docs/REFERENCE.md) | Plain chat |
| Antigravity | `.agents/mcp_config.json` | `/mcp:catenext:quick-start` |
| VS Code | `.vscode/mcp.json` | `/mcp.catenext.quick-start` |

You do not need to edit these files manually — `catenext init` and `catenext sync` manage them for you.

### What each app is allowed to do

Every app gets the same rules: the **orchestrator** is the only agent that uses Catenext; **specialists** (personas) only get the tools they need for their brief. How that is enforced depends on what each app supports:

| AI app | Specialists' tools | Read-only specialists (`reviewer`, `docs`/`scribe`, `architect`) | Catenext MCP for specialists | Human confirmation for `catenext … approve` |
| --- | --- | --- | --- | --- |
| Claude Code | `tools:` allowlist in `.claude/agents/*.md` | `Read, Grep, Glob, Bash` (no Edit/Write) | Not listed, so not available | `ask` rules in `.claude/settings.json`; edits to `.mcp.json`, `.claude/settings*.json`, `.claude/agents/**`, `.catenext/**` and reading `.env` files are denied |
| Cursor | Inherits the parent agent | `readonly: true` | Not restricted (Cursor has no per-subagent tool list); stubs tell specialists not to call Catenext | Cursor's own tool-approval settings |
| Codex | `sandbox_mode` in `.codex/agents/*.toml` (Codex may keep the parent session's sandbox) | `sandbox_mode = "read-only"` | Inherits the parent configuration; stubs tell specialists not to call Catenext | Codex's own `approval_policy` |
| OpenCode | `permission` + `tools` frontmatter | `edit: deny`, `bash: allow` (can run VERIFY) | Hidden with `tools: "catenext_*": false` | Orchestrator agent asks before `catenext * approve *` |
| Antigravity | `tools` / `disallowedTools` frontmatter | `read_file`, `run_command`, `send_message`; `write_file`/`edit_file` disallowed; commands run in `sandbox` | `inheritMcp: false` | Antigravity's own command and MCP permission prompts |
| VS Code | `tools:` frontmatter in `.github/agents/*.md` | `read`, `search`, `execute` (no `edit`) | Not listed, so not available (the orchestrator lists `catenext/*`) | Add a `chat.tools.terminal.autoApprove` rule such as `"catenext task approve": false` in your **User** settings (VS Code ignores it in workspace settings) |

In every app, approvals still follow the chat rule: only your explicit `1` (or `approve`) on the card shown counts, and Catenext MCP itself never approves.

---

## 7. Check that MCP mode is connected

**a. Ask for a brief.** Run `quick-start` from the table above, or type:

> Run Catenext session_brief.

Success sign: the agent displays your project summary, including ready tasks and pending approvals.

**b. Check the server list in your app.** In Claude Code, type `/mcp` and confirm `catenext` is listed. In other apps, check the MCP servers panel.

**c. Failure sign.** The agent says it has no `catenext` tools or falls back to running terminal commands only. See [Troubleshooting](#11-troubleshooting).

---

## 8. Everyday workflow

Just talk to the orchestrator in plain language:

- **Plan a feature:** *"Create a plan for a CSV export feature."*
- **Check daily status:** *"What tasks or approvals are waiting today?"*
- **Review completed work:** *"Review the tasks waiting in NEEDS_REVIEW."*

### How one feature goes from idea to `main`

```text
1. You ask for a feature in chat
          │
          ▼
2. Orchestrator plans tasks (DRAFT) ──► You reply 1 (approve plan)
          │
          ▼
3. Orchestrator sends each specialist one brief; the specialist executes it and reports
          │
          ▼
4. Work finishes (NEEDS_REVIEW)     ──► You reply 1 (approve result)
          │
          ▼
5. Task DONE (nothing merged yet)   ──► You choose separately: PR, merge, revise, or next
```

For a step-by-step walkthrough with real chat examples and beginner FAQs, read **[Beginner Workflow Guide (docs/WORKFLOW.md)](docs/WORKFLOW.md)**.

### Answering approval cards

Whenever a new plan (`DRAFT → TODO`) or finished task (`NEEDS_REVIEW → DONE`) needs your sign-off, the orchestrator shows one **`APPROVAL NEEDED`** card and waits for a single number:

| Reply | Meaning |
| --- | --- |
| `1` | Approve this card |
| `2` | Request revision (include what you want changed) |
| `3` | Skip to the next card (approves nothing) |

Keep in mind:

- **Agents never approve on their own.** Only your explicit reply counts.
- `1` applies **only to the card currently shown**.
- Replying `1` on `NEEDS_REVIEW` records your decision; it never merges or pushes.
- Creating a Pull Request (PR), pushing, or merging **always asks for separate permission**.

---

## 9. Upgrading to 1.0

Catenext 1.0 keeps your data: the database stays at schema 17, so upgrading from `0.27.0` needs no migration. Coming from `0.26.x` or older, the first command that writes to the project migrates it to schema 17 (back up first).

**What changes for you:**

- The orchestrator delegates with `catenext task start` → `catenext task brief` → `catenext task record`. Specialists execute the brief and never call Catenext.
- **Removed:** `next`, `claim`, `run`, `done`, `release`, leases, `epic run`, `worktree …`, `review claim`, `review test-scoped`, the `catenext-worker` MCP server, and the `worker`/`reviewer` MCP roles.
- Catenext no longer creates worktrees or branches. Worktrees made by older versions stay until you remove them (`git worktree list`); reset tasks left `IN_PROGRESS` by old sessions with `catenext task reset <id>`.

**Step by step (in each project):**

1. Back up the project database:

   ```bash
   catenext backup ./catenext-backup.sqlite
   ```

2. Install 1.0:

   ```bash
   npm install -g catenext@latest
   catenext --version
   ```

3. Refresh config, MCP entries, `CATENEXT.md`, `AGENTS.md`, and agent files (replace `claude-code` with your platform ID):

   ```bash
   catenext sync --platform claude-code --fix --yes
   ```

   This also removes the old `catenext-worker` MCP entry and obsolete config keys (`isolation`, `lease`, `project_context.isolation`, `mcp.modules.worktree`) while keeping your comments.

4. Check the result:

   ```bash
   catenext verify --platform claude-code
   catenext doctor
   ```

5. **Restart your AI app completely** so it starts the new `catenext` MCP server.

To go back, reinstall the previous version and run `catenext restore ./catenext-backup.sqlite --force`. Full details: **[Upgrade Guide (docs/UPGRADE.md)](docs/UPGRADE.md)**. Release notes for every version: **[Changelog](CHANGELOG.md)**.

---

## 10. Quick command cheat sheet

Replace `<id>` with your AI app's platform ID from step 4.

| When | Command | What it does |
| --- | --- | --- |
| Install (once) | `npm install -g catenext` | Installs Catenext globally |
| Set up (terminal) | `catenext init` | Interactive setup wizard |
| Set up (AI-assisted) | `catenext prompt bootstrap` | Prints bootstrap prompt for your AI chat |
| Verify setup | `catenext verify --platform <id>` | Checks MCP config & agent stubs |
| Verify repo context | `catenext context verify` | Checks `project_context` against the repo |
| Build code map | `catenext index` | Indexes local files, symbols & imports |
| Query code graph | `catenext graph <subcommand>` | Runs `search`, `neighbors`, `impact`, `summary`, `map`, or `files` locally |
| Search local context | `catenext search <query> [--path <prefix>] [--compact]` | Searches docs, skills, tasks, epic summaries, and code |
| Delegation brief | `catenext task brief <id>` | Generates a ready-to-paste delegation brief (goal, scope, graph, verify) |
| Start working | Restart AI app, open new chat at root | Connects MCP mode |
| Daily summary | `catenext brief` | Shows ready tasks & pending approvals |
| Full task board | `catenext board` | Shows active epics/tasks (`--all` for done) |
| Delegate a task | `catenext task start <id>` then `catenext task brief <id>` | Marks the task delegated and prints the brief for the specialist (orchestrator only) |
| Upgrade CLI | `npm install -g catenext@latest` | Updates global `catenext` binary |
| Back up state | `catenext backup ./catenext-backup.sqlite` | Saves the project database (do this before upgrading) |
| Upgrade project | `catenext sync --platform <id> --fix --yes` | Refreshes MCP config & stubs |
| Record a result | `catenext task record <id> --commit <sha> --verify "<cmd: output>"` | Saves the specialist's REPORT as the handoff (`NEEDS_REVIEW`) |
| Tidy done epics | `catenext epic archive --done` | Soft-archives older 100%-`DONE` epics (keeps newest 3; undo with `catenext epic restore <id>`) |
| Diagnostics | `catenext doctor` | Read-only health check |

---

## 11. Troubleshooting

Run diagnostics first (read-only, changes nothing):

```bash
catenext doctor
```

| Problem | What to try |
| --- | --- |
| `catenext: command not found` | Restart your terminal. If it still fails, reinstall with `npm install -g catenext` and check that `npm prefix -g` (`bin/` on macOS/Linux) is in your `PATH`. |
| Node.js version too old | Install Node.js **22.16.0** or newer from [nodejs.org](https://nodejs.org/), then open a new terminal. |
| `catenext` tools missing in AI chat | Open the AI app from the **project root folder**, restart the app completely, then run `catenext sync --platform <id> --fix --yes` and `catenext verify --platform <id>`. |
| `catenext verify` shows `!` or `✗` | Read the message next to it. Usually `catenext sync --platform <id> --fix --yes` followed by `catenext verify --platform <id>` fixes stub/MCP drift. |
| Approval rejected (`snapshot_changed`) | The task changed after the card was shown. Ask the orchestrator: *"Show the latest approval card."* Then reply to the fresh card. |
| Windows Git path errors | Install [Git for Windows](https://git-scm.com/download/win) and enable long paths: `git config --system core.longpaths true` (as Administrator). |
| Using Windsurf | Windsurf is not auto-configured. Add the `catenext` MCP server manually in Windsurf settings. |

Still stuck? [Open an issue](https://github.com/TenkuryuCode/catenext-cli/issues) and include `catenext doctor` output (never include passwords, tokens, or `.env` contents).

---

## 12. Mini glossary

| Term | Plain-English meaning |
| --- | --- |
| **Orchestrator** | Your main AI assistant in chat. It plans work, delegates to specialists, and asks for your approval. |
| **Persona / subagent** | A specialist AI role (for example `be`, `fe`, `tester`, `reviewer`) that handles one task and reports back. |
| **MCP mode** | When your AI app is connected to Catenext's local tool server over stdio. |
| **Task** | One concrete unit of work, e.g. *"add CSV export button"*. |
| **Epic** | A group of related tasks for one larger goal, e.g. *"CSV export feature"*. |
| **Approval card** | The `APPROVAL NEEDED` summary shown before a plan starts (`DRAFT → TODO`) or before finished work is accepted (`NEEDS_REVIEW → DONE`). Answer `1`, `2`, or `3`. |
| **Host-managed isolation** | Catenext creates no worktrees or branches; specialists work on the checkout their IDE or agent host provides. |
| **Brief** | The single message (`catenext task brief`) the orchestrator sends a specialist: goal, files, graph hints, contracts, verify command, constraints, done-when, and report format. |
| **PR (Pull Request)** | A request to review and merge code changes into your target branch. |
| **Code graph / index** | A local map of files, symbols, and imports built by `catenext index`. |

---

## 13. Links

- [Beginner Workflow Guide (docs/WORKFLOW.md)](docs/WORKFLOW.md) — step-by-step flow from zero to `main`, with chat examples and FAQs.
- [Token Savings & Decision Speed Proof (docs/BENCHMARKS.md)](docs/BENCHMARKS.md) — measured results, fixture limits, and how to run `catenext benchmark`.
- [Upgrade Guide (docs/UPGRADE.md)](docs/UPGRADE.md) — safe upgrade steps to 1.0 and what changed.
- [Technical Reference (docs/REFERENCE.md)](docs/REFERENCE.md) — all CLI commands, MCP tools, config options, and permissions.
- [Changelog](CHANGELOG.md) — release notes for every version.
- [Report an issue](https://github.com/TenkuryuCode/catenext-cli/issues)
- [MIT License](LICENSE)
