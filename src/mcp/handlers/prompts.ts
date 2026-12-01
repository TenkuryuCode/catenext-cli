import { IdSchema } from "@catenext/shared";
import { sanitizeDisplayText } from "../../core/approval-policy.js";
import { isPlainObject, JSONRPC_INVALID_PARAMS } from "./protocol.js";
import type { GetPromptResult, HandlerResult, McpPrompt, McpPromptArgument } from "./types.js";

interface PromptSpec {
  name: string;
  title: string;
  description: string;
  resultDescription: string;
  arguments: McpPromptArgument[];
  buildLines: (args: Record<string, string>) => (string | undefined)[];
}

function renderPrompt(spec: PromptSpec, args: Record<string, string>): GetPromptResult {
  const text = spec
    .buildLines(args)
    .filter((line): line is string => line !== undefined)
    .join("\n");
  return {
    description: spec.resultDescription,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text,
        },
      },
    ],
  };
}

/** Single-line, control-char-free rendering of an untrusted argument for the split notice. */
function quoteWord(value: string | undefined): string {
  return sanitizeDisplayText(value ?? "", 120);
}

/** Shown when a goal is present: clients may split slash-command text on whitespace. */
const FULL_TEXT_HINT =
  "If the user's full typed command text is visible and differs from these arguments, prefer it as the goal; confirm with the user if still unclear.";

