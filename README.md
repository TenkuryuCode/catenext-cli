<p align="center">
  <img src="docs/assets/catenext-wordmark.svg" alt="Catenext" width="320" />
</p>

<h1 align="center">Catenext CLI</h1>

<p align="center">
  A local team of AI coding agents for your project — planned, isolated, and always under your control. No cloud required.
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

This guide is written for beginners. Follow the steps from top to bottom. No prior experience with multi-agent tooling is needed.

## Table of contents

1. [What is Catenext?](#1-what-is-catenext)
2. [What you need first](#2-what-you-need-first)
3. [Install Catenext (once)](#3-install-catenext-once)
4. [Set up a project (once per project)](#4-set-up-a-project-once-per-project)
5. [Build your code map the first time](#5-build-your-code-map-the-first-time)
6. [Enter MCP mode](#6-enter-mcp-mode)
7. [Check that MCP mode is connected](#7-check-that-mcp-mode-is-connected)
8. [Everyday workflow](#8-everyday-workflow)
9. [Upgrading from earlier versions](#9-upgrading-from-earlier-versions)
10. [Quick command cheat sheet](#10-quick-command-cheat-sheet)
11. [Troubleshooting](#11-troubleshooting)
12. [Mini glossary](#12-mini-glossary)
13. [Links](#13-links)

---

## 1. What is Catenext?

Imagine you have a small team of AI assistants working on your code. Catenext is the team's shared **task board** and **rulebook**:

- One lead assistant (the **orchestrator**) breaks your request into tasks, assigns each task to a specialist (like backend, frontend, tester, or reviewer), and reports back to you.
- Each feature runs in an **isolated workspace** (`git worktree`) so your main branch stays clean.
- **Nothing moves forward without your approval.** You stay the boss.
- Everything stays on your own computer in `.catenext/catenext.sqlite` — no account, no cloud API, and no transcript copy-pasting.

### Benchmark results on v0.25.1

Normally, an AI coding agent wastes time and tokens by running repeated `grep` searches, opening whole files (`2,000–6,000+` tokens each), and re-reading long chat history to remember past decisions. Catenext replaces guesswork with indexed, role-scoped answers from local SQLite:

| Measurement (proxy tokens `ceil(bytes / 4)`) | Result |
| --- | --- |
| **Live repo (`catenext benchmark` on Catenext)** | **93.8% saved** (2,810 vs 45,615 baseline), with 96.8% for `graph_neighbors` and 97.7% for `graph_impact` |
| **A/B eval (`150` files, `50` tasks, `15` queries)** | **`92.01%` tokens saved** (`258.27` vs `3,232.27` avg) · **`62.25%`** saved on `20`-file repo |
| **Fewer wasted agent turns** | **`2.33` turns saved/query** on average, up to **`5` turns saved** on impact analysis (`Recall@5: 0.91–0.93`) |
| **New read-only graph tools (150-file fixture)** | `code_map` 11.16 ms · `find_files` 2.21 ms · `symbol_references` 11.58 ms (p50) |
| **Slimmer agent startup & tool schemas** | First-page `tools/list` proxy tokens by role are 587 for `worker`, 566 for `reviewer`, 701 for `orchestrator`, and 5,752 unscoped |

**Why agents stop "thinking too long" and act faster:**

1. **Exact answers instead of blind file reads:** `graph_impact`, `graph_neighbors`, and `symbol_search` return callers, impacted files, and start line numbers from the index (`99.64%` saved on `symbol_lookup`, `90.17%` on `impact_analysis` at 150 files).
2. **No noise flooding the model's context window:** Role-scoped paginated `tools/list`, compact single-card `session_brief`, `DONE`-epic hiding on `get_project_board`, and `<= 400`-token persona stubs keep prompts small so the LLM spends less time sifting through irrelevant text.
3. **1-shot `claim_task` & instant memory recall:** Claiming a task delivers instructions, `scope_files`, `verify_command`, dependency handoffs, and a `<= 4,096 B` `context_pack` in one call (`3 → 2` calls), while `search_context` recalls past decisions from SQLite FTS5 (`0.56`–`0.67` Recall@5 vs `0.00` for raw `rg` + `git`).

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

   What happens: the installed version prints out (for example, `0.26.5`). If you see `command not found`, see [Troubleshooting](#11-troubleshooting).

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

   What happens: an interactive wizard asks for your chat language, work style, AI app(s), persona team, repo facts, and isolation mode for new projects. Catenext detects commands and folder ownership automatically as suggestions only — **it never installs packages or executes project commands during init**. Review the planned files and estimated token changes before confirming. Once applied, your v1 answers are saved to `.catenext/init-answers.yaml` (if it does not already exist).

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

isolation:
  mode: inplace                   # inplace (default), epic, or task (v0.26.3+).
  max_parallel: 2                 # 1–8 disjoint-scope coding tasks in inplace mode (default: 2).
  epic_branch: true               # auto-checkout catenext/epic/<epic_id>/integration (default: true).
  max_worktrees: 2                # Maximum concurrent managed epic worktrees.

lease:
  ttl_minutes: 10                 # Lease duration in minutes; allowed range is 1–120.

state_file: .catenext/catenext.sqlite # Optional shared state database path; omit to use this default.

retention:
  keep_recent_done_epics: 3       # Keep this many completed epics before archive suggestions.
  auto_archive_done: false        # Leave automatic archival disabled unless you opt in.

overrides:
  default_agent_alias: be         # Default persona alias; replace with one in your project.
  default_role: backend           # Default role associated with that persona.
  max_scope_files: 8              # Recommended maximum files per task (1–20, or null for no limit).
```

`inplace` uses the current root checkout without worktrees, automatically checks out a per-epic staging branch (`catenext/epic/<epic_id>/integration` when `epic_branch: true`), and allows up to `max_parallel` (default `2`) concurrent coding claims in the same epic when all active tasks declare non-empty, disjoint `scope_files` (out-of-scope handoff changes emit non-blocking warnings). Existing projects keep their configured isolation mode; `init` and `sync` do not switch it implicitly. To change the project default, update the `isolation` block in confirmed `.catenext/init-answers.yaml`, preview with `catenext init --answers .catenext/init-answers.yaml --reconfigure isolation --dry-run`, then apply the same command without `--dry-run`.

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

> **Workspace isolation in v0.26.3:** Fresh `catenext init` defaults to **`inplace`** isolation (`max_parallel: 2`, `epic_branch: true`): tasks work in the root checkout without worktrees on a per-epic staging branch (`catenext/epic/<epic_id>/integration`), and up to `max_parallel` coding tasks in the same epic can run in parallel when their `scope_files` are non-empty and disjoint (out-of-scope changes warn on handoff without blocking). **`epic`** mode reuses one managed worktree checkout per epic, and **`task`** mode uses separate worktrees per task. Existing configs keep their selected mode; `init` and `sync` do not switch it implicitly. See [Beginner Workflow](docs/WORKFLOW.md) or [Parallel work, revisions & epics](docs/REFERENCE.md#parallel-work-git-worktrees-revisions--epics).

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

### How one feature goes from idea to `main` (v0.26.5)

```text
1. You ask for a feature in chat
          │
          ▼
2. Orchestrator plans tasks (DRAFT) ──► You reply 1 (approve plan)
          │
          ▼
3. Specialist agents work using the configured isolation mode (`epic`, `task`, or `inplace`)
          │
          ▼
4. Work finishes (NEEDS_REVIEW)     ──► You reply 1 (approve result)
          │
          ▼
5. Approved task merges into the epic integration branch (NOT main)
          │
          ▼
6. All tasks DONE (INTEGRATE READY) ──► You choose separately: PR, merge to main, revise, or hold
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
- In `epic` mode (default for new `v0.25.0` projects), replying `1` on `NEEDS_REVIEW` integrates the task into the **epic integration branch**, not `main`.
- Creating a Pull Request (PR), pushing, or merging into `main` **always asks for separate permission** after all tasks finish.

---

## 9. Upgrading from earlier versions

### Before you upgrade to `0.27.0`

- **Back up first:** run `catenext backup ./catenext-backup.sqlite` in each project before you install the new version. The first v0.27.0 command that **writes** to the project database (for example `catenext claim`, `task create`, `index`, or `gc`) migrates it to schema 17 and says so in one line; 0.26.x then refuses it with `unsupported_schema`. Reading and previews (`--dry-run`, `brief`, `board`, `verify`, `doctor`, `worktree status`, `backup`) do not migrate. To go back, reinstall 0.26.6 and run `catenext restore ./catenext-backup.sqlite --force`. A whole team should upgrade together.
- **Run `catenext sync` afterwards** to refresh agent files. On 0.26.6 and older, `sync` can crash with `EEXIST` when `CATENEXT.md` was generated by another version; v0.27.0 fixes it.
- **A teammate on 0.26.6 running `sync --force` still replaces a `CLAUDE.md` that now holds the managed block** (the old file is kept in `.catenext/backups/<id>`; `catenext restore <id>` brings it back).
- **Workspace roots are stored as absolute paths:** after moving or copying a project, check them with `catenext root list`.

### What changed in `0.27.0` (and since `0.26.6`)

- **One command for a task's checks:** `catenext run <task_id> --lease <lease_id>` checks the task's `scope_files`, then runs lint, build, and the human-approved `verify_command` (logs in `.catenext/runs/`, `--resume` after a fix, `--json` for one-line output). An unapproved `verify_command` is refused with `verify_command_unapproved`.
- **Handoff with run evidence:** `catenext done` without `--verify` uses the latest passing run on the same code; earlier step failures stay visible to the reviewer. Generated agent instructions now name `catenext run` before handoff.
- **Your own `CLAUDE.md` is kept:** `init`/`sync` add a small managed block instead of skipping or replacing the file, and `remove` takes only the block out. `sync` no longer crashes when `CATENEXT.md` changed.
- **Run log cleanup:** `catenext gc` also removes old run logs; `.catenext/runs/` is gitignored.


### What changed in `0.26.6` (and since `0.26.5`)

- **Token intelligence (`read_symbol`, smart verify log truncator, structural `symbol_diff`):** added the read-only `read_symbol` MCP tool for bounded AST/symbol-level code reading (`<= 8192 B` with optional leading imports), smart failing test/build log truncation (`truncateVerifyOutput` stripping ANSI, passing lines, and `node_modules/` stack frames), and compact structural symbol diffs (`<300` tokens) automatically attached to handoffs and dependent `context_pack` payloads.
- **Parallel `inplace` safety & orchestrator delegation:** `claim_task` in parallel `inplace` mode now blocks hard-conflicting `verify_command`s (package installs, DB migrations) and warns on unscoped full suites; Antigravity and VS Code `orchestrator.md` stubs now explicitly include subagent delegation tools (`invoke_subagent` / `'agent'`), alongside Visual MCP Tool Picker + `work_style` in `catenext ui` and concise English CLI `--help`.

### What changed in `0.26.5` (and since `0.26.4`)

- **Automatic multi-project switching (MCP `roots/list` & `--root auto`):** Catenext can now follow the active project folder reported by your AI app (with a bounded 4-root LRU cache and fail-closed `--root auto` checks), while keeping fixed `--root` configs working as before.
- **Flexible `mcp:` config & custom repo prompts:** customize which MCP tools are exposed via `.catenext/config.yaml` (`profile`, `modules`, `include_tools`/`exclude_tools`, `compact`) without ever weakening role or approval safety, add reusable project prompts in `.catenext/prompts/*.md`, and get argument autocompletion via `completion/complete`.
- **Easier onboarding (`catenext start --preset` & `catenext ui` Settings/Health):** pick a workflow preset (`solo`, `team`, or `strict`) in `catenext start`, copy the ready-to-paste *First Task Prompt*, or inspect/edit settings with a live diff preview in the new **Settings & Health** tab of `catenext ui`.
- **Antigravity coding subagent tools fix:** generated Antigravity coding stubs (`be`, `fe`, etc.) now explicitly declare write/shell/MCP tools (`tools`, `inheritMcp: true`, `commandExecutionPolicy: auto`) while keeping read/verify personas locked to read-only.

### What changed in `0.26.4` (and since `0.26.3`)

- **Reuses your existing global agents:** when setting up **Antigravity/Gemini**, **Claude Code**, or **OpenCode**, Catenext checks your existing global agent settings first and suggests whether to reuse them or create fresh ones.
- **Optional global setup for Antigravity:** pass `--global` (or `--global-agents` / `--global-skills`) to share Catenext agents and skills across all your projects — only with your permission, while keeping per-project overrides intact.
- **Smaller, faster prompts & health checks for Antigravity:** Antigravity prompts now use 51%–66% fewer tokens (`balanced` or `lean`), and `catenext verify` / `catenext doctor` automatically catch setup issues or mismatched project connections.

### What changed in `0.26.3` (and since `0.26.2`)

- **Parallel `inplace` isolation (`max_parallel: 2`, `epic_branch: true`):** fresh `catenext init` now defaults to `isolation.mode: inplace` with up to `max_parallel` (`1–8`, default `2`) concurrent disjoint-scope coding tasks on a per-epic staging branch (`catenext/epic/<epic_id>/integration`), plus non-blocking out-of-scope warnings on `catenext done`. Existing projects keep their configured isolation mode.

### What changed in `0.26.2` (and since `0.26.1`)

- **Nested workspace roots are indexed once:** when a `workspace_root` sits inside your main project folder (or another registered root), its files are indexed only as `@<label>/...`, not twice. Old duplicates are cleaned up on the next reindex (`catenext index --force` cleans them right away).
- **Accurate benchmark baselines for multi-root repos:** `catenext benchmark` now reads the real files behind `@<prefix>/...` paths.
- **Faster `graph_impact`:** a level-by-level search replaces the old all-paths query; results are unchanged but hub files answer in milliseconds.
- **Leaner `search_context`:** local snippets are at most 280 characters (previously 800) and centered on the matched keyword.
- **No config or schema change:** existing projects keep working after `npm install -g catenext@latest` and an app restart.

### What changed in `0.26.1` (and since `0.25.1`)

- **Developer workflow additions prepared in `0.26.0`:** `catenext start`, the local dashboard, `explain`, task/epic templates, scoped handoff verification, board filters/watch, auto-reindex hooks, and expanded init/doctor guardrails are included too. See the [changelog](CHANGELOG.md) for the full list.
- **Sequential root-checkout mode (`inplace`):** opt in with `isolation.mode: inplace` to run one coding task at a time on the current branch without worktrees. Worktree claim flags are rejected, and the service enforces one coding lease per repo.
- **Lease TTL and recovery:** leases default to 10 minutes (`lease.ttl_minutes`, range `1–120`). Orchestrators/humans can use `catenext release <task_id> --force`; the command verifies the expected expiry and records an audit event. Worker/reviewer MCP roles cannot force-release.
- **No automatic mode switch:** existing projects retain their configured isolation mode after upgrade; `init` and `sync` do not silently switch a project to `inplace`.

### What changed in `0.25.1` (and since `0.24.1`)

- **Your existing data is safe:** `.catenext/catenext.sqlite` (tasks, handoffs, docs, skills) is preserved and migrates automatically to schema v16 (identifier-token `symbols_fts` with backfill, plus named `imports_symbol` and `references` edges).
- **New code-graph tools & auto-context (`0.25.1`):** added `code_map`, `find_files`, and `symbol_references` across roles; git-aware auto micro-reindex on graph queries; automatic `claim_task` `context_pack` delivery; optional `overrides.max_scope_files` guardrail; and new CLI commands `catenext graph`, `catenext task brief <id>`, and `catenext search --path --compact`.
- **Isolation modes:** fresh `catenext init` defaults to `inplace` (`max_parallel: 2`, `epic_branch: true`); legacy configs without `isolation` keep `task`, and existing projects keep their configured mode.
- **Existing persona stubs stay intact until you confirm repo context:** if you only run `sync --fix`, unconfirmed legacy stubs keep working; if you add/confirm repo facts via `catenext init --answers`, stubs switch to the token-lean format (`<= 400` tokens) and `AGENTS.md` gains a compact `Repo context` block.
- **Compact MCP is automatic:** role-based MCP (`orchestrator`, `worker`, `reviewer`) paginates `tools/list` and returns compact single-card `session_brief` responses (set `CATENEXT_MCP_COMPACT=0` if an older client needs the full unpaginated catalog).
- **Coming from `0.24.0` or `0.23.x`?** Remember `0.24.1` removed the top-level `catenext approve` terminal queue command (approvals use the chat `1/2/3` flow), and `0.23.0` raised the minimum Node.js version to **22.16.0**.

### How to update step by step

1. Check your installed version and the latest npm version:

   ```bash
   catenext --version
   npm view catenext version
   ```

2. Inside **each existing project**, back up the database first (required before `0.27.0`; see [Before you upgrade](#before-you-upgrade-to-0270)):

   ```bash
   catenext backup ./catenext-backup.sqlite
   ```

3. Install the latest version globally:

   ```bash
   npm install -g catenext@latest
   ```

4. Inside **each existing project**, sync config, MCP entries, `CATENEXT.md`, `AGENTS.md`, and stubs (replace `claude-code` with your platform ID):

   ```bash
   catenext sync --platform claude-code --fix --yes
   ```

5. Verify your project setup:

   ```bash
   catenext verify --platform claude-code
   catenext doctor
   ```

   If your project uses `.catenext/init-answers.yaml`, also run:

   ```bash
   catenext context verify
   ```

6. **Restart your AI app completely** so it launches the new `catenext` MCP server binary.

Want full migration details (including how to opt an existing `0.24.x` project into `epic` isolation or repo-context slimming, or upgrading from `0.22.x`–`0.24.0`)? Read **[Upgrade Guide (docs/UPGRADE.md)](docs/UPGRADE.md)**.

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
| Check workspaces | `catenext worktree status` | Lists active worktrees & file overlaps |
| Upgrade CLI | `npm install -g catenext@latest` | Updates global `catenext` binary |
| Back up state | `catenext backup ./catenext-backup.sqlite` | Saves the project database (do this before upgrading) |
| Upgrade project | `catenext sync --platform <id> --fix --yes` | Refreshes MCP config & stubs |
| Check a task | `catenext run <task_id> --lease <lease_id>` | Runs scope, lint, build & `verify_command`; a PASS is handoff evidence (v0.27.0) |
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
| **Task isolation modes** | `inplace` (default for fresh init in `v0.26.3`) uses the root checkout on a per-epic staging branch with up to `max_parallel` (default `2`) disjoint-scope tasks; `epic` shares one worktree per epic; `task` uses a worktree per task. Existing modes are preserved. |
| **Epic integration branch** | A dedicated branch for an epic that collects approved (`1`) task handoffs before you decide to open a PR or merge into `main`. |
| **PR (Pull Request)** | A request to review and merge code changes into your target branch. |
| **Code graph / index** | A local map of files, symbols, and imports built by `catenext index`. |

---

## 13. Links

- [Beginner Workflow Guide (docs/WORKFLOW.md)](docs/WORKFLOW.md) — step-by-step flow from zero to `main`, with chat examples and FAQs.
- [Token Savings & Decision Speed Proof (docs/BENCHMARKS.md)](docs/BENCHMARKS.md) — measured `v0.25.1` results, fixture limits, and how to run `catenext benchmark`.
- [Upgrade Guide (docs/UPGRADE.md)](docs/UPGRADE.md) — changes through `v0.27.0`, safe upgrade steps, and optional opt-ins.
- [Technical Reference (docs/REFERENCE.md)](docs/REFERENCE.md) — all CLI commands, MCP tools, config options, and permissions.
- [Changelog](CHANGELOG.md) — release notes for every version.
- [Report an issue](https://github.com/TenkuryuCode/catenext-cli/issues)
- [MIT License](LICENSE)
