# Catenext Workflow: From Idea to Merged Code

This guide explains **how Catenext works day to day**, in plain language. Read it after installing Catenext with the [main README](../README.md).

---

## 1. Who does what?

Think of building a feature like renovating a house:

| Role | Everyday analogy | What it does |
| --- | --- | --- |
| **You** | **Owner** | Ask for features, approve plans and results, and decide when code lands on `main`. |
| **Orchestrator** | **Project manager** | Your main AI assistant in chat. Splits goals into tasks, briefs the specialists, and reports to you. It is the only agent that talks to Catenext. |
| **Persona / subagent** | **Specialist contractor** | A focused AI role such as `be` (backend), `fe` (frontend), `tester`, `reviewer`, or `scribe` (docs, read-only). It does one task from one brief and reports back. |
| **Catenext** | **Site office** | The local task board, rulebook, and code map the orchestrator works from (`.catenext/catenext.sqlite`). |

**Golden rule:** no plan starts and no task finishes without your explicit approval.

---

## 2. Set up your project (once)

There are two ways. Pick the one that feels easiest.

### Option A: terminal wizard

Inside your Git project, run:

```bash
catenext start   # runs init, sync, index, doctor, verify in one flow
```

(`catenext init` alone runs only the setup wizard.) The wizard asks for:

1. **Chat language** (for example `en`, `id`, `pt-BR`). Agents answer you in this language; their internal rules stay in English for reliability.
2. **Work style**: `lean`, `balanced`, or `thorough`.
3. **Your AI app(s)**: `claude-code`, `cursor`, `codex`, `opencode`, `antigravity`, or `vscode`.
4. **Persona team** that fits your repository's stack and layout.
5. **Repo facts.** For an existing repo, Catenext suggests the detected stack, commands, and folder ownership; type `use`, `skip`, or edit them. It **never runs project commands during setup**. For a new, empty project it can interview you about requirements, suggest stacks with trade-offs, record the choice as an ADR, and plan a starting skeleton (web, browser extension, or Android APK presets).

Before writing anything, Catenext lists every file it will create or change and the estimated token cost. After you confirm, it saves your answers to `.catenext/init-answers.yaml` (an existing file is kept).

`catenext start --preset solo|team|strict` picks sensible defaults in one go and ends with a ready-to-paste first task prompt.

### Option B: let your AI assistant set it up

1. In your terminal:

   ```bash
   catenext prompt bootstrap
   ```

   Add `--lang <code>` (such as `--lang id`) for a chat-language hint. The command only prints text.

2. Paste the output into your AI chat.
3. The agent runs the read-only `catenext detect --json`, drafts `.catenext/init-answers.yaml`, and shows a preview with `catenext init --answers .catenext/init-answers.yaml --dry-run`.
4. The agent **must ask your permission** before installing anything or writing files.

### Check right after setup

```bash
catenext verify --platform <your-platform-id>
catenext context verify
catenext doctor --deep
catenext index --install-hooks
```

Then **restart your AI app completely**, open a **new chat from the project root**, and send:

> Check the Catenext status for this project and help me get started.

---

## 3. Everyday flow: from idea to `main`

```text
1. You ask for a feature in chat
   ("Add CSV export to the reports page")
          │
          ▼
2. Orchestrator plans an epic + DRAFT tasks
   ──► Plan card: 1) approve · 2) revise · 3) next
   ──► You reply: 1
          │
          ▼
3. Tasks move to TODO. The orchestrator sends each specialist
   (be, fe, tester, …) one complete brief. The specialist does the work
   and replies with a REPORT (branch, commit, verify output).
          │
          ▼
4. The report is recorded (NEEDS_REVIEW)
   ──► Review card: 1) approve · 2) revise · 3) next
   ──► You reply: 1 (or 2 + feedback)
          │
          ▼
5. Approved task is DONE. Nothing is merged or pushed automatically.
          │
          ▼
6. The orchestrator asks separately how to land it:
   open a PR, merge, revise, or next
```

### Each step, with examples

#### Step 1: ask for a feature

Talk to the orchestrator normally:

> *"I want CSV export for monthly reports. Please plan it first."*

#### Step 2: approve the plan (`DRAFT → TODO`)

For small, isolated edits (`<= 2 files, <= ~50 lines`, or trivial mechanical edits up to `3–4 files`), the orchestrator can apply the change directly instead of creating an epic. For ambiguous or risky work, it discusses 2–3 options and trade-offs with one recommendation before drafting tasks.

The orchestrator does not start editing code. It first checks the code map to find the files involved, then creates an epic with `DRAFT` tasks. Each task lists its files, the checks to run, its persona, and what it depends on. For a new app it may also save a multi-epic roadmap. Then it shows one card at a time:

```text
APPROVAL NEEDED
Task: <uuid> — Add CSV export API endpoint
Transition: DRAFT → TODO
1) approve · 2) revise · 3) next
```

- **`1`** approves this task.
- **`2`** plus feedback changes the plan (*"2, split validation into its own test task"*).
- **`3`** moves on without approving.

#### Step 3: specialists work from one brief each

Once a task is `TODO`, the orchestrator delegates it:

1. `catenext task start <task_id>` marks the task `IN_PROGRESS` and records who received it.
2. `catenext task brief <task_id>` prints one self-contained brief: goal, working folder (for polyrepo setups), files, graph hints, contracts, the verify command, rules, the done-when list, and the report format. The orchestrator sends it to the specialist word for word.
3. The specialist works inside the listed files, runs the verify command, commits on its branch, and replies with a `REPORT`. It never runs `catenext` and never re-explores the repo. If something is missing, it replies `ASK: …` instead of guessing.
4. The orchestrator checks the branch and verify output itself, then records the report with `catenext task record <task_id>`. An `ASK` becomes `catenext task block`; a dead session is undone with `catenext task reset`.