const PROMPT_SPECS: PromptSpec[] = [
  {
    name: "kickoff-brainstorm",
    title: "Kickoff Brainstorm",
    description:
      "Run an orchestrator-led cross-agent kickoff brainstorm and record shared contracts in sync-board.",
    resultDescription: "Orchestrator-led cross-agent kickoff brainstorm workflow",
    arguments: [
      {
        name: "goal",
        description: "Feature or epic goal to align on before parallel work.",
        required: true,
      },
      {
        name: "personas",
        description: "Comma-separated persona aliases involved (e.g. be,fe,reviewer).",
        required: false,
      },
      {
        name: "epic_id",
        description: "Optional Catenext epic UUID for context.",
        required: false,
      },
    ],
    buildLines: (args) => {
      const epicSplit = Boolean(args.epic_id) && !IdSchema.safeParse(args.epic_id).success;
      const personas = (epicSplit ? undefined : args.personas) || "involved personas";
      const header = args.goal
        ? `Run a Catenext kickoff brainstorm for: ${args.goal}`
        : "No `goal` argument was provided for the Catenext kickoff brainstorm.";
      const stepsHeading = args.goal
        ? "Steps:"
        : "Ask the user what feature or epic goal they want to align on (or inspect `session_brief` / `get_project_board` for active epics and tasks), then proceed with:";
      return [
        header,
        epicSplit
          ? `Note: arguments look split on whitespace (goal="${quoteWord(args.goal)}", personas="${quoteWord(args.personas)}", epic_id="${quoteWord(args.epic_id)}"); ignoring personas and epic.`
          : undefined,
        args.goal ? FULL_TEXT_HINT : undefined,
        args.epic_id && !epicSplit ? `Epic: ${args.epic_id}` : undefined,
        `Personas: ${personas}`,
        "",
        stepsHeading,
        "1. Call session_brief and read catenext://documents/sync-board (get_document).",
        '2. Before drafting tasks, inspect `graph_summary` / `code_map` (run `catenext index` if stale) and `search_context` (`sources: ["code", "document"]`).',
        "3. Align on shared decisions, API/schema contracts, and open asks across the involved personas.",
        "4. Save compact outcomes to slug `sync-board` via save_document (no secrets, no code dumps, paths only).",
        "5. Inspect active worktrees via worktree_status and confirm DRAFT/TODO tasks (with `scope_files`, `doc_refs`, `verify_command`), dependencies, and isolated worktree boundaries before delegating.",
      ];
    },
  },
  {
    name: "rc-review",
    title: "Release Candidate Review",
    description:
      "Review a completed task handoff or release candidate for correctness, scope, and verification evidence (prefer MCP --role reviewer).",
    resultDescription: "Review a Catenext task handoff or release candidate",
    arguments: [
      {
        name: "task_id",
        description: "Task UUID in NEEDS_REVIEW (or target task to inspect).",
        required: true,
      },
      {
        name: "focus",
        description: "Optional review focus (e.g. security, tests, contracts).",
        required: false,
      },
    ],
    buildLines: (args) => {
      const header = args.task_id
        ? `Review Catenext task ${args.task_id}.`
        : "No `task_id` argument was provided for the Catenext release candidate review.";
      const stepsHeading = args.task_id
        ? "Steps:"
        : "Ask the user which task UUID they want to review (or call `get_project_board` / `session_brief` to list tasks in `NEEDS_REVIEW`), then proceed with:";
      const step1 = args.task_id
        ? `1. Inspect task details via get_project_board (task_id: ${args.task_id}), check worktree_status for dirty/ahead state or overlaps, and read catenext://handoffs/${args.task_id}.`
        : "1. Inspect task details via get_project_board (task_id), check worktree_status for dirty/ahead state or overlaps, and read catenext://handoffs/{task_id}.";
      return [
        header,
        args.focus ? `Focus: ${args.focus}` : undefined,
        "",
        stepsHeading,
        step1,
        "2. Verify scope adherence, changed files, test/lint/typecheck evidence, and that no credentials or secrets were exposed.",
        "3. If issues exist, request revision on the same task with actionable feedback; otherwise submit review_pull_request recommendation or present the APPROVAL NEEDED card for human confirmation (catenext review approve).",
      ];
    },
  },
  {
    name: "docs-hygiene",
    title: "Docs Hygiene",
    description:
      "Audit and tidy Catenext project documents (blueprint, orchestrator, permissions, sync-board).",
    resultDescription: "Audit and tidy Catenext project documents",
    arguments: [
      {
        name: "slugs",
        description:
          "Optional comma-separated document slugs to focus on (default: blueprint, orchestrator, permissions, sync-board).",
        required: false,
      },
    ],
    buildLines: (args) => {
      const targets = args.slugs || "blueprint, orchestrator, permissions, sync-board";
      return [
        `Run Catenext docs hygiene for: ${targets}`,
        "",
        "Steps:",
        "1. List project documents via get_project_context and read target slugs (catenext://documents/{slug}).",
        "2. Drop or merge stale/duplicate slugs, keep one topic per doc (titles <= 120 chars), and ensure no secrets or code dumps.",
        "3. Update documents via save_document using expected_version.",
        "4. Report kept, merged, archived, and open questions without rewriting task handoff history.",
      ];
    },
  },
  {
    name: "quick-start",
    title: "Quick Start",
    description:
      "Onboard onto a Catenext repo in plain language, inspect current state, and suggest 1-2-3 next actions.",
    resultDescription: "Beginner-friendly Catenext onboarding and next-step guide",
    arguments: [
      {
        name: "goal",
        description: "Optional goal or feature you want to work on.",
        required: false,
      },
    ],
    buildLines: (args) => [
      args.goal
        ? `Start a Catenext session for goal: ${args.goal}`
        : "Start a Catenext onboarding check for this repository.",
      "",
      "Steps:",
      "1. Call session_brief and get_project_context to inspect pending_approvals, active epics/tasks, personas, and project docs.",
      "2. Explain the repository state in the user's language using plain terms (no jargon or raw JSON dumps).",
      args.goal
        ? "3. Suggest 1-2-3 concrete next actions to kick off the goal (after presenting any pending human approvals)."
        : "3. Suggest 1-2-3 concrete next actions (e.g., review pending approvals, claim a ready TODO task, or plan a new epic).",
    ],
  },
  {
    name: "status",
    title: "Project Status",
    description:
      "Check pending human approvals, ready/in-progress/blocked tasks, and active worktrees.",
    resultDescription: "Daily Catenext board, approval, and worktree status check",
    arguments: [
      {
        name: "epic_id",
        description: "Optional Catenext epic UUID to filter the project board.",
        required: false,
      },
    ],
    buildLines: (args) => [
      args.epic_id
        ? `Check Catenext project status for epic ${args.epic_id}.`
        : "Check current Catenext project status.",
      "",
      "Steps:",
      args.epic_id
        ? `1. Call session_brief, get_project_board (compact, epic_id: ${args.epic_id}), and worktree_status.`
        : "1. Call session_brief, get_project_board (compact), and worktree_status.",
      "2. Surface any pending_approvals first (one decision at a time with task UUID, summary, and 1/2/3 options).",
      "3. Summarize ready TODO, IN_PROGRESS, and BLOCKED tasks, plus any dirty, ahead, or overlapping worktrees.",
    ],
  },
  {
    name: "plan-epic",
    title: "Plan Epic",
    description:
      "Clarify scope, inspect code graph, and draft a Catenext epic + DRAFT tasks for human approval.",
    resultDescription: "Clarify scope and plan a Catenext epic with DRAFT tasks",
    arguments: [
      {
        name: "goal",
        description: "Optional feature or epic goal to plan.",
        required: false,
      },
      {
        name: "personas",
        description: "Optional comma-separated persona aliases to involve (e.g. be,fe,reviewer).",
        required: false,
      },
    ],
    buildLines: (args) => [
      args.goal
        ? `Plan a Catenext epic for: ${args.goal}`
        : "Plan a new Catenext epic (ask the user for the goal if not yet clear).",
      args.goal ? FULL_TEXT_HINT : undefined,
      args.personas ? `Target personas: ${args.personas}` : undefined,
      "",
      "Steps:",
      "1. Clarify any ambiguous scope, constraints, or acceptance criteria in the user's language before creating tasks.",
      "2. Call session_brief and graph_summary to understand existing epics, personas, and repository structure.",
      "3. Create the epic via create_epic and break work into scoped DRAFT tasks via create_tasks (with target_repo, persona/role, and depends_on).",
      "4. Stop at the human approval gate: present the DRAFT tasks clearly and wait for explicit human approval (catenext task approve) before delegating.",
    ],
  },
  {
    name: "impact-check",
    title: "Impact Check",
    description:
      "Analyze affected files, symbols, and tests via the Catenext code graph before editing.",
    resultDescription: "Pre-edit code-graph blast-radius and test impact check",
    arguments: [
      {
        name: "target",
        description: "Optional symbol name or file path to inspect before editing.",
        required: false,
      },
    ],
    buildLines: (args) => [
      args.target
        ? `Run a pre-edit impact check for: ${args.target}`
        : "Run a pre-edit impact check (ask the user which file or symbol they plan to edit if not specified).",
      "",
      "Steps:",
      args.target
        ? `1. Call symbol_search for "${args.target}", then graph_neighbors and graph_impact to map callers, callees, and transitive dependents.`
        : "1. Call symbol_search, graph_neighbors, and graph_impact for the target symbol or file.",
      "2. Check for `stale` hints in tool responses; if the graph is stale, recommend running `catenext index` first.",
      "3. Report affected files, symbols, and relevant tests to run before making edits.",
    ],
  },
  {
    name: "board-tidy",
    title: "Board Tidy",
    description:
      "Preview archiving DONE epics and GC compaction with impact summary and human approval gate.",
    resultDescription: "Preview DONE epic archiving and GC compaction with human approval",
    arguments: [
      {
        name: "keep_recent",
        description: "Optional number of most recent DONE epics to keep active (--keep <N>).",
        required: false,
      },
    ],
    buildLines: (args) => {
      const keepFlag = args.keep_recent ? ` --keep ${args.keep_recent}` : "";
      return [
        args.keep_recent
          ? `Preview tidying the Catenext board (keeping ${args.keep_recent} most recent DONE epics).`
          : "Preview tidying the Catenext board (DONE epic archiving and GC compaction).",
        "",
        "Steps:",
        "1. Inspect the board via get_project_board (include_done_epics: true) to review DONE epics.",
        `2. Run read-only previews: \`catenext epic archive --done${keepFlag} --dry-run --json\` and \`catenext gc --dry-run --json\`.`,
        "3. Present a clear Preview & Impact summary in the user's language:",
        "   - Which DONE epics will be soft-archived (and which remain active).",
        "   - Estimated blobs/rows/space compacted by GC.",
        "   - Context preserved: `epics.summary_json`, `epic_summary_fts` (searchable via `search_context`), `documents`, and `integrated_commit_json`.",
        `4. Stop and ask for explicit human approval before running \`catenext epic archive --done${keepFlag}\` or \`catenext gc\`.`,
      ];
    },
  },
];

