# Catenext Workflow: From Zero to Merged Code (v0.26.5)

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

In `v0.26.5`, there are **two ways** to set up a project. Pick whichever feels easiest.

### Option A: Terminal wizard (simplest)

Inside your Git project folder, run:

```bash
catenext start   # runs init, sync, index, doctor, verify in one safe flow (or run catenext init)
```

The wizard walks you through:

1. **Chat language** (e.g. `en`, `id`, `pt-BR`) — internal agent rules stay English for reliability, while Q&A with you follows your language.
2. **Work style** (`balanced`, `fast`, or `careful`).
3. **Your AI app(s)** (`claude-code`, `cursor`, `codex`, `opencode`, `antigravity`, or `vscode`).
4. **Persona team** matching your repository (stack- and layout-aware personas with clean-code rules).
5. **Repo facts & greenfield setup** — for existing repos, Catenext suggests detected stack, commands, and folder ownership (**never executing project commands during init**; type `use`, `skip`, or customize). For new/empty projects, `init` can run a requirements interview, suggest stacks with trade-offs (+ custom ADR), set an explicit `polyrepo`/`monorepo` layout, and plan clean-code/security baselines plus web, browser extension, or APK scaffold presets.
6. **Isolation mode** (fresh projects default to `inplace` with `max_parallel: 2` and `epic_branch: true`; `epic` and `task` are also supported).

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
catenext doctor --deep
catenext index --install-hooks
```

Then **restart your AI app completely**, open a **new chat from the project root folder**, and send:

> Check the Catenext status for this project and help me get started.

---

## 3. Everyday flow: from idea to `main`

Here is the full lifecycle of a feature in Catenext `v0.26.3`:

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

The orchestrator does not jump straight into editing code. It plans an epic + `DRAFT` tasks (using `catenext epic templates` / `task templates`, or a multi-epic roadmap saved to `sync-board` for greenfield apps) and shows a card:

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
- **In `epic` mode (default for fresh projects):** all tasks in one epic share **one managed epic worktree** sequentially. Your `main` branch is never dirtied mid-feature.
- **Parallel epics:** if you run two unrelated epics at the same time, each epic gets its own isolated checkout (up to `isolation.max_worktrees`, default `2`).
- **In `inplace` mode (`v0.26.3` default for fresh init):** coding tasks work in the root checkout without worktrees on a per-epic staging branch (`catenext/epic/<epic_id>/integration` when `epic_branch: true`), allowing up to `max_parallel` (default `2`) concurrent coding tasks in the same epic when their `scope_files` are non-empty and disjoint. Worktree flags are rejected, and out-of-scope changes emit non-blocking warnings on `catenext done`.

#### Step 4 — Approve the result (`NEEDS_REVIEW → DONE`)

When a specialist finishes, it runs `catenext run <task_id> --lease <lease_id>` (scope check, lint, build, and the approved `verify_command`; v0.27.0) and hands off with the passing run as evidence, or attaches verification output (such as `pnpm test`) itself. The task moves to `NEEDS_REVIEW`. Optionally run `catenext review test-scoped <task_id>` or `catenext brief --test-scoped` to re-run targeted tests at the handoff SHA on a clean worktree. The orchestrator presents an approval card with changed-file and test evidence:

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

## 4. Isolation modes

| Mode | How it works |
| --- | --- |
| **`epic`** (default for new projects) | One managed worktree per epic, reused sequentially across its tasks. Independent epics can use separate worktrees. |
| **`task`** | Separate worktrees per task, allowing parallel tasks when their scopes do not overlap. |
| **`inplace`** (`v0.26.3` default) | Uses the root checkout without worktrees on a per-epic staging branch (`epic_branch: true`), supporting up to `max_parallel` (default `2`) disjoint-scope coding tasks per epic. |

Existing projects keep their configured mode when upgraded. `init` and `sync` do not switch a project's isolation mode implicitly.

### When to stay on `inplace` vs switch to `epic` / `task` (worktree)

Even when `scope_files` are 100% disjoint, parallel `inplace` tasks share the same root directory. Use this quick rule of thumb:

| Scenario | Recommended isolation | Why |
| --- | --- | --- |
| Solo or 2 fast, disjoint source/test edits with isolated unit tests | **`inplace`** (`max_parallel: 2`) | Zero extra disk usage or `node_modules` installs; fast staging on `catenext/epic/<id>/integration`. |
| Parallel tasks that install packages (`pnpm install` / lockfiles) or run full builds writing to shared `dist/` / `.next` / TypeScript caches | **`epic`** or **`task`** (worktree) | Separate directories prevent lockfile races and build-artifact collisions. |
| Parallel tasks hitting the same local test DB file or fixed localhost port | **`task`** worktree (or `inplace` with `max_parallel: 1`) | Avoids database lock contention and port conflicts during concurrent test runs. |
| Running two independent epics at the same time | **`epic`** (worktree) | `inplace` scopes parallel work to one active epic at a time. |

Inspect active checkouts read-only at any time:

```bash
catenext worktree list
catenext worktree status
```

---

## 5. Keeping context lean & monitoring (`v0.27.0`)

- **One command to check a task (`v0.27.0`):** `catenext run <task_id> --lease <lease_id>` runs scope, lint, build, and the approved `verify_command`, keeps full logs in `.catenext/runs/`, and returns a compact PASS/FAIL; `catenext done` without `--verify` reuses a matching passing run as evidence.
- **Token intelligence & parallel `inplace` safety (`v0.26.6`):** use `read_symbol` to read a single function/class instead of whole files, rely on automatic compact `symbol_diff` summaries (`<300` tokens) in dependent `context_pack` payloads and smart failing verify log truncation (`truncateVerifyOutput`), and let parallel `inplace` claims automatically guard against conflicting `verify_command`s (blocking package installs / DB migrations, warning on unscoped full suites).
- **Dynamic MCP roots, flexible `mcp:` config & beginner UX (`v0.26.5`):** use `--preset solo|team|strict` in `catenext start` for one-step setup with a ready-to-paste *First Task Prompt*, tune exposed MCP tools via `mcp:` in `.catenext/config.yaml` (or visually in the **Settings & Health** tab of `catenext ui`), add custom repo prompts in `.catenext/prompts/*.md` with `completion/complete`, and let MCP track workspace switches automatically via `roots/list`.
- **Smart global agent setup & leaner prompts (`v0.26.4`):** when setting up Antigravity/Gemini, Claude Code, or OpenCode, Catenext checks your existing global agents first and recommends reusing them or creating new ones. On Antigravity, prompts are 51%–66% lighter (`balanced` or `lean`) and you can optionally share agents and skills globally with `--global`.

- **Auto micro-reindex & git hooks:** graph queries (`code_map`, `find_files`, `symbol_references`, `graph_neighbors`, `graph_impact`) and `session_brief` run fast incremental re-indexes; install `catenext index --install-hooks` (`post-commit`, `post-checkout`, `post-merge`, chaining existing hooks) to keep the graph fresh automatically.
- **Board UX, read-only dashboard & error help:** inspect progress with `catenext board --status todo,needs_review --watch`, launch the read-only local web dashboard with `catenext ui`, or look up any error code or term with `catenext explain <topic>`.
- **Architecture & ownership guardrails:** `catenext doctor` checks layer boundaries, file/class size limits, and `folder_map` ownership drift against personas (`--deep` also probes third-party MCP servers and hooks).
- **Task slicing guardrail:** set `overrides.max_scope_files` (`1–20`, or `null`) in `.catenext/config.yaml` to keep each task focused on a small set of files, and rotate long chats between epics.
- **Lease recovery (`v0.26.1`):** leases default to 10 minutes and `lease.ttl_minutes` can set a value from 1 to 120. Orchestrators/humans can release an active lease with `catenext release <task_id> --force`; the command checks the expected expiry and records an audit event.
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

**4. Will upgrading to `v0.26.5` wipe my tasks or change my setup?**
No. Your database (`.catenext/catenext.sqlite`) is preserved, and your existing isolation mode stays intact. See the [Upgrade Guide](UPGRADE.md) for the update steps and the new opt-in `inplace` mode.

**5. When should I run `catenext context verify`?**
Right after setup or whenever you update `.catenext/init-answers.yaml` (commands, folder ownership, or docs index), to confirm your recorded repo context still matches the repository.

---

## Next reading

- [Main README & quick start](../README.md)
- [Upgrade Guide (through v0.26.5)](UPGRADE.md)
- [Technical Reference (CLI & MCP)](REFERENCE.md)
