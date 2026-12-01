export {
  CLI_FALLBACK_RULES,
  CORE_RULES as ORCHESTRATOR_RULES,
  GENERAL_RULES,
} from "./prompts/core.js";

/** Input for a short English delegation paste. */
export interface TaskDelegatePromptInput {
  taskId: string;
  title: string;
  promptInstruction: string;
  status: string;
  personaAlias?: string | null;
  role?: string | null;
  targetRepo?: string | null;
  reviewFeedback?: string | null;
  layout?: "monorepo" | "polyrepo";
  folderHint?: string | null;
  stack?: string[] | null;
}

/** Short English delegation prompt for the orchestrator to paste to a subagent. */
export function renderTaskDelegatePrompt(input: TaskDelegatePromptInput): string {
  const alias = input.personaAlias?.trim() || null;
  const repo = input.targetRepo?.trim() || null;
  const folder =
    input.folderHint?.trim() ||
    (repo ? `checkout whose repo_name is \`${repo}\`` : "the matching repo folder");
  const monorepo = input.layout === "monorepo";
  const who = alias
    ? `\`${alias}\`${input.role ? ` (${input.role})` : ""}`
    : input.role
      ? `persona role \`${input.role}\``
      : "the owning persona";
  const stack = input.stack && input.stack.length > 0 ? input.stack.join(", ") : null;

  const lines = [
    `Delegate this Catenext task to ${who}. Do not implement it yourself unless I ask.`,
    "",
    "GOAL: complete the task and hand off with verify evidence",
    `SCOPE: task \`${input.taskId}\` · ${input.title}${repo ? ` · repo \`${repo}\`` : ""}`,
    `CONTEXT: status=${input.status}${stack ? ` · stack=${stack}` : ""}`,
    "CONSTRAINTS: use the claimed checkout and task branch; never publish credentials/secrets (paths only); no code dumps; do not merge default/main",
    "DONE WHEN: tests/verify noted from that worktree; complete_handoff → NEEDS_REVIEW",
    "",
    input.promptInstruction.trim().slice(0, 800),
  ];

  if (input.reviewFeedback?.trim()) {
    lines.push("", `revision feedback: ${input.reviewFeedback.trim().slice(0, 400)}`);
  }

  const sub = alias ? `\`${alias}\`` : "the right persona";
  lines.push(
    "",
    `1. Start from ${folder}; work only in the checkout returned by claim.`,
    `2. Call subagent ${sub} for **only** \`${input.taskId}\`.`,
    monorepo
      ? "3. Epic mode: claim without worktree flags. Task mode: use `--create-worktree` or `--worktree` (required in monorepo). Commit only on the task branch."
      : "3. Epic mode: claim without worktree flags. Task mode: use `--create-worktree` or `--worktree` for parallel work. Commit only on the task branch.",
    "4. `complete_handoff` / `catenext done` → NEEDS_REVIEW. Epic integration runs only on human approval; default landing needs separate authorization.",
    "5. Report: status, worktree/branch, commit, PR URL if any, verify command.",
  );

  return lines.join("\n");
}