const PROMPT_BY_NAME = new Map<string, PromptSpec>(PROMPT_SPECS.map((spec) => [spec.name, spec]));

/** List all reusable Catenext workflow prompts. */
export function listPrompts(): HandlerResult<{ prompts: McpPrompt[] }> {
  return {
    ok: true,
    result: {
      prompts: PROMPT_SPECS.map(({ name, title, description, arguments: args }) => ({
        name,
        title,
        description,
        arguments: args,
      })),
    },
  };
}

/** Validate params and render a parameterized Catenext workflow prompt. */
export function getPrompt(params: unknown): HandlerResult<GetPromptResult> {
  if (!isPlainObject(params) || typeof params.name !== "string" || params.name.length === 0) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: "Invalid prompts/get params: missing prompt name.",
    };
  }

  const def = PROMPT_BY_NAME.get(params.name);
  if (!def) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: `Prompt not found: ${params.name}`,
    };
  }

  if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: "Invalid prompts/get params: arguments must be an object.",
    };
  }

  const rawArgs = isPlainObject(params.arguments) ? params.arguments : {};
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    if (typeof value !== "string") {
      return {
        ok: false,
        code: JSONRPC_INVALID_PARAMS,
        message: `Invalid prompts/get argument "${key}": expected string.`,
      };
    }
    args[key] = value.trim();
  }

  return {
    ok: true,
    result: renderPrompt(def, args),
  };
}
