import { isReadVerifyPersona } from "./persona.js";
import { RUN_STEP } from "./prompts/run-step.js";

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
  scope_files?: string[] | null;
  doc_refs?: string[] | null;
  verify_command?: string | null;
  graph_hints?: string | null;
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
  const scopeFiles = (input.scope_files ?? []).map((s) => s.trim()).filter(Boolean);
  const docRefs = (input.doc_refs ?? []).map((s) => s.trim()).filter(Boolean);
  const verifyCmd = input.verify_command?.trim() || null;
  // Read/verify personas have no shell on some platforms, so they keep the plain handoff step.
  const runStep =
    verifyCmd && !isReadVerifyPersona({ alias: alias ?? "", role: input.role ?? "" })
      ? `${RUN_STEP.replaceAll("<id>", input.taskId)} `
      : "";
  const graphHints = input.graph_hints?.trim() || null;

  const lines = [
    `Delegate this Catenext task to ${who}. Do not implement it yourself unless I ask.`,
    "",
    "GOAL: complete the task and hand off with verify evidence",
    `SCOPE: task \`${input.taskId}\` · ${input.title}${repo ? ` · repo \`${repo}\`` : ""}`,
    ...(scopeFiles.length > 0 ? [`FILES: ${scopeFiles.slice(0, 20).join(", ")}`] : []),
    `CONTEXT: status=${input.status}${stack ? ` · stack=${stack}` : ""}${docRefs.length > 0 ? ` · docs=${docRefs.slice(0, 10).join(", ")}` : ""}`,
    ...(graphHints ? [`GRAPH_HINTS: ${graphHints.slice(0, 600)}`] : []),
    "CONSTRAINTS: use the claimed checkout and task branch; never publish credentials/secrets (paths only); no code dumps; do not merge default/main",
    `DONE WHEN: ${verifyCmd ? `\`${verifyCmd.slice(0, 300)}\` passes` : "tests/verify noted"} from that worktree; complete_handoff → NEEDS_REVIEW`,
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
    `4. ${runStep || "`complete_handoff` / `catenext done` "}→ NEEDS_REVIEW. Epic integration runs only on human approval; default landing needs separate authorization.`,
    "5. Report: status, worktree/branch, commit, PR URL if any, verify command.",
  );

  return lines.join("\n");
}
