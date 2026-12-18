<p align="center">
  <img src="docs/assets/catenext-wordmark.svg" alt="Catenext" width="320" />
</p>

<h1 align="center">Catenext CLI</h1>

<p align="center">
  A local team of AI coding agents for your project: planned, briefed, and always under your control. No cloud required.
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
  <img src="docs/assets/catenext-demo.gif" alt="Catenext v1.1.0 workflow demo: catenext start, push-context task brief, 1/2/3 human approval, and post-DONE auto-reindex" width="760" />
</p>

<p align="center">
  <img src="docs/assets/catenext-agent-flow.jpg" alt="How Catenext v1.1.0 works: You, orchestrator-only MCP, persona subagents executing pushed briefs with host-managed isolation, and local SQLite + code & Markdown graph" width="720" />
</p>

---

This guide covers **Catenext 1.x** (current: **1.1.0**). It is written for beginners: follow it from top to bottom and you will end with a working project. No experience with multi-agent tools is needed.

## Table of contents

1. [What is Catenext?](#1-what-is-catenext)
2. [What you need first](#2-what-you-need-first)
3. [Install Catenext (once)](#3-install-catenext-once)
4. [Set up a project (once per project)](#4-set-up-a-project-once-per-project)
5. [Build your code map](#5-build-your-code-map)
6. [Connect your AI app (MCP mode)](#6-connect-your-ai-app-mcp-mode)
7. [Check that MCP mode works](#7-check-that-mcp-mode-works)
8. [Everyday workflow](#8-everyday-workflow)
9. [Upgrading](#9-upgrading)
10. [Command cheat sheet](#10-command-cheat-sheet)
11. [Troubleshooting](#11-troubleshooting)
12. [Mini glossary](#12-mini-glossary)
13. [Links](#13-links)

---

## 1. What is Catenext?

Picture a small team of AI assistants working on your code. Catenext is that team's shared **task board** and **rulebook**:

- One lead assistant, the **orchestrator**, turns your request into tasks. It sends each specialist (backend, frontend, tester, reviewer, …) one complete brief and reports back to you.
- Specialists **act on the brief right away**. They never call Catenext and never re-explore your repository, so context is gathered once, not twice.
- **Nothing moves forward without your approval.** You stay in charge of every plan and every result.
- Everything lives on your computer in `.catenext/catenext.sqlite`. There is no account, no cloud API, and no copying of chat transcripts.

### Why it saves tokens and time

An AI agent without an index wastes turns: it runs `grep` again and again, opens whole files (often 2,000–6,000+ tokens each), and re-reads long chats to remember old decisions. Catenext answers those questions from a local index instead.

Measured on v0.25.1 (the code-graph tools are unchanged since). Tokens are proxy tokens, `ceil(bytes / 4)`:

| Measurement | Result |
| --- | --- |
| **Catenext's own repo** (`catenext benchmark`) | **93.8% saved** (2,810 vs 45,615 tokens); 96.8% on `graph_neighbors`, 97.7% on `graph_impact` |
| **A/B eval, 150 files** | **92.01% saved** (258 vs 3,232 tokens per query); **62.25%** on a 20-file repo |
| **Fewer agent turns** | **2.33 turns saved** per query on average, up to **5** on impact analysis (Recall@5 0.91–0.93) |
| **Graph tool speed** (150 files, p50) | `code_map` 11.16 ms · `find_files` 2.21 ms · `symbol_references` 11.58 ms |

Where the savings come from:

1. **Exact answers instead of blind file reads.** `graph_impact`, `graph_neighbors`, and `symbol_search` return callers, affected files, and start lines straight from the index.
2. **Small prompts.** The orchestrator's tool list is paginated, `session_brief` shows one approval card at a time, finished epics are hidden from the board, and each persona stub stays under 550 tokens.
3. **One brief per task.** `catenext task brief` gives the specialist the goal, files, graph hints, contracts, earlier handoffs, and the verify command in one message. Past decisions come back through `search_context` (SQLite FTS5) instead of old chats.

Check it on your own repository at any time with `catenext benchmark`. The full breakdown is in **[Token & Speed Proof](docs/BENCHMARKS.md)**.

---

## 2. What you need first

**a. Node.js 22.16 or newer.**

```bash
node -v
```

You should see something like `v22.16.0`. If the command is missing or the version is lower, install Node.js from [nodejs.org](https://nodejs.org/).

**b. Git.**

```bash
git --version
```

If Git is missing, install it from [git-scm.com](https://git-scm.com/) (Windows: [Git for Windows](https://git-scm.com/download/win)).

**c. A project folder that uses Git.** If your project is not a Git repository yet, run this inside the folder:

```bash
git init
```

**d. A supported AI app:** Claude Code, Cursor, Codex, OpenCode, Antigravity, or VS Code (see the table in step 4).

---

## 3. Install Catenext (once)

```bash
npm install -g catenext
```

This makes the `catenext` command available in every folder. Check it:

```bash
catenext --version
```

You should see the installed version, for example `1.1.0`. If you get `command not found`, see [Troubleshooting](#11-troubleshooting).

---

## 4. Set up a project (once per project)

1. Move into your project folder:

   ```bash
   cd ~/code/your-project
   ```

2. Find your AI app's platform ID:

   | AI app | Platform ID | Status |
   | --- | --- | --- |
   | Claude Code | `claude-code` | Supported |
   | Cursor | `cursor` | Supported |
   | Codex | `codex` | Supported |
   | OpenCode | `opencode` | Supported |
   | Antigravity | `antigravity` | Supported |
   | VS Code | `vscode` | Supported |
   | Windsurf | `windsurf` | **Not auto-configured.** Catenext does not edit Windsurf's global config; add the MCP server yourself. |

3. Set up Catenext with **one** of these options.

   **Option A: terminal wizard (simplest)**

   ```bash
   catenext init
   ```

   The wizard asks for your chat language, work style, AI app(s), persona team, and repo facts. Catenext detects your commands and folder ownership and offers them as suggestions. **It never installs packages or runs project commands during setup.** You see every planned file and the estimated token change before anything is written. Your answers are saved to `.catenext/init-answers.yaml` (an existing file is never overwritten).

   Prefer one command for everything? `catenext start` runs `init`, `sync`, `index`, `doctor`, and `verify` in order.

   **Option B: let your AI assistant do the setup**

   ```bash
   catenext prompt bootstrap
   ```

   This only prints text; it writes nothing. Add `--lang <code>` (for example `--lang id` or `--lang pt-BR`) for a chat-language hint; instructions and persona stubs stay in English. Paste the output into your AI chat. The agent scans your repo read-only with `catenext detect --json`, drafts `.catenext/init-answers.yaml`, previews the result with `catenext init --answers .catenext/init-answers.yaml --dry-run`, and asks your permission before writing anything. See [Terminal or agent-assisted setup](docs/REFERENCE.md#terminal-or-agent-assisted-setup).

4. Check the setup (replace `claude-code` with your platform ID):

   ```bash
   catenext verify --platform claude-code
   catenext context verify
   ```

   `verify` checks MCP config, settings, and agent stubs. `context verify` checks that the saved repo context still matches the project. `✓` means ready; `!` (warning) and `✗` (error) explain what to fix. See [Troubleshooting](#11-troubleshooting).

### What `.catenext/config.yaml` looks like

`catenext init` creates this file in the project root. A small example (your file may contain more project context):

```yaml
schema_version: 2                 # Config format version this CLI understands
project_id: 00000000-0000-4000-8000-000000000000 # Local project ID, generated by init
project_name: my-project          # Display name in Catenext summaries
repo_name: my-project             # Short repo name on the task board
layout: polyrepo                  # polyrepo or monorepo
stack: [node, typescript]         # Detected or confirmed during setup
platforms: [codex]                # AI apps that get Catenext MCP setup

state_file: .catenext/catenext.sqlite # Optional; this is the default

retention:
  keep_recent_done_epics: 3       # Finished epics kept visible before archiving
  auto_archive_done: false        # Automatic archiving stays off unless you opt in

overrides:
  default_agent_alias: be         # Default persona; use one from your project
  default_role: backend           # Role of that persona
  max_scope_files: 8              # Max files per task (1–30, or null; <= 12–15 recommended)
```

Do not edit this file by hand; `catenext init` and `catenext sync` manage it, and `catenext config` validates it. Isolation is handled by your AI app (an IDE worktree or your current checkout); Catenext creates no worktrees or branches. Old `isolation` / `lease` keys are ignored, and `catenext sync --fix` removes them.

---

## 5. Build your code map

Run this once after step 4:

```bash
catenext index
```

Catenext reads your repository locally and stores a map of code files, symbols, imports, and Markdown documents (`.md`/`.mdx` headings and relative links) in SQLite. Agents use it through `code_map`, `find_files`, `symbol_references`, and `catenext graph` to find related code and docs quickly. It runs fully offline.

Run it again:

- after large code changes (small edits are re-indexed automatically when an agent queries the graph, and stale graphs auto-reindex after every approved `DONE` task; set `CATENEXT_NO_AUTO_REINDEX=1` to opt out);
- when `session_brief` says `Code graph index is stale`.

Want it fully automatic? `catenext index --install-hooks` re-indexes after every commit, checkout, and merge.

---

## 6. Connect your AI app (MCP mode)

"MCP mode" means your AI app is connected to Catenext and can call its tools directly.

1. **Quit your AI app completely**, then open it again.
2. If the app asks whether to allow or trust the `catenext` MCP server, choose **Allow / Trust**.
3. Open a **new chat from the project root** (the folder where you ran `catenext init`, not a subfolder).
4. Send:

   > Check the Catenext status for this project and help me get started.

Where Catenext writes the MCP config, and how to run the built-in `quick-start` prompt:

| AI app | Project config file | Run `quick-start` |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `/mcp__catenext__quick-start` |
| Cursor | `.cursor/mcp.json` | Ask in chat: *"Run Catenext quick-start"* |
| Codex | `.codex/config.toml` | Ask in chat |
| OpenCode | `opencode.jsonc` at the root by default (an existing `opencode.json`, `.opencode/opencode.jsonc`, or `.opencode/opencode.json` is reused) | Ask in chat |
| Antigravity | `.agents/mcp_config.json` | `/mcp:catenext:quick-start` |
| VS Code | `.vscode/mcp.json` | `/mcp.catenext.quick-start` |

You never need to edit these files yourself: `catenext init` and `catenext sync` manage them.

### What each app is allowed to do

The rules are the same everywhere: **only the orchestrator uses Catenext**, and **specialists get only the tools their brief needs**. Read-only specialists (`reviewer`, `docs`/`scribe`, `architect`) can still run the verify command but cannot edit files. How this is enforced depends on what each app supports:

| AI app | Specialists' tools | Read-only specialists | Catenext MCP for specialists | Confirmation for `catenext … approve` |
| --- | --- | --- | --- | --- |
| Claude Code | `tools:` allowlist in `.claude/agents/*.md` | `Read, Grep, Glob, Bash` (no Edit/Write) | Not listed, so not available | `ask` rules in `.claude/settings.json`; edits to `.mcp.json`, `.claude/settings*.json`, `.claude/agents/**`, `.catenext/**` plus `Read`/`Grep` of 30 secret `.env` patterns are denied (templates `.env.example`/`.sample`/`.template`/`.dist` stay accessible; deny beats allow, so unlisted `.env.<custom>` files remain readable) |
| Cursor | Inherit the parent agent | `readonly: true` | Cursor has no per-subagent tool list; stubs tell specialists not to call Catenext | Cursor's own tool-approval settings |
| Codex | `sandbox_mode` in `.codex/agents/*.toml` (Codex may keep the parent session's sandbox) | `sandbox_mode = "read-only"` | Inherited from the parent; stubs tell specialists not to call Catenext | Codex's own `approval_policy` |
| OpenCode | `permission` + `tools` frontmatter (OpenCode 1.x); `permissions` rules on OpenCode 2+ | `edit: deny`, shell allowed | Hidden (`catenext_*` disabled or denied) | The orchestrator agent asks before `catenext * approve *` |
| Antigravity | `tools` allowlist in `.agents/agents/*.md` | `read_file`, `run_command`, `send_message` (no `write_file`/`edit_file`); commands run in `sandbox` | Not in the allowlist, so not available | Antigravity's own command and MCP permission prompts |
| VS Code | `tools:` frontmatter in `.github/agents/*.md` | `read`, `search`, `execute` (no `edit`) | Not listed (only the orchestrator lists `catenext/*`) | Add a `chat.tools.terminal.autoApprove` rule such as `"catenext task approve": false` in your **User** settings (VS Code ignores it in workspace settings) |

On OpenCode, `init` and `sync` check `opencode --version` once and write the matching syntax; set `CATENEXT_OPENCODE_VERSION` to pick a version yourself.

In every app, approvals follow the same chat rule: only your explicit `1` (or `approve`) on the card shown counts, and Catenext's MCP tools never approve anything.

---

## 7. Check that MCP mode works

**a. Ask for a brief.** Run `quick-start` from the table above, or type:

> Run Catenext session_brief.

It works if the agent shows your project summary with ready tasks and pending approvals.

**b. Look at the server list.** In Claude Code, type `/mcp` and check that `catenext` is listed. Other apps have an MCP servers panel.

**c. It does not work if** the agent says it has no `catenext` tools, or only runs terminal commands. See [Troubleshooting](#11-troubleshooting).

---

## 8. Everyday workflow

Talk to the orchestrator in plain language:

- **Plan a feature:** *"Create a plan for a CSV export feature."*
- **Daily check:** *"What tasks or approvals are waiting today?"*
- **Review finished work:** *"Review the tasks waiting in NEEDS_REVIEW."*

### From idea to `main`

```text
1. You ask for a feature in chat
          │
          ▼
2. Orchestrator plans tasks (DRAFT)      ──► You reply 1 (approve the plan)
          │
          ▼
3. Orchestrator sends each specialist one brief;
   the specialist does the work, runs the checks, commits, and reports
          │
          ▼
4. Work is recorded (NEEDS_REVIEW)       ──► You reply 1 (approve the result)
          │
          ▼
5. Task is DONE (graph auto-reindexes;   ──► You decide separately: PR, merge, revise, or next
   nothing merged yet)
```

For tiny, low-risk changes (`<= 2 files, <= ~50 lines`, or trivial mechanical edits up to `3–4 files`), the orchestrator can edit directly without creating a task. When the final task of an epic reaches `DONE`, Catenext emits `epic_completed` and next steps (update `sync-board`, ask `@scribe` to check docs/changelog, start a fresh chat).

Need changes? Reply `2` with your feedback. The orchestrator sends the same specialist only the feedback and the commit it should build on, not the whole brief again.

For a full walkthrough with chat examples and FAQs, read the **[Beginner Workflow Guide](docs/WORKFLOW.md)**.

### Answering approval cards

When a plan (`DRAFT → TODO`) or a finished task (`NEEDS_REVIEW → DONE`) needs your sign-off, the orchestrator shows one **`APPROVAL NEEDED`** card and waits:

| Reply | Meaning |
| --- | --- |
| `1` | Approve this card |
| `2` | Ask for a revision (say what should change) |
| `3` | Skip to the next card (approves nothing) |

Good to know:

- **Agents never approve on their own.** Only your explicit reply counts.
- `1` applies **only to the card on screen**.
- Approving `NEEDS_REVIEW` records your decision. It never merges or pushes.
- Opening a pull request, pushing, or merging **always needs a separate request from you**.

---

## 9. Upgrading

Your data is kept across upgrades. The safe routine, in each project:

1. Back up the project database:

   ```bash
   catenext backup ./catenext-backup.sqlite
   ```

2. Install the latest version:

   ```bash
   npm install -g catenext@latest
   catenext --version
   ```

3. Refresh config, MCP entries, `CATENEXT.md`, `AGENTS.md`, and agent files (since 1.1.0, `sync` and `init` detect version changes and automatically refresh all managed artifacts across all 6 platforms while preserving unmanaged user files):

   ```bash
   catenext sync --platform claude-code --fix --yes
   ```

4. Check the result:

   ```bash
   catenext verify --platform claude-code
   catenext doctor
   ```

5. **Restart your AI app completely** so it starts the new `catenext` MCP server.

To go back, reinstall the previous version and run `catenext restore ./catenext-backup.sqlite --force`. Coming from a version before 1.0? Read the **[Upgrade Guide](docs/UPGRADE.md)** first: 1.0 removed the old worker commands and Catenext-managed worktrees. Release notes for every version are in the **[Changelog](CHANGELOG.md)**.

---

## 10. Command cheat sheet

Replace `<id>` with your platform ID from step 4.

| When | Command | What it does |
| --- | --- | --- |
| Install (once) | `npm install -g catenext` | Installs the `catenext` command |
| Set up (terminal) | `catenext init` | Interactive setup wizard |
| Set up everything at once | `catenext start` | Runs `init`, `sync`, `index`, `doctor`, `verify` |
| Set up (AI-assisted) | `catenext prompt bootstrap` | Prints a setup prompt for your AI chat |
| Check setup | `catenext verify --platform <id>` | Checks MCP config and agent stubs |
| Check repo context | `catenext context verify` | Compares saved context with the repo |
| Build code map | `catenext index` | Indexes files, symbols, and imports |
| Query the code map | `catenext graph <subcommand>` | `search`, `neighbors`, `impact`, `summary`, `map`, or `files` |
| Search local context | `catenext search <query>` | Searches docs, skills, tasks, epic summaries, and code (compact single-line plain text by default) |
| Daily summary | `catenext brief` | Ready tasks and pending approvals |
| Task board | `catenext board` | Active epics and tasks (`--all` includes finished ones) |
| Local web dashboard | `catenext ui` | Loopback dashboard (`127.0.0.1`) for the board, approvals, and **Settings & Health** |
| Delegate a task | `catenext task start <id>`, then `catenext task brief <id>` | Marks the task delegated and prints the brief (orchestrator only) |
| Send a revision | `catenext task brief <id> --delta` | Short brief with only the feedback, for a specialist that still has the task open |
| Record a result | `catenext task record <id> --commit <sha> --verify "<cmd: output>"` | Saves the specialist's report (→ `NEEDS_REVIEW`) |
| Back up | `catenext backup ./catenext-backup.sqlite` | Copies the project database |
| Upgrade the CLI | `npm install -g catenext@latest` | Updates the global command |
| Refresh a project | `catenext sync --platform <id> --fix --yes` | Refreshes MCP config and stubs |
| Tidy finished epics | `catenext epic archive --done` | Archives old finished epics (keeps the newest 3; undo with `catenext epic restore <id>`) |
| Diagnose | `catenext doctor` | Read-only health check |

---

## 11. Troubleshooting

Start with the read-only health check:

```bash
catenext doctor
```

| Problem | What to try |
| --- | --- |
| `catenext: command not found` | Open a new terminal. If it still fails, reinstall with `npm install -g catenext` and check that the npm global `bin` folder (see `npm prefix -g`) is in your `PATH`. |
| Node.js is too old | Install Node.js **22.16.0** or newer from [nodejs.org](https://nodejs.org/), then open a new terminal. |
| No `catenext` tools in the AI chat | Open the app from the **project root**, restart it completely, then run `catenext sync --platform <id> --fix --yes` and `catenext verify --platform <id>`. |
| `catenext verify` shows `!` or `✗` | Read the message next to it. Usually `catenext sync --platform <id> --fix --yes` followed by `catenext verify --platform <id>` fixes stub or MCP drift. |
| Approval rejected with `snapshot_changed` | The task changed after the card was shown. Ask the orchestrator: *"Show the latest approval card."* and answer the new card. |
| Any other error code | `catenext explain <code>` explains it and how to fix it (`catenext explain --list` shows all topics). |
| Git path errors on Windows | Install [Git for Windows](https://git-scm.com/download/win) and enable long paths: `git config --system core.longpaths true` (as Administrator). |
| Using Windsurf | Windsurf is not auto-configured. Add the `catenext` MCP server in Windsurf's settings yourself. |

Still stuck? [Open an issue](https://github.com/TenkuryuCode/catenext-cli/issues) and include the `catenext doctor` output. Never include passwords, tokens, or `.env` contents.

---

## 12. Mini glossary

| Term | Meaning |
| --- | --- |
| **Orchestrator** | Your main AI assistant in chat. It plans, delegates to specialists, and asks for your approval. |
| **Persona / subagent** | A specialist AI role (for example `be`, `fe`, `tester`, `reviewer`) that does one task and reports back. |
| **MCP mode** | Your AI app is connected to Catenext's local tool server. |
| **Task** | One concrete piece of work, e.g. *"add a CSV export button"*. |
| **Epic** | A group of related tasks for one bigger goal, e.g. *"CSV export feature"*. |
| **Brief** | The single message (`catenext task brief`) the orchestrator sends a specialist: goal, files, graph hints, contracts, verify command, rules, done-when, and report format. |
| **Approval card** | The `APPROVAL NEEDED` summary before a plan starts (`DRAFT → TODO`) or before finished work is accepted (`NEEDS_REVIEW → DONE`). Answer `1`, `2`, or `3`. |
| **Host-managed isolation** | Catenext creates no worktrees or branches; specialists work in the checkout their AI app gives them. |
| **Code graph / index** | A local map of files, symbols, and imports built by `catenext index`. |
| **PR (pull request)** | A request to review and merge code changes into a target branch. |

---

## 13. Links

- [Beginner Workflow Guide](docs/WORKFLOW.md): from zero to `main`, with chat examples and FAQs.
- [Token & Speed Proof](docs/BENCHMARKS.md): measured results, fixture limits, and how to run `catenext benchmark`.
- [Upgrade Guide](docs/UPGRADE.md): safe upgrade steps and what changed in each version.
- [Technical Reference](docs/REFERENCE.md): every CLI command, MCP tool, config option, and permission.
- [Changelog](CHANGELOG.md): release notes for every version.
- [Report an issue](https://github.com/TenkuryuCode/catenext-cli/issues)
- [MIT License](LICENSE)
