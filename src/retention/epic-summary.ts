import { briefText, IdSchema } from "@catenext/shared";
import { z } from "zod";
import { LocalServiceError } from "../core/errors.js";
import {
  type EpicSummaryTaskRef,
  type LocalEpic,
  type LocalTask,
  type VersionedEpicSummary,
  VersionedEpicSummarySchema,
} from "../core/state.js";

/** Maximum UTF-8 serialized JSON byte size for a stored versioned epic summary. */
export const EPIC_SUMMARY_MAX_BYTES = 2048;

export const UpsertEpicSummaryInput = z.object({
  epic_id: IdSchema,
  overview: z.string().trim().min(1).max(600).optional(),
  key_decisions: z.array(z.string().trim().min(1).max(240)).max(12).optional(),
  outcomes: z.array(z.string().trim().min(1).max(240)).max(12).optional(),
  unresolved_risks: z.array(z.string().trim().min(1).max(240)).max(10).optional(),
  /**
   * Optimistic concurrency guard. When provided, must match current summary version (0 = none).
   * When omitted, version auto-bumps from current version.
   */
  expected_version: z.number().int().min(0).optional(),
});
export type UpsertEpicSummaryInputType = z.infer<typeof UpsertEpicSummaryInput>;

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function dedupeTrimmed(items: readonly string[], maxItems: number, maxLen = 240): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const cleaned = briefText(raw.trim(), maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function synthesizeOverview(epic: LocalEpic, epicTasks: readonly LocalTask[]): string {
  const counts = new Map<string, number>();
  for (const task of epicTasks) {
    counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
  }
  const statusSummary =
    counts.size > 0
      ? [...counts.entries()].map(([status, n]) => `${n} ${status}`).join(", ")
      : "0 tasks";
  const base = epic.description ? `${epic.title}: ${epic.description}` : epic.title;
  return briefText(`${base} (${statusSummary})`, 480);
}

function extractTaskRefs(epicTasks: readonly LocalTask[]): EpicSummaryTaskRef[] {
  return epicTasks.slice(0, 20).map((task) => {
    const commitSha = task.integrated_commit?.sha ?? task.handoff?.last_commit_hash ?? null;
    const branch =
      task.integrated_commit?.branch ?? task.handoff?.git_branch ?? task.branch?.name ?? null;
    return {
      task_id: task.id,
      title: briefText(task.title, 140),
      status: task.status,
      ...(commitSha ? { commit_sha: commitSha } : {}),
      ...(branch ? { branch } : {}),
    };
  });
}

function extractDecisions(epicTasks: readonly LocalTask[]): string[] {
  const raw: string[] = [];
  for (const task of epicTasks) {
    for (const decision of task.handoff?.key_decisions ?? []) {
      raw.push(decision);
    }
  }
  return dedupeTrimmed(raw, 10, 220);
}

function extractOutcomes(epicTasks: readonly LocalTask[]): string[] {
  const raw: string[] = [];
  for (const task of epicTasks) {
    if (task.handoff?.notes_for_next_agent) {
      raw.push(`${task.title}: ${task.handoff.notes_for_next_agent}`);
    } else if (task.status === "DONE") {
      raw.push(`${task.title} (DONE)`);
    }
  }
  return dedupeTrimmed(raw, 10, 220);
}

function extractUnresolvedRisks(epicTasks: readonly LocalTask[]): string[] {
  const raw: string[] = [];
  for (const task of epicTasks) {
    if (task.status === "BLOCKED" && task.blocker) {
      raw.push(`[${task.blocker.category}] ${task.title}: ${task.blocker.reason}`);
    } else if (task.status === "REVISION_REQUESTED" && task.feedback) {
      raw.push(`[revision] ${task.title}: ${task.feedback}`);
    } else if (task.stale) {
      raw.push(`[stale] ${task.title} needs downstream re-verification`);
    } else if (task.status !== "DONE") {
      raw.push(`[${task.status}] ${task.title} pending completion`);
    }
  }
  return dedupeTrimmed(raw, 8, 220);
}

/**
 * Enforce `EPIC_SUMMARY_MAX_BYTES` on the serialized JSON representation of `VersionedEpicSummary`,
 * setting `byte_length` to the exact UTF-8 byte length of the resulting JSON payload.
 */
export function boundEpicSummary(
  draft: Omit<VersionedEpicSummary, "byte_length">,
  maxBytes: number = EPIC_SUMMARY_MAX_BYTES,
): VersionedEpicSummary {
  const working: VersionedEpicSummary = {
    ...draft,
    overview: briefText(draft.overview, 600),
    key_decisions: [...draft.key_decisions],
    task_refs: [...draft.task_refs],
    outcomes: [...draft.outcomes],
    unresolved_risks: [...draft.unresolved_risks],
    byte_length: 0,
  };

  const measure = (candidate: VersionedEpicSummary): number => {
    let size = utf8Bytes(JSON.stringify(candidate));
    while (candidate.byte_length !== size) {
      candidate.byte_length = size;
      size = utf8Bytes(JSON.stringify(candidate));
    }
    return size;
  };

  let size = measure(working);
  if (size <= maxBytes) return working;

  working.truncated = true;

  while (size > maxBytes) {
    if (working.task_refs.length > 3) {
      working.task_refs.pop();
    } else if (working.outcomes.length > 2) {
      working.outcomes.pop();
    } else if (working.key_decisions.length > 2) {
      working.key_decisions.pop();
    } else if (working.unresolved_risks.length > 2) {
      working.unresolved_risks.pop();
    } else if (working.overview.length > 140) {
      working.overview = briefText(working.overview, Math.max(80, working.overview.length - 80));
    } else if (working.task_refs.length > 1) {
      working.task_refs.pop();
    } else if (working.outcomes.length > 0) {
      working.outcomes.pop();
    } else if (working.key_decisions.length > 0) {
      working.key_decisions.pop();
    } else if (working.unresolved_risks.length > 0) {
      working.unresolved_risks.pop();
    } else {
      working.task_refs = [];
      working.overview = briefText(working.overview, 80);
      size = measure(working);
      break;
    }
    size = measure(working);
  }

  return working;
}

/** Check whether an epic's stored summary is missing, invalid, or out of sync with current tasks. */
export function isEpicSummaryStale(epic: LocalEpic, allTasks: readonly LocalTask[]): boolean {
  if (!epic.summary) return true;
  const parsed = VersionedEpicSummarySchema.safeParse(epic.summary);
  if (!parsed.success) return true;
  const epicTasks = allTasks.filter((t) => t.epicId === epic.id);
  const doneCount = epicTasks.filter((t) => t.status === "DONE").length;
  return (
    parsed.data.source_task_count !== epicTasks.length || parsed.data.done_task_count !== doneCount
  );
}

/**
 * Build or update a versioned epic summary from current tasks and optional user/orchestrator inputs.
 * Supports optimistic concurrency via `expected_version` or auto-increments version when omitted.
 */
export function upsertVersionedEpicSummary(
  epic: LocalEpic,
  allTasks: readonly LocalTask[],
  options: {
    nowIso?: string;
    overview?: string;
    key_decisions?: readonly string[];
    outcomes?: readonly string[];
    unresolved_risks?: readonly string[];
    expected_version?: number;
  } = {},
): VersionedEpicSummary {
  const currentSummary =
    epic.summary && VersionedEpicSummarySchema.safeParse(epic.summary).success
      ? epic.summary
      : null;
  const currentVersion = currentSummary?.version ?? 0;

  if (options.expected_version !== undefined && options.expected_version !== currentVersion) {
    throw new LocalServiceError(
      "epic_summary_version_conflict",
      `Ringkasan epic "${epic.title}" saat ini versi ${currentVersion} (expected_version=${options.expected_version}). Baca ulang lalu kirim versi yang sesuai.`,
      { current_version: currentVersion, expected_version: options.expected_version },
    );
  }

  const epicTasks = allTasks.filter((t) => t.epicId === epic.id);
  const doneCount = epicTasks.filter((t) => t.status === "DONE").length;
  const nowIso = options.nowIso ?? new Date().toISOString();

  const overview = options.overview
    ? briefText(options.overview, 600)
    : synthesizeOverview(epic, epicTasks);
  const keyDecisions = options.key_decisions
    ? dedupeTrimmed(options.key_decisions, 12, 240)
    : extractDecisions(epicTasks);
  const outcomes = options.outcomes
    ? dedupeTrimmed(options.outcomes, 12, 240)
    : extractOutcomes(epicTasks);
  const unresolvedRisks = options.unresolved_risks
    ? dedupeTrimmed(options.unresolved_risks, 10, 240)
    : extractUnresolvedRisks(epicTasks);
  const taskRefs = extractTaskRefs(epicTasks);

  const summary = boundEpicSummary({
    version: currentVersion + 1,
    updated_at: nowIso,
    source_task_count: epicTasks.length,
    done_task_count: doneCount,
    overview,
    key_decisions: keyDecisions,
    task_refs: taskRefs,
    outcomes,
    unresolved_risks: unresolvedRisks,
  });

  epic.summary = summary;
  return summary;
}

/**
 * Format a compact epic summary excerpt for `claim_task` (`context_pack.epic_summary`) or
 * `get_project_context` (`epic_summary`), falling back safely when summary is stale or missing.
 */
export function resolveEpicSummaryText(
  epic: LocalEpic,
  allTasks: readonly LocalTask[],
  maxChars = 240,
): string {
  try {
    const epicTasks = allTasks.filter((t) => t.epicId === epic.id);
    const validSummary =
      epic.summary && VersionedEpicSummarySchema.safeParse(epic.summary).success
        ? epic.summary
        : null;
    const stale = !validSummary || isEpicSummaryStale(epic, allTasks);

    if (validSummary && !stale) {
      const parts: string[] = [`[v${validSummary.version}] ${validSummary.overview}`];
      if (validSummary.key_decisions.length > 0) {
        parts.push(`Decisions: ${validSummary.key_decisions.slice(0, 2).join("; ")}`);
      }
      if (validSummary.outcomes.length > 0) {
        parts.push(`Outcomes: ${validSummary.outcomes.slice(0, 2).join("; ")}`);
      }
      if (validSummary.unresolved_risks.length > 0) {
        parts.push(`Risks: ${validSummary.unresolved_risks.slice(0, 2).join("; ")}`);
      }
      return briefText(parts.join(" | "), maxChars);
    }

    // Safe fallback when missing or stale: synthesize compact summary without mutating DB.
    const base = `${epic.title}${epic.description ? `: ${epic.description}` : ""}`;
    if (!validSummary || epicTasks.length === 0) {
      return briefText(base, maxChars);
    }
    const decisions = extractDecisions(epicTasks);
    const risks = extractUnresolvedRisks(epicTasks);
    const parts: string[] = [validSummary ? `[v${validSummary.version}·stale] ${base}` : base];
    if (decisions.length > 0) {
      parts.push(`Decisions: ${decisions.slice(0, 2).join("; ")}`);
    }
    if (risks.length > 0) {
      parts.push(`Risks: ${risks.slice(0, 2).join("; ")}`);
    }
    return briefText(parts.join(" | "), maxChars);
  } catch {
    return briefText(`${epic.title}${epic.description ? `: ${epic.description}` : ""}`, maxChars);
  }
}
