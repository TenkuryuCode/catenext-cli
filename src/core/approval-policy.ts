import type { ManageTaskInput } from "@catenext/shared";
import { z } from "zod";
import { LocalServiceError } from "./errors.js";

export const HUMAN_APPROVAL_COMMANDS = {
  approve_plan: "catenext task approve",
  approve: "catenext review approve",
} as const;

export type ApprovalAction = keyof typeof HUMAN_APPROVAL_COMMANDS;
export const ApprovalSnapshotSchema = z.string().regex(/^[a-f0-9]{64}$/);

function sanitizeCliControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    if (ch === "\r") out += "\\r";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else {
      const code = ch.charCodeAt(0);
      if (
        (code >= 0 && code <= 0x1f) ||
        code === 0x7f ||
        (code >= 0x80 && code <= 0x9f) ||
        code === 0x2028 ||
        code === 0x2029
      ) {
        continue;
      }
      out += ch;
    }
  }
  return out;
}

function quoteCliArg(value: string, alwaysQuote = false): string {
  const clean = sanitizeCliControlChars(value);
  if (!alwaysQuote && /^[A-Za-z0-9._:/@-]+$/.test(clean)) {
    return clean;
  }
  return `'${clean.replaceAll("'", "'\\''")}'`;
}

/** Fixed transition each approval command records; `kind` names it in the human prompt. */
export const APPROVAL_TRANSITIONS = {
  approve_plan: { kind: "plan", from: "DRAFT", to: "TODO" },
  approve: { kind: "handoff", from: "NEEDS_REVIEW", to: "DONE" },
} as const satisfies Record<ApprovalAction, { kind: string; from: string; to: string }>;

/** Exact human command for one decision; snapshot defaults to a placeholder. */
export function approvalCommand(action: ApprovalAction, taskId: string, snapshot?: string): string {
  const id = quoteCliArg(taskId);
  const digest = snapshot !== undefined ? quoteCliArg(snapshot) : "<approval_snapshot>";
  return `${HUMAN_APPROVAL_COMMANDS[action]} ${id} --if-snapshot ${digest}`;
}

const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const PROMPT_TITLE_MAX = 80;

/** One-line, quote-safe title for a terminal prompt (no control, bidi or C1 characters). */
export function sanitizePromptTitle(title: string): string {
  const chars = [...title.replace(BIDI_CONTROLS, "").trim()];
  const short =
    chars.length > PROMPT_TITLE_MAX ? `${chars.slice(0, PROMPT_TITLE_MAX - 1).join("")}…` : title;
  return sanitizeCliControlChars(
    short.replace(BIDI_CONTROLS, "").trim().replaceAll("\\", "\\\\").replaceAll('"', '\\"'),
  );
}

/** Interactive confirm text printed on stderr before an approval write. */
export function approvalPrompt(input: {
  action: ApprovalAction;
  task_id: string;
  title: string;
  status: string;
  snapshot: string;
}): string {
  const { kind, to } = APPROVAL_TRANSITIONS[input.action];
  const from = sanitizeCliControlChars(input.status);
  return `Approve ${kind} ${input.task_id.slice(0, 8)} "${sanitizePromptTitle(input.title)}" (${from}->${to}), snapshot ${input.snapshot.slice(0, 12)}? [y/N] `;
}

export function requireHumanApproval(
  caller: "human" | "agent",
  input: Pick<z.output<typeof ManageTaskInput>, "action" | "task_id">,
): void {
  if (caller === "human" || (input.action !== "approve" && input.action !== "approve_plan")) return;
  throw new LocalServiceError(
    "human_approval_required",
    `Aksi ${input.action} tidak bisa lewat MCP; agen MCP tidak boleh menyetujui. Hanya setelah balasan manusia yang eksplisit (1) untuk kartu ini, orchestrator menjalankan lewat CLI: \`${approvalCommand(input.action, input.task_id)}\` (snapshot dari kartu \`catenext brief --json\`).`,
  );
}

/** Enforce CLI-only human authorization for starting a bounded local epic run. */
export function requireHumanEpicRunApproval(
  caller: "human" | "agent",
  input: {
    action: string;
    epic_id: string;
    base?: string;
    check?: string;
    snapshot?: string;
  },
): void {
  if (caller === "human" || input.action !== "start") return;
  const epicId = quoteCliArg(input.epic_id);
  const base = input.base !== undefined ? quoteCliArg(input.base) : "<branch>";
  const check = input.check !== undefined ? quoteCliArg(input.check, true) : '"<command>"';
  const snapshot = input.snapshot !== undefined ? quoteCliArg(input.snapshot) : "<sha256>";
  throw new LocalServiceError(
    "human_approval_required",
    `Aksi epic_run start hanya lewat CLI setelah persetujuan manusia. Jalankan \`catenext epic run start ${epicId} --base ${base} --check ${check} --if-snapshot ${snapshot}\` dari terminal; agen MCP tidak boleh memulai epic run.`,
  );
}

/** Untrusted free text (summary, notes, branch) made safe to print: no control/bidi/C1 chars. */
export function sanitizeDisplayText(value: string, max = 600): string {
  const clean = sanitizeCliControlChars(value.replace(BIDI_CONTROLS, ""));
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
}