The brief also carries a few fixed safety rules: inspect Git changes compactly, run every command from the working folder, and never stash, push, merge, rebase, reset, or approve.

#### Step 4: approve the result (`NEEDS_REVIEW → DONE`)

The recorded task shows the commit, the changed files (read from Git), and the real verify output. The orchestrator turns that into a review card:

- **`1`** if it looks good.
- **`2`** plus feedback if something needs fixing.
- **`3`** to decide later.

**How revisions work:** the task goes back to the same specialist. If that specialist's session is still open, the orchestrator sends a short follow-up (`catenext task brief <task_id> --delta`) with only your feedback and the branch and commit to build on, so nothing is repeated. Otherwise a fresh specialist gets the full brief.

#### Steps 5 and 6: you decide how it lands

Replying `1` on `NEEDS_REVIEW` marks the task `DONE`, unlocks tasks that depend on it, and automatically refreshes a stale code graph (best-effort, respecting `CATENEXT_NO_AUTO_REINDEX`). When the final task of an epic completes, Catenext also reports `epic_completed` and next steps (update `sync-board`, ask `@scribe` to check `CHANGELOG.md`, and start a fresh chat session). The orchestrator then asks how to land the work:

- **open a pull request**,
- **merge**,
- **revise** further, or
- **next**.

Approving a card **never** pushes, merges, tags, or publishes anything by itself.

---

## 4. Isolation: who works where

Catenext creates no worktrees, branches, or locks. Your AI app decides where each specialist works: an IDE-managed worktree or your current checkout. A few rules keep parallel work safe:

- **One owner per file at a time.** Tasks that run in parallel should list different files.
- **Run these one after another** (or in separate worktrees): tasks that install packages or change lockfiles, write shared build output (`dist/`, `.next`, TypeScript caches), or use the same local test database or port.
- **Check checkouts with plain Git:** `git worktree list`, `git status`.
- **Polyrepo:** the brief's `WORKDIR` line tells the specialist which repository folder to run commands in.

---

## 5. Keeping context lean

- **One brief per task.** Everything the specialist needs arrives in one message. `--max-bytes` (default 3000) keeps it small: when space runs out, the least important parts (extra rules, then contracts, then graph hints) are shortened first, and the goal, files, verify command, and safety rules are never cut.
- **Short revisions.** `catenext task brief <id> --delta` sends only what changed.
- **Read one symbol, not one file.** The orchestrator uses `read_symbol` to read a single function or class instead of a whole file.
- **Fresh code & docs map.** `catenext index` covers both code and Markdown (`.md`/`.mdx` headings and links). Graph queries re-index small changes automatically, approvals auto-reindex stale graphs after `DONE`, and `catenext index --install-hooks` keeps it fresh after every commit, checkout, and merge.
- **Small tasks & session rotation.** Set `overrides.max_scope_files` (1–30, or `null`; <= 12–15 recommended) in `.catenext/config.yaml` to keep tasks focused, and start a fresh chat after each finished epic, major context shift, or version-upgrade `sync`.
- **Section-level documents.** Working documents such as `sync-board` and `blueprint` can be updated or archived one Markdown section at a time.

### Watching progress

- `catenext board --status todo,needs_review --watch` shows the board live in your terminal.
- `catenext ui` opens a loopback-only local dashboard (`127.0.0.1`) in your browser with the board, approval actions, and a **Settings & Health** tab.
- `catenext explain <topic>` explains any error code or term.
- `catenext doctor` checks layer boundaries, file sizes, and folder ownership against your personas (`--deep` also checks other MCP servers and Git hooks).

### Tidying finished work

When finished epics pile up:

```bash
catenext epic archive --done
```

This archives finished epics and keeps the 3 newest visible. **Nothing is deleted:** epic summaries stay searchable, and `catenext epic restore <id>` brings any epic back.

If a specialist's session died mid-task, return the task to the queue with `catenext task reset <task_id>`.

---

## 6. Beginner FAQ

**1. Why isn't my change on `main` after I approved it?**
Approval records your decision; it never merges or pushes. The orchestrator asks you separately whether to open a PR or merge.

**2. Do I need to learn tool names like `session_brief` or `task brief`?**
No. Talk to the orchestrator normally, or use your app's `quick-start`, `status`, or `plan-epic` prompt.

**3. What if a task changes while I'm looking at its card?**
Each card carries a snapshot of the task. If anything changed, approval stops with `snapshot_changed` and you get a fresh card to decide on.

**4. Will upgrading wipe my tasks?**
No. Your database (`.catenext/catenext.sqlite`) is kept. Back it up first, then run `catenext sync --platform <id> --fix --yes` to refresh agent files. See the [Upgrade Guide](UPGRADE.md).

**5. When should I run `catenext context verify`?**
Right after setup, and whenever you change `.catenext/init-answers.yaml` (commands, folder ownership, or the docs list), to confirm the saved repo context still matches the repository.

**6. A specialist asked a question instead of finishing. What now?**
That is an `ASK` (`ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>`). The orchestrator marks the task blocked and passes the question to you. Answer it, and the task continues with `catenext unblock <task_id>`.

---

## Next reading

- [Main README & quick start](../README.md)
- [Upgrade Guide](UPGRADE.md)
- [Technical Reference (CLI & MCP)](REFERENCE.md)
