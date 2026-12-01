# Catenext Workflow: From Zero to Merged Code (v0.25.1)

This guide explains **how Catenext works day to day** in plain language. Read this after installing Catenext from the [main README](../README.md).

---

## 1. Who does what?

Think of building a feature like renovating a house:

| Role in Catenext | Everyday analogy | What it does |
| --- | --- | --- |
| **You (Human)** | **Project owner** | Requests features, approves plans and results, and decides when code lands on `main`. |
| **Orchestrator** | **Project manager** | Your main AI assistant in chat. Breaks goals into tasks, delegates to specialists, and reports to you. |
| **Persona / Subagent** | **Specialist contractor** | Focused AI role — for example `be` (backend), `fe` (frontend), `tester` (tests), or `reviewer` (code review). |
| **Epic Worktree** | **Isolated workshop** | A separate Git checkout for one epic so your `main` branch stays clean while agents work. |

**Golden rule:** No plan starts and no task finishes without your explicit approval.

---

## 2. Step 0 — Set up your project (once per project)

In `v0.25.0`, there are **two ways** to set up a project. Pick whichever feels easiest.

### Option A: Terminal wizard (simplest)

Inside your Git project folder, run:

```bash
catenext init
```

The wizard walks you through:

1. **Chat language** (e.g. `en`, `id`, `pt-BR`) — internal agent rules stay English for reliability, while Q&A with you follows your language.
2. **Work style** (`balanced`, `fast`, or `careful`).
3. **Your AI app(s)** (`claude-code`, `cursor`, `codex`, `opencode`, `antigravity`, or `vscode`).
4. **Persona team** matching your repository.
5. **Repo facts** (languages/stack, test/build/lint commands, folder ownership). Catenext suggests detected values and **never executes project commands during init**. Type `use` to accept suggestions, `skip` to ignore them, or customize fields.
6. **Isolation mode** (fresh `v0.25.0` projects default to `epic`).

Before writing anything, Catenext shows every planned file and estimated token delta. After you confirm, it saves `.catenext/init-answers.yaml` (without overwriting an existing answers file).

### Option B: AI-assisted setup before MCP is connected

If you want your AI assistant to inspect the project and draft the setup for you:

1. Run in your terminal:

   ```bash
   catenext prompt bootstrap
   ```

   (Add `--lang <code>` such as `--lang id` if you want a chat-language hint.) This only prints text — it writes nothing.

2. Paste the output into your AI chat.
3. The agent runs read-only `catenext detect --json`, prepares `.catenext/init-answers.yaml`, and shows a preview via `catenext init --answers .catenext/init-answers.yaml --dry-run`.
4. The agent **must ask your permission** before installing anything or writing files.

### Verify right after setup

```bash
catenext verify --platform <your-platform-id>
catenext context verify
catenext index
```

Then **restart your AI app completely**, open a **new chat from the project root folder**, and send:

> Check the Catenext status for this project and help me get started.

---

## 3. Everyday flow: from idea to `main`

Here is the full lifecycle of a feature in Catenext `v0.25.1`:

```text
1. You ask for a feature in chat
   ("Add CSV export to the reports page")
          │
          ▼
2. Orchestrator plans an Epic + DRAFT tasks
   ──► Shows Plan Approval Card: 1) approve · 2) revise · 3) next
   ──► You reply: 1
          │
          ▼
3. Tasks move to TODO; specialist agents (be, fe, tester, ...)
   work sequentially inside the epic's isolated worktree (main is untouched)
          │
          ▼
4. Task finishes with verification notes (NEEDS_REVIEW)
   ──► Shows Review Approval Card: 1) approve · 2) revise · 3) next
   ──► You reply: 1 (or 2 + feedback to revise)
          │
          ▼
5. Approved handoff merges into the epic integration branch (NOT main)
   (The next task in the same epic builds on top of that integration branch)
          │
          ▼
6. All tasks in the epic are DONE (INTEGRATE READY)
   ──► Orchestrator asks separately: open a PR, merge to main, revise, or hold?
```

### Each step with real examples

#### Step 1 — Ask for a feature

Talk normally to the orchestrator:

> *"I want to add CSV export for monthly reports. Please plan it first."*

#### Step 2 — Approve the plan (`DRAFT → TODO`)

The orchestrator does not jump straight into editing code. It creates tasks in `DRAFT` and shows a card:

```text
APPROVAL NEEDED
Task: <uuid> — Add CSV export API endpoint
Transition: DRAFT → TODO
1) approve · 2) revise · 3) next
```

- Reply **`1`** to approve starting that task.
- Reply **`2`** with feedback if the plan should change (e.g. *"2, split validation into a separate test task"*).
- Reply **`3`** to skip to the next pending card without approving.

#### Step 3 — Specialists work in an isolated checkout

