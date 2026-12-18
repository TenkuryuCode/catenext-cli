import { constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { IdSchema, SlugSchema } from "@catenext/shared";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { sanitizeDisplayText } from "../../core/approval-policy.js";
import { isMissingFile } from "../../core/config.js";
import { scrubText } from "../../core/scrubber.js";
import { isPlainObject, JSONRPC_INVALID_PARAMS } from "./protocol.js";
import type {
  GetPromptResult,
  HandlerResult,
  McpCompletionResult,
  McpPrompt,
  McpPromptArgument,
  ServerContext,
} from "./types.js";

/** Relative directory for custom repository prompt templates. */
export const CUSTOM_PROMPTS_DIR = join(".catenext", "prompts");
/** Hard per-file byte limit for custom prompt markdown files (16 KiB). */
export const MAX_CUSTOM_PROMPT_BYTES = 16_384;
/** Maximum number of custom prompts exposed per repository. */
export const MAX_CUSTOM_PROMPTS = 64;
/** Maximum number of `.md` files scanned in `.catenext/prompts`. */
export const MAX_CUSTOM_PROMPT_FILES_SCANNED = 128;
/** Maximum number of declared arguments per custom prompt. */
export const MAX_CUSTOM_PROMPT_ARGUMENTS = 16;
/** Maximum YAML alias expansions allowed when parsing custom prompt frontmatter. */
export const MAX_CUSTOM_PROMPT_YAML_ALIASES = 10;
/** Maximum completion suggestions returned per `completion/complete` response (MCP spec). */
export const MAX_COMPLETION_VALUES = 100;
/** Maximum accepted length for `completion/complete` argument values to bound CSV/prefix work. */
export const MAX_COMPLETION_INPUT_LENGTH = 512;
/** Short TTL for caching completion candidates per service instance across rapid keystrokes. */
export const COMPLETION_CACHE_TTL_MS = 1_500;
const MAX_CUSTOM_PROMPT_CACHE_ROOTS = 16;

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const PLACEHOLDER_RE = /\{\{\s*([a-z0-9]+(?:[-_][a-z0-9]+)*)\s*\}\}/g;
const NON_NEGATIVE_INT_RE = /^\d{1,9}$/;

const CustomPromptArgumentSchema = z.object({
  name: SlugSchema.max(48),
  description: z.string().trim().min(1).max(240).optional(),
  required: z.boolean().optional(),
});

const CustomPromptFrontmatterSchema = z.object({
  name: SlugSchema,
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(300).optional(),
  arguments: z
    .array(CustomPromptArgumentSchema)
    .max(MAX_CUSTOM_PROMPT_ARGUMENTS)
    .refine(
      (items) => new Set(items.map((item) => item.name)).size === items.length,
      "Duplicate argument names are not allowed.",
    )
    .optional(),
});

interface CustomPromptSpec {
  name: string;
  title?: string;
  description?: string;
  arguments: McpPromptArgument[];
  body: string;
}

interface PromptSpec {
  name: string;
  title: string;
  description: string;
  resultDescription: string;
  arguments: McpPromptArgument[];
  buildLines: (args: Record<string, string>) => (string | undefined)[];
}

function renderPrompt(spec: PromptSpec, args: Record<string, string>): GetPromptResult {
  const scrubbedArgs: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    scrubbedArgs[key] = scrubText(value);
  }
  const text = scrubText(
    spec
      .buildLines(scrubbedArgs)
      .filter((line): line is string => line !== undefined)
      .join("\n"),
  );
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
        "5. Confirm DRAFT/TODO tasks (with `scope_files`, `doc_refs`, `verify_command`), dependencies, and one owner per file per wave before delegating.",
      ];
    },
  },
  {
    name: "rc-review",
    title: "Release Candidate Review",
    description:
      "Review a completed task handoff or release candidate for correctness, scope, and verification evidence.",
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
        ? `1. Inspect task details via get_project_board (task_id: ${args.task_id}), and read catenext://handoffs/${args.task_id}; check the reported SHA yourself.`
        : "1. Inspect task details via get_project_board (task_id), and read catenext://handoffs/{task_id}; check the reported SHA yourself.";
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
        : "3. Suggest 1-2-3 concrete next actions (e.g., review pending approvals, delegate a ready TODO task with `catenext task start` + `catenext task brief`, or plan a new epic).",
    ],
  },
  {
    name: "status",
    title: "Project Status",
    description: "Check pending human approvals and ready, delegated, and blocked tasks.",
    resultDescription: "Daily Catenext board and approval status check",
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
        ? `1. Call session_brief, and get_project_board (compact, epic_id: ${args.epic_id}).`
        : "1. Call session_brief and get_project_board (compact).",
      "2. Surface any pending_approvals first (one decision at a time with task UUID, summary, and 1/2/3 options).",
      "3. Summarize ready TODO, delegated IN_PROGRESS, and BLOCKED tasks, plus planned scope_files overlaps.",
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
      const keepRecent =
        args.keep_recent && NON_NEGATIVE_INT_RE.test(args.keep_recent)
          ? String(Number.parseInt(args.keep_recent, 10))
          : undefined;
      const keepFlag = keepRecent !== undefined ? ` --keep ${keepRecent}` : "";
      return [
        keepRecent !== undefined
          ? `Preview tidying the Catenext board (keeping ${keepRecent} most recent DONE epics).`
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

function parseCustomPromptSource(raw: string): CustomPromptSpec | null {
  if (Buffer.byteLength(raw, "utf8") > MAX_CUSTOM_PROMPT_BYTES) return null;
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) return null;

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(match[1] ?? "", { maxAliasCount: MAX_CUSTOM_PROMPT_YAML_ALIASES });
  } catch {
    return null;
  }
  if (!isPlainObject(parsedYaml)) return null;

  const fm = CustomPromptFrontmatterSchema.safeParse(parsedYaml);
  if (!fm.success) return null;
  if (PROMPT_BY_NAME.has(fm.data.name)) return null;

  const body = scrubText((match[2] ?? "").trim());
  if (body.length === 0) return null;

  const title = fm.data.title ? scrubText(fm.data.title) : undefined;
  const description = fm.data.description ? scrubText(fm.data.description) : undefined;
  const args: McpPromptArgument[] = (fm.data.arguments ?? []).map((arg) => ({
    name: arg.name,
    ...(arg.description ? { description: scrubText(arg.description) } : {}),
    ...(arg.required !== undefined ? { required: arg.required } : {}),
  }));

  return {
    name: fm.data.name,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    arguments: args,
    body,
  };
}

