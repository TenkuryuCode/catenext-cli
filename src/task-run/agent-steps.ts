import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CatenextConfig } from "@catenext/shared";
import { z } from "zod";
import { LocalServiceError } from "../core/errors.js";
import { isWithin } from "../core/paths.js";
import { scrubDeep } from "../core/scrubber.js";
import type { TaskRunStep } from "../db/task-run-store.js";
import { sanitizeSafeRepoRelPath } from "../review/scope-drift.js";
import { scopeArgv, scopedTestFiles } from "../review/test-scoped.js";
import { checkFileExists, type TaskRunWarning } from "./checks.js";
import { assertStepId } from "./log-store.js";

/**
 * Steps the working agent adds to the plan of a task. They only name a command of the project
 * config or the built-in file check, so they give no new way to execute anything.
 *
 * There is no separate table: the agent steps of the latest run are the current set. The stored
 * row holds this definition, never an argv, and is validated again as untrusted input whenever a
 * plan is made.
 */

export const MAX_AGENT_STEPS = 10;
const MAX_FILES = 20;

/** Every id a default step can have in some plan, whether or not it is in the current one. */
const DEFAULT_STEP_ID = /^(?:git_scope|lint|build|verify|verify-\d+|test)$/;

const path = z.string().min(1).max(500);
const common = { id: z.string(), after: z.string().optional() };
const AgentStepSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("command"),
    command: z.enum(["build", "lint", "test", "test_scoped"]),
    files: z.array(path).min(1).max(MAX_FILES).optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("file_exists"), path }),
]);

export type AgentStep = z.infer<typeof AgentStepSchema>;

/** A validated step. Commands get the argv of the current config. */
export type ResolvedAgentStep =
  | { definition: AgentStep; kind: "command"; argv: string[] }
  | { definition: AgentStep; kind: "file_exists"; path: string };

export interface AgentStepChanges {
  add?: readonly AgentStep[];
  remove?: readonly string[];
}

export interface RemovedAgentStep {
  step_id: string;
  /** What the step did, to recognize it when it is added again. */
  definition: unknown;
  /** Result it had when it was removed. */
  status: string;
}

const invalid = (message: string) => new LocalServiceError("invalid_input", message);

function parseDefinition(value: unknown): AgentStep {
  const parsed = AgentStepSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue?.path.join(".");
  throw invalid(`${field ? `${field}: ` : ""}${issue?.message ?? "Invalid step"}.`);
}

/** Parse one `--add-step` value. */
export function parseAgentStep(raw: string): AgentStep {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid(
      '--add-step needs a JSON object, e.g. {"id":"readme","kind":"file_exists","path":"README.md"}.',
    );
  }
  try {
    return parseDefinition(value);
  } catch (error) {
    throw invalid(`Invalid --add-step: ${(error as Error).message}`);
  }
}

/** What the store keeps as `spec`; id and kind have their own columns. */
export function agentStepSpec({ id: _id, kind: _kind, ...spec }: AgentStep): unknown {
  return spec;
}

function fromStored({ step_id, kind, spec }: TaskRunStep): AgentStep {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw invalid("The stored definition is damaged.");
  }
  return parseDefinition({ ...spec, id: step_id, kind });
}

/** Refuse a path that is not plainly inside `root`, also when it is a link to somewhere else. */
function assertInside(root: string, file: string): void {
  if (file.startsWith("-") || file.includes("\\") || sanitizeSafeRepoRelPath(file) !== file) {
    throw invalid(
      `Path ${JSON.stringify(file)} must be relative to the project root, with "/" and without "..", "./" or a leading "-".`,
    );
  }
  // A missing file is fine here (file_exists then fails), so check the part that does exist.
  for (let current = join(root, file); ; current = dirname(current)) {
    let real: string;
    try {
      real = realpathSync(current);
    } catch {
      if (!lstatSync(current, { throwIfNoEntry: false })) continue;
      throw invalid(`Path ${JSON.stringify(file)} contains a broken link.`);
    }
    if (isWithin(real, root)) return;
    throw invalid(`Path ${JSON.stringify(file)} leads outside the project.`);
  }
}

interface ResolveContext {
  root: string;
  commands: NonNullable<CatenextConfig["project_context"]>["commands"] | undefined;
  /** Commit the task started from, for a test_scoped command with a bare `--changed`. */
  base: string | null;
}

function resolveStep(definition: AgentStep, context: ResolveContext): ResolvedAgentStep {
  const { root, commands, base } = context;
  assertStepId(definition.id);
  if (DEFAULT_STEP_ID.test(definition.id)) {
    throw invalid("This id is reserved for default steps.");
  }
  if (scrubDeep(definition).total > 0) {
    throw invalid("The definition looks like it contains a secret.");
  }
  if (definition.kind === "file_exists") {
    assertInside(root, definition.path);
    return { definition, kind: "file_exists", path: definition.path };
  }
  const { command, files = [] } = definition;
  if (files.length && command !== "test_scoped") {
    throw invalid('"files" is only allowed for the command test_scoped.');
  }
  for (const file of files) {
    assertInside(root, file);
    if (!scopedTestFiles([file], new Set([file])).length) {
      throw invalid(`${JSON.stringify(file)} is not a test file.`);
    }
    if (!checkFileExists(root, file)) {
      throw invalid(`Test file ${JSON.stringify(file)} does not exist.`);
    }
  }
  const configured = commands?.[command];
  if (!configured?.length) {
    throw invalid(`The project config has no command "${command}" (project_context.commands).`);
  }
  if (command !== "test_scoped") return { definition, kind: "command", argv: [...configured] };
  const argv = scopeArgv(configured, files, base);
  if (files.length && !files.every((file, i) => argv[argv.length - files.length + i] === file)) {
    throw invalid(
      'The configured test_scoped command takes no files: that needs vitest, jest, pytest or mocha in its argv and no "--changed". Leave out "files".',
    );
  }
  return { definition, kind: "command", argv };
}