Once approved (`TODO`), the orchestrator delegates to specialists (`be`, `fe`, `tester`, etc.) — optionally printing a ready-to-paste delegation brief with `catenext task brief <task_id>`:

- **Automatic context on claim (`v0.25.1`):** `claim_task` auto-includes a priority-truncated `context_pack` (epic summary, `sync-board` excerpt, skills, and code-graph slice with fallback seeds) so specialists start with the right files immediately.
- **In `epic` mode (default for fresh `v0.25.0+` projects):** all tasks in one epic share **one managed epic worktree** sequentially. Your `main` branch is never dirtied mid-feature.
- **Parallel epics:** if you run two unrelated epics at the same time, each epic gets its own isolated checkout (up to `isolation.max_worktrees`, default `2`).

#### Step 4 — Approve the result (`NEEDS_REVIEW → DONE`)

When a specialist finishes and attaches verification output (such as `pnpm test`), the task moves to `NEEDS_REVIEW`. The orchestrator presents another approval card with changed-file and test evidence:

- Reply **`1`** if it looks good.
- Reply **`2`** with feedback if something needs fixing (revisions reuse the same task).
- Reply **`3`** to decide later.

#### Steps 5 & 6 — Epic integration branch, then your decision on `main`

Replying `1` on `NEEDS_REVIEW` integrates that task's exact commit into the **epic integration branch** — not `main`.

Only after **every task** in the epic is `DONE` does the orchestrator report **`INTEGRATE READY`** and ask you separately how to land it:

- **Open a Pull Request (PR)**, or
- **Merge into `main`**, or
- **Revise** further, or
- **Wait / next**.

Approving a task card (`1`) **never** automatically pushes, merges, tags, or publishes anything.

---

## 4. Fresh `v0.25.0` projects vs existing projects

| Project type | Default isolation mode | How it works |
| --- | --- | --- |
| **New project** (`catenext init` in `v0.25.0`) | **`epic`** (default) | One managed worktree per epic, reused sequentially across its tasks. Saves disk space (`node_modules` isn't duplicated per small task) and keeps integration clean. |
| **Existing project** (config from `< 0.25.0` without `isolation`) | **`task`** (preserved) | Separate worktrees for parallel tasks. Upgrading to `v0.25.0` never forces an existing project to switch modes. |

Inspect active checkouts read-only at any time:

```bash
catenext worktree list
catenext worktree status
```

---

## 5. Keeping context lean over time (`v0.25.1`)

- **Auto micro-reindex & targeted graph lookups:** graph queries (`code_map`, `find_files`, `symbol_references`, `graph_neighbors`, `graph_impact`) automatically run a fast git-aware micro-reindex for small dirty-file edits and use SQLite schema v16 `symbols_fts` so agents stay fresh without full re-indexes.
- **Task slicing guardrail:** set `overrides.max_scope_files` (`1–20`, or `null`) in `.catenext/config.yaml` to keep each task focused on a small set of files, and rotate long chats between epics.
- **Section-level document updates:** working docs like `sync-board` and `blueprint` can be updated or archived per Markdown section via `save_document`, avoiding noisy full-document rewrites.
- **Archiving completed epics:** when finished epics pile up on your board, run:

  ```bash
  catenext epic archive --done
  ```

  This soft-archives completed epics while keeping the 3 most recent ones visible by default. **Nothing is deleted:** epic summaries stay searchable via `search_context`, and you can restore any epic anytime with `catenext epic restore <id>`.

---

## 6. Beginner FAQ

**1. Why aren't the changes on `main` right after I reply `1` to `NEEDS_REVIEW`?**
In `epic` mode (`v0.25.0`), approving a task merges it into the **epic integration branch** first. Landing on `main` (via PR or merge) happens only after the entire epic is done and you explicitly authorize it.

**2. Do I have to memorize MCP tool names like `session_brief` or `claim_task`?**
No. Just chat normally with the orchestrator, or use your app's `quick-start` / `status` / `plan-epic` slash prompt.

**3. What if a task changes while I'm reviewing an approval card?**
Catenext checks the card's snapshot hash (`--if-snapshot`). If anything mutated meanwhile, approval fails safely with `snapshot_changed` so you can review the updated card before deciding.

**4. Will upgrading to `v0.25.1` wipe my tasks or break my setup?**
No. Your database (`.catenext/catenext.sqlite`) migrates automatically to schema v16 and your existing `task` isolation config stays intact. See the [Upgrade Guide](UPGRADE.md) for the exact 4-step update.

**5. When should I run `catenext context verify`?**
Right after setup or whenever you update `.catenext/init-answers.yaml` (commands, folder ownership, or docs index), to confirm your recorded repo context still matches the repository.

---

## Next reading

- [Main README & quick start](../README.md)
- [Upgrade Guide (v0.24.x / v0.25.0 → v0.25.1)](UPGRADE.md)
- [Technical Reference (CLI & MCP)](REFERENCE.md)