function renderCustomPrompt(spec: CustomPromptSpec, args: Record<string, string>): GetPromptResult {
  const declared = new Set(spec.arguments.map((arg) => arg.name));
  const interpolated = spec.body.replace(PLACEHOLDER_RE, (full, key: string) => {
    if (Object.hasOwn(args, key)) return args[key] ?? "";
    if (declared.has(key)) return "";
    return full;
  });
  const text = scrubText(interpolated);
  return {
    description: spec.description ?? spec.title ?? spec.name,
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

async function promptDirectoryExists(root: string): Promise<boolean> {
  try {
    for (const rel of [".catenext", CUSTOM_PROMPTS_DIR]) {
      const stat = await lstat(join(root, rel));
      if (!stat.isDirectory()) return false;
    }
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    return false;
  }
}

interface CachedCustomPromptFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  spec: CustomPromptSpec | null;
}

const customPromptFileCache = new Map<string, Map<string, CachedCustomPromptFile>>();
let customPromptCacheHits = 0;
let customPromptCacheMisses = 0;

/** Inspect custom prompt stat/mtime cache counters (useful for diagnostics and tests). */
export function getCustomPromptCacheStats(): { hits: number; misses: number; entries: number } {
  let entries = 0;
  for (const files of customPromptFileCache.values()) {
    entries += files.size;
  }
  return { hits: customPromptCacheHits, misses: customPromptCacheMisses, entries };
}

/** Clear the custom prompt stat/mtime cache and reset counters. */
export function clearCustomPromptCache(): void {
  customPromptFileCache.clear();
  customPromptCacheHits = 0;
  customPromptCacheMisses = 0;
}

function getRootPromptCache(root: string): Map<string, CachedCustomPromptFile> {
  let rootCache = customPromptFileCache.get(root);
  if (!rootCache) {
    if (customPromptFileCache.size >= MAX_CUSTOM_PROMPT_CACHE_ROOTS) {
      const oldestKey = customPromptFileCache.keys().next().value;
      if (oldestKey !== undefined) customPromptFileCache.delete(oldestKey);
    }
    rootCache = new Map();
    customPromptFileCache.set(root, rootCache);
  }
  return rootCache;
}

/**
 * Discover valid custom markdown prompts from `<root>/.catenext/prompts/*.md`.
 * Enforces symlink safety, per-file byte cap, count cap, strict slug validation,
 * secret scrubbing, non-overriding built-in protection, and mtime/stat caching.
 */
export async function discoverCustomPrompts(root: string): Promise<CustomPromptSpec[]> {
  if (!(await promptDirectoryExists(root))) {
    customPromptFileCache.delete(root);
    return [];
  }
  let entries: string[];
  try {
    entries = await readdir(join(root, CUSTOM_PROMPTS_DIR));
  } catch {
    customPromptFileCache.delete(root);
    return [];
  }

  const mdFiles = entries
    .filter(
      (file) =>
        file.endsWith(".md") && !file.includes("/") && !file.includes("\\") && !file.includes("\0"),
    )
    .sort()
    .slice(0, MAX_CUSTOM_PROMPT_FILES_SCANNED);

  const rootCache = getRootPromptCache(root);
  const activeFileSet = new Set(mdFiles);
  for (const cachedFile of rootCache.keys()) {
    if (!activeFileSet.has(cachedFile)) {
      rootCache.delete(cachedFile);
    }
  }

  const prompts: CustomPromptSpec[] = [];
  const seenNames = new Set<string>();

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

  for (const file of mdFiles) {
    if (prompts.length >= MAX_CUSTOM_PROMPTS) break;
    const filePath = join(root, CUSTOM_PROMPTS_DIR, file);
    let handle: FileHandle | undefined;
    try {
      const preStat = await lstat(filePath);
      if (!preStat.isFile() || preStat.size > MAX_CUSTOM_PROMPT_BYTES) {
        rootCache.delete(file);
        continue;
      }

      const cached = rootCache.get(file);
      if (
        cached &&
        cached.mtimeMs === preStat.mtimeMs &&
        cached.ctimeMs === preStat.ctimeMs &&
        cached.size === preStat.size &&
        (preStat.ino === 0 || cached.ino === preStat.ino)
      ) {
        customPromptCacheHits += 1;
        const parsed = cached.spec;
        if (!parsed) continue;
        if (PROMPT_BY_NAME.has(parsed.name) || seenNames.has(parsed.name)) continue;
        seenNames.add(parsed.name);
        prompts.push(parsed);
        continue;
      }

      customPromptCacheMisses += 1;
      handle = await open(filePath, openFlags);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_CUSTOM_PROMPT_BYTES) {
        rootCache.delete(file);
        continue;
      }
      const buf = Buffer.allocUnsafe(MAX_CUSTOM_PROMPT_BYTES + 1);
      let offset = 0;
      while (offset < buf.length) {
        const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > MAX_CUSTOM_PROMPT_BYTES) {
        rootCache.delete(file);
        continue;
      }
      const raw = buf.subarray(0, offset).toString("utf8");
      const parsed = parseCustomPromptSource(raw);
      rootCache.set(file, {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
        ino: stat.ino,
        spec: parsed,
      });
      if (!parsed) continue;
      if (PROMPT_BY_NAME.has(parsed.name) || seenNames.has(parsed.name)) continue;
      seenNames.add(parsed.name);
      prompts.push(parsed);
    } catch {
      rootCache.delete(file);
      /* Skip unreadable, symlinked, or malformed custom prompt files safely. */
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  return prompts;
}

async function resolveCustomPrompts(
  context?: () => Promise<ServerContext>,
): Promise<CustomPromptSpec[]> {
  if (!context) return [];
  try {
    const ctx = await context();
    if (!ctx.ok || !ctx.root) return [];
    return await discoverCustomPrompts(ctx.root);
  } catch {
    return [];
  }
}

/** List all built-in and custom repo Catenext workflow prompts. */
export async function listPrompts(
  context?: () => Promise<ServerContext>,
): Promise<HandlerResult<{ prompts: McpPrompt[] }>> {
  const builtinPrompts: McpPrompt[] = PROMPT_SPECS.map(
    ({ name, title, description, arguments: args }) => ({
      name,
      title,
      description,
      arguments: args,
    }),
  );
  const customPrompts: McpPrompt[] = (await resolveCustomPrompts(context)).map(
    ({ name, title, description, arguments: args }) => ({
      name,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(args.length > 0 ? { arguments: args } : {}),
    }),
  );
  return {
    ok: true,
    result: {
      prompts: [...builtinPrompts, ...customPrompts],
    },
  };
}

/** Validate params and render a parameterized built-in or custom Catenext workflow prompt. */
export async function getPrompt(
  params: unknown,
  context?: () => Promise<ServerContext>,
): Promise<HandlerResult<GetPromptResult>> {
  if (!isPlainObject(params) || typeof params.name !== "string" || params.name.length === 0) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: "Invalid prompts/get params: missing prompt name.",
    };
  }

  const builtin = PROMPT_BY_NAME.get(params.name);
  let custom: CustomPromptSpec | undefined;
  if (!builtin) {
    const customs = await resolveCustomPrompts(context);
    custom = customs.find((item) => item.name === params.name);
  }

  if (!builtin && !custom) {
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

  if (
    builtin?.name === "board-tidy" &&
    args.keep_recent !== undefined &&
    args.keep_recent.length > 0 &&
    !NON_NEGATIVE_INT_RE.test(args.keep_recent)
  ) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: 'Invalid prompts/get argument "keep_recent": expected a non-negative integer.',
    };
  }

  return {
    ok: true,
    result: builtin
      ? renderPrompt(builtin, args)
      : renderCustomPrompt(custom as CustomPromptSpec, args),
  };
}

