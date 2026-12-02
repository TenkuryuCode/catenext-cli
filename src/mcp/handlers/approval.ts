import type {
  ApprovalCardOutcome,
  McpToolInput,
  McpToolOutput,
  RuntimeContext,
} from "@catenext/shared";
import { z } from "zod";
import {
  APPROVAL_TRANSITIONS,
  sanitizeDisplayText,
  sanitizePromptTitle,
} from "../../core/approval-policy.js";
import { LocalServiceError } from "../../core/errors.js";
import { scrubText } from "../../core/scrubber.js";
import type { PendingApprovalCard } from "../../service/brief.js";
import type { LocalService } from "../../service/index.js";
import { ServerRequestError } from "../server.js";

export const TERMINAL_FALLBACK_HINT =
  "Fall back to the 1/2/3 chat flow: present one card (1 approve / 2 revise / 3 next).";

/** A decline/cancel answered faster than this (ms) is flagged as possibly automatic. */
export const FAST_RESPONSE_THRESHOLD_MS = 1000;

/** Static hint (no task text) attached to near-instant decline/cancel outcomes. */
export const FAST_RESPONSE_MESSAGE =
  "The client answered before a human could plausibly read the dialog; it may be automatic. Do not treat it as a human decision. Ask the human with the 1/2/3 chat flow (1 approve / 2 revise / 3 next).";

/** Monotonic millisecond clock; injectable for tests. */
export type NowFn = () => number;

/** Strictly static elicitation form schema; never interpolated with untrusted task fields. */
export const ELICITATION_REQUESTED_SCHEMA = {
  type: "object",
  properties: {
    decision: {
      type: "string",
      title: "Decision",
      oneOf: [
        { const: "approve", title: "Approve" },
        { const: "revise", title: "Request revision" },
        { const: "skip", title: "Skip" },
      ],
    },
    feedback: {
      type: "string",
      title: "Revision feedback (required for revise, min 5 chars)",
      minLength: 5,
      maxLength: 2000,
    },
  },
  required: ["decision"],
} as const;

const ElicitResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

export type ElicitFn = (params: Record<string, unknown>) => Promise<unknown>;

/**
 * Build a scrubbed, control/bidi-safe elicitation message with tight length caps.
 * Runs `scrubText` on all untrusted fields before `sanitizePromptTitle` / `sanitizeDisplayText`.
 */
export function buildElicitationMessage(card: PendingApprovalCard): string {
  const { kind, to } = APPROVAL_TRANSITIONS[card.action];
  const taskId = sanitizeDisplayText(scrubText(card.task_id), 64);
  const status = sanitizeDisplayText(scrubText(card.status), 32);
  const title = sanitizePromptTitle(scrubText(card.title));
  const summary = sanitizeDisplayText(scrubText(card.summary), 300);
  const snapshot = sanitizeDisplayText(scrubText(card.snapshot), 64).slice(0, 12);

  const lines = [
    `Approve ${kind} ${taskId.slice(0, 8)} "${title}" (${status} -> ${to})`,
    `Task ID: ${taskId}`,
    `Summary: ${summary}`,
  ];
  if (card.verify_command) {
    lines.push(`Verify: ${sanitizeDisplayText(scrubText(card.verify_command), 200)}`);
  }
  if (card.handoff) {
    const branch = sanitizeDisplayText(scrubText(card.handoff.branch), 120);
    const commit = sanitizeDisplayText(scrubText(card.handoff.commit), 64);
    lines.push(
      `Branch: ${branch} | Commit: ${commit} | Files: ${card.handoff.files_modified.length}`,
    );
    if (card.handoff.verification_command) {
      lines.push(
        `Handoff verify: ${sanitizeDisplayText(scrubText(card.handoff.verification_command), 200)}`,
      );
    }
  }
  lines.push(`Snapshot: ${snapshot}`);
  return lines.join("\n");
}

function summarizeOutcomes(
  results: ApprovalCardOutcome[],
  isBatch: boolean,
): McpToolOutput<"request_approval"> {
  const approved = results.filter((r) => r.status === "approved").length;
  const revised = results.filter((r) => r.status === "revised").length;
  const skipped = results.filter((r) => r.status === "skipped").length;

  if (!isBatch && results.length === 1) {
    const single = results[0];
    if (single) {
      return {
        status: single.status,
        task_id: single.task_id,
        ...(single.new_status ? { new_status: single.new_status } : {}),
        ...(single.fallback_hint ? { fallback_hint: single.fallback_hint } : {}),
        results,
        approved,
        revised,
        skipped,
      };
    }
  }

  return {
    status: results.length === 0 ? "empty" : "completed",
    results,
    approved,
    revised,
    skipped,
  };
}