/**
 * Current agent steps: those of the latest run, minus the removed and plus the added ones. Every
 * one is validated against the current config and files; the first problem is an error.
 */
export function resolveAgentSteps(
  stored: readonly TaskRunStep[],
  changes: AgentStepChanges,
  context: ResolveContext & { taskId: string },
): { steps: ResolvedAgentStep[]; removed: RemovedAgentStep[] } {
  const removed: RemovedAgentStep[] = [];
  for (const id of new Set(changes.remove)) {
    const step = stored.find(({ step_id }) => step_id === id);
    if (!step) {
      throw invalid(
        DEFAULT_STEP_ID.test(id)
          ? `Step "${id}" is a default step and cannot be removed.`
          : `There is no agent step ${JSON.stringify(id)} to remove.`,
      );
    }
    removed.push({
      step_id: id,
      definition: { kind: step.kind, spec: step.spec },
      status: step.status,
    });
  }

  const steps: ResolvedAgentStep[] = [];
  for (const row of stored) {
    if (changes.remove?.includes(row.step_id)) continue;
    try {
      steps.push(resolveStep(fromStored(row), context));
    } catch (error) {
      throw invalid(
        `Agent step ${JSON.stringify(row.step_id)} is no longer valid: ${(error as Error).message} Fix the cause or remove it: catenext run ${context.taskId} --remove-step ${row.step_id} --lease <lease_id>`,
      );
    }
  }
  for (const definition of changes.add ?? []) {
    if (steps.some((step) => step.definition.id === definition.id)) {
      throw invalid(
        `Agent step ${JSON.stringify(definition.id)} already exists. Added steps are kept for later runs; to replace one, also pass --remove-step.`,
      );
    }
    try {
      steps.push(resolveStep(definition, context));
    } catch (error) {
      throw invalid(
        `Cannot add step ${JSON.stringify(definition.id)}: ${(error as Error).message}`,
      );
    }
  }
  if (steps.length > MAX_AGENT_STEPS) {
    throw invalid(`A task can have at most ${MAX_AGENT_STEPS} agent steps.`);
  }
  return { steps, removed };
}

/**
 * Put each agent step behind the step named by `after`, else at the end. The default steps keep
 * their order. An existing step whose default anchor is not in this plan (for example `test`
 * without --full) moves behind the default steps; for a new step (`added`) that is an error.
 */
export function placeAgentSteps<T extends { step_id: string }>(
  defaults: readonly T[],
  agents: readonly { after?: string; step: T }[],
  added: ReadonlySet<string>,
): T[] {
  const ids = new Set([...defaults, ...agents.map(({ step }) => step)].map((s) => s.step_id));
  const unanchored = Symbol();
  const children = new Map<string | symbol, T[]>();
  for (const { after, step } of agents) {
    let anchor: string | symbol | undefined = after;
    if (after !== undefined && !ids.has(after)) {
      if (added.has(step.step_id) || !DEFAULT_STEP_ID.test(after)) {
        throw invalid(
          `Agent step "${step.step_id}" runs after ${JSON.stringify(after)}, which is not in the plan. Use the id of an existing step, or remove "${step.step_id}" too.`,
        );
      }
      anchor = unanchored;
    }
    const key = anchor ?? "";
    children.set(key, [...(children.get(key) ?? []), step]);
  }
  const placed: T[] = [];
  const place = (step: T) => {
    placed.push(step);
    for (const child of children.get(step.step_id) ?? []) place(child);
  };
  defaults.forEach(place);
  for (const key of [unanchored, ""]) children.get(key)?.forEach(place);
  if (placed.length < ids.size) {
    const lost = agents.filter(({ step }) => !placed.includes(step));
    throw invalid(
      `Agent steps form a cycle through "after": ${lost.map(({ step }) => step.step_id).join(", ")}.`,
    );
  }
  return placed;
}

/**
 * One warning for the reviewer about agent steps that were removed, failed ones first. A step that
 * is back in the plan with the same definition is not reported. Short enough for the evidence line.
 */
export function removedStepsWarning(
  removed: readonly RemovedAgentStep[],
  current: readonly AgentStep[],
): TaskRunWarning[] {
  const same = (step: RemovedAgentStep) =>
    current.some(
      (now) =>
        now.id === step.step_id &&
        JSON.stringify({ kind: now.kind, spec: agentStepSpec(now) }) ===
          JSON.stringify(step.definition),
    );
  const results = new Map<string, string>();
  for (const step of removed) {
    if (same(step) || results.get(step.step_id) === "FAIL") continue;
    const result =
      step.status === "SKIPPED" ? "PASS" : step.status === "PENDING" ? "not run" : step.status;
    results.set(step.step_id, result);
  }
  if (!results.size) return [];
  const names = [...results]
    .sort(([, a], [, b]) => Number(b === "FAIL") - Number(a === "FAIL"))
    .map(([id, result]) => `${id.slice(0, 64)} (${result})`);
  let shown = names.length;
  while (shown > 1 && names.slice(0, shown).join(", ").length > 75) shown -= 1;
  const more = names.length - shown;
  return [
    {
      kind: "agent_steps_removed",
      message: `Agent steps removed: ${names.slice(0, shown).join(", ")}${more ? ` +${more} more` : ""}`,
    },
  ];
}