function buildCompletionResult(matches: readonly string[]): HandlerResult<McpCompletionResult> {
  const unique = [...new Set(matches)];
  const total = unique.length;
  const values = unique.slice(0, MAX_COMPLETION_VALUES);
  return {
    ok: true,
    result: {
      completion: {
        values,
        total,
        hasMore: total > values.length,
      },
    },
  };
}

function filterSingleValues(candidates: readonly string[], rawValue: string): string[] {
  if (rawValue.length > MAX_COMPLETION_INPUT_LENGTH) return [];
  const needle = rawValue.trim().toLowerCase();
  if (needle.length === 0) return [...candidates];
  return candidates.filter((candidate) => candidate.toLowerCase().startsWith(needle));
}

function filterCsvValues(candidates: readonly string[], rawValue: string): string[] {
  if (rawValue.length > MAX_COMPLETION_INPUT_LENGTH) return [];
  const lastComma = rawValue.lastIndexOf(",");
  if (lastComma === -1) {
    return filterSingleValues(candidates, rawValue);
  }
  const leading = rawValue.slice(0, lastComma + 1);
  const selected = new Set<string>();
  for (const part of rawValue.slice(0, lastComma).split(",")) {
    const normalized = part.trim().toLowerCase();
    if (normalized.length > 0) selected.add(normalized);
  }
  const token = rawValue
    .slice(lastComma + 1)
    .trim()
    .toLowerCase();
  const out: string[] = [];
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    if (!selected.has(lower) && (token.length === 0 || lower.startsWith(token))) {
      out.push(`${leading}${candidate}`);
    }
  }
  return out;
}