export async function handleRequestApproval(opts: {
  service: Pick<LocalService, "callTool"> &
    Partial<
      Pick<
        LocalService,
        "assertChatApprovalEnabled" | "prepareElicitationCards" | "applyElicitationDecision"
      >
    >;
  input: McpToolInput<"request_approval">;
  hasElicitationCapability: boolean;
  elicit?: ElicitFn;
  runtime?: RuntimeContext;
  /** Monotonic clock in ms (default `performance.now`); only used to time the client response. */
  now?: NowFn;
}): Promise<McpToolOutput<"request_approval">> {
  const { service, input } = opts;
  const now: NowFn = opts.now ?? (() => performance.now());
  if (
    typeof service.assertChatApprovalEnabled !== "function" ||
    typeof service.prepareElicitationCards !== "function" ||
    typeof service.applyElicitationDecision !== "function"
  ) {
    throw new LocalServiceError(
      "service_unavailable",
      "LocalService elicitation methods are unavailable.",
    );
  }

  // Gate 1: Fresh config read & enforce approval.mode === "chat" (fail closed).
  await service.assertChatApprovalEnabled();

  // Gate 2: Client must advertise elicitation capability.
  if (!opts.hasElicitationCapability || !opts.elicit) {
    throw new LocalServiceError(
      "elicitation_unsupported",
      "MCP client does not advertise elicitation capability. Use the 1/2/3 chat flow (1 approve / 2 revise / 3 next).",
    );
  }

  if (!input.task_id && !input.all) {
    throw new LocalServiceError("invalid_input", "Berikan `task_id` atau `all: true`.");
  }

  const isBatch = input.task_id === undefined;
  const initialCards = await service.prepareElicitationCards({
    taskId: input.task_id,
    all: input.all,
  });

  if (initialCards.length === 0) {
    return summarizeOutcomes([], isBatch);
  }

  const results: ApprovalCardOutcome[] = [];
  for (const initialCard of initialCards) {
    // For batching (`all: true`), capture a fresh snapshot immediately before each elicitation/create.
    let card = initialCard;
    if (isBatch) {
      try {
        const refreshed = await service.prepareElicitationCards({ taskId: initialCard.task_id });
        const nextCard = refreshed[0];
        if (!nextCard) continue;
        card = nextCard;
      } catch (err) {
        if (err instanceof LocalServiceError && err.code === "snapshot_changed") {
          results.push({
            task_id: initialCard.task_id,
            action: initialCard.action,
            status: "snapshot_changed",
            message: err.message,
          });
          continue;
        }
        if (
          err instanceof LocalServiceError &&
          (err.code === "invalid_transition" || err.code === "not_found")
        ) {
          continue;
        }
        throw err;
      }
    }

    let rawResponse: unknown;
    const startedAt = now();
    try {
      rawResponse = await opts.elicit({
        mode: "form",
        message: buildElicitationMessage(card),
        requestedSchema: ELICITATION_REQUESTED_SCHEMA,
      });
    } catch (err) {
      if (err instanceof ServerRequestError && err.code === "elicitation_timeout") {
        results.push({
          task_id: card.task_id,
          action: card.action,
          status: "elicitation_timeout",
          fallback_hint: TERMINAL_FALLBACK_HINT,
          message: err.message,
        });
      } else {
        results.push({
          task_id: card.task_id,
          action: card.action,
          status: "elicitation_failed",
          fallback_hint: TERMINAL_FALLBACK_HINT,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      if (isBatch) break;
      continue;
    }

    const responseMs = Math.max(0, Math.round(now() - startedAt));
    const parsed = ElicitResultSchema.safeParse(rawResponse);
    if (!parsed.success) {
      results.push({
        task_id: card.task_id,
        action: card.action,
        status: "elicitation_failed",
        fallback_hint: TERMINAL_FALLBACK_HINT,
        message: "Invalid elicitation response from MCP client.",
      });
      continue;
    }

    const response = parsed.data;
    if (response.action === "decline") {
      results.push({
        task_id: card.task_id,
        action: card.action,
        status: "declined",
        fallback_hint: TERMINAL_FALLBACK_HINT,
        response_ms: responseMs,
        ...(responseMs < FAST_RESPONSE_THRESHOLD_MS ? { message: FAST_RESPONSE_MESSAGE } : {}),
      });
      continue;
    }

    if (response.action === "cancel") {
      results.push({
        task_id: card.task_id,
        action: card.action,
        status: "cancelled",
        fallback_hint: TERMINAL_FALLBACK_HINT,
        response_ms: responseMs,
        ...(responseMs < FAST_RESPONSE_THRESHOLD_MS ? { message: FAST_RESPONSE_MESSAGE } : {}),
      });
      if (isBatch) break;
      continue;
    }

    // response.action === "accept"
    const decision = response.content?.decision;
    if (decision !== "approve" && decision !== "revise" && decision !== "skip") {
      throw new LocalServiceError("invalid_input", "Keputusan elicitation tidak valid.");
    }
    const feedback =
      typeof response.content?.feedback === "string" ? response.content.feedback : undefined;

    try {
      const outcome = await service.applyElicitationDecision({
        taskId: card.task_id,
        action: card.action,
        ifSnapshot: card.snapshot,
        decision,
        feedback,
        runtime: opts.runtime,
      });
      results.push(outcome);
    } catch (err) {
      if (isBatch && err instanceof LocalServiceError && err.code === "snapshot_changed") {
        results.push({
          task_id: card.task_id,
          action: card.action,
          status: "snapshot_changed",
          message: err.message,
        });
        continue;
      }
      throw err;
    }
  }

  return summarizeOutcomes(results, isBatch);
}