interface CompletionCacheEntry<T> {
  expiresAt: number;
  data: T;
}

const completionCandidateCache = new WeakMap<object, Map<string, CompletionCacheEntry<unknown>>>();

async function getCachedCompletionData<T>(
  service: object,
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  let cache = completionCandidateCache.get(service);
  if (!cache) {
    cache = new Map();
    completionCandidateCache.set(service, cache);
  }
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && existing.expiresAt > now) {
    return existing.data as T;
  }
  const data = await loader();
  cache.set(key, { expiresAt: now + COMPLETION_CACHE_TTL_MS, data });
  return data;
}

/** Handle MCP `completion/complete` for prompt and resource template arguments. */
export async function completePrompt(
  context: () => Promise<ServerContext>,
  params: unknown,
  allowedTools?: ReadonlySet<string>,
): Promise<HandlerResult<McpCompletionResult>> {
  if (!isPlainObject(params) || !isPlainObject(params.ref) || !isPlainObject(params.argument)) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: "Invalid completion/complete params: expected ref and argument objects.",
    };
  }

  const refType = params.ref.type;
  const refPromptName =
    refType === "ref/prompt" && typeof params.ref.name === "string" ? params.ref.name.trim() : "";
  const refResourceUri =
    refType === "ref/resource" && typeof params.ref.uri === "string" ? params.ref.uri.trim() : "";
  if (
    (refType !== "ref/prompt" || refPromptName.length === 0) &&
    (refType !== "ref/resource" || refResourceUri.length === 0)
  ) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: "Invalid completion/complete params: ref must be ref/prompt or ref/resource.",
    };
  }

  if (
    typeof params.argument.name !== "string" ||
    params.argument.name.trim().length === 0 ||
    typeof params.argument.value !== "string"
  ) {
    return {
      ok: false,
      code: JSONRPC_INVALID_PARAMS,
      message: "Invalid completion/complete params: argument must have string name and value.",
    };
  }

  const argName = params.argument.name.trim();
  const rawValue = params.argument.value;

  if (
    rawValue.length > MAX_COMPLETION_INPUT_LENGTH ||
    (argName !== "epic_id" &&
      argName !== "task_id" &&
      argName !== "personas" &&
      argName !== "persona" &&
      argName !== "slugs" &&
      argName !== "slug")
  ) {
    return buildCompletionResult([]);
  }

  let ctx: ServerContext;
  try {
    ctx = await context();
  } catch {
    return buildCompletionResult([]);
  }
  if (!ctx.ok) {
    return buildCompletionResult([]);
  }

  try {
    if (argName === "epic_id") {
      if (allowedTools && !allowedTools.has("list_epics")) {
        return buildCompletionResult([]);
      }
      const ids = await getCachedCompletionData(ctx.service, "epic_id", async () => {
        const raw: unknown = await ctx.service.callTool("list_epics", {});
        const epics = isPlainObject(raw) && Array.isArray(raw.epics) ? raw.epics : [];
        return epics.flatMap((e) => (isPlainObject(e) && typeof e.id === "string" ? [e.id] : []));
      });
      return buildCompletionResult(filterSingleValues(ids, rawValue));
    }

    if (argName === "task_id") {
      if (allowedTools && !allowedTools.has("get_project_board")) {
        return buildCompletionResult([]);
      }
      const items = await getCachedCompletionData(ctx.service, "task_id", async () => {
        const raw: unknown = await ctx.service.callTool("get_project_board", {
          compact: true,
          limit: 100,
        });
        const tasks = isPlainObject(raw) && Array.isArray(raw.tasks) ? raw.tasks : [];
        return tasks.flatMap((t) =>
          isPlainObject(t) && typeof t.id === "string"
            ? [{ id: t.id, status: typeof t.status === "string" ? t.status : undefined }]
            : [],
        );
      });
      const needle = rawValue.trim().toLowerCase();
      if (refPromptName === "rc-review") {
        const reviewIds: string[] = [];
        const otherIds: string[] = [];
        for (const item of items) {
          if (needle.length > 0 && !item.id.toLowerCase().startsWith(needle)) continue;
          if (item.status === "NEEDS_REVIEW") reviewIds.push(item.id);
          else otherIds.push(item.id);
        }
        return buildCompletionResult([...reviewIds, ...otherIds]);
      }
      const ids: string[] = [];
      for (const item of items) {
        if (needle.length === 0 || item.id.toLowerCase().startsWith(needle)) {
          ids.push(item.id);
        }
      }
      return buildCompletionResult(ids);
    }

    if (argName === "personas" || argName === "persona") {
      if (allowedTools && !allowedTools.has("list_personas")) {
        return buildCompletionResult([]);
      }
      const aliases = await getCachedCompletionData(ctx.service, "personas", async () => {
        const raw: unknown = await ctx.service.callTool("list_personas", {});
        const personas = isPlainObject(raw) && Array.isArray(raw.personas) ? raw.personas : [];
        return personas.flatMap((p) =>
          isPlainObject(p) && typeof p.alias === "string" ? [p.alias] : [],
        );
      });
      return buildCompletionResult(
        argName === "personas"
          ? filterCsvValues(aliases, rawValue)
          : filterSingleValues(aliases, rawValue),
      );
    }

    // slug / slugs
    if (allowedTools && !allowedTools.has("get_project_context")) {
      return buildCompletionResult([]);
    }
    const slugs = await getCachedCompletionData(ctx.service, "slugs", async () => {
      const raw: unknown = await ctx.service.callTool("get_project_context", {});
      const docs = isPlainObject(raw) && Array.isArray(raw.documents) ? raw.documents : [];
      return docs.flatMap((d) => (isPlainObject(d) && typeof d.slug === "string" ? [d.slug] : []));
    });
    return buildCompletionResult(
      argName === "slugs" ? filterCsvValues(slugs, rawValue) : filterSingleValues(slugs, rawValue),
    );
  } catch {
    return buildCompletionResult([]);
  }
}
