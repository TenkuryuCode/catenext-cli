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
  const graphHints = input.graph_hints?.trim() || null;

  const lines = [
    `Delegate this Catenext task to ${who}. Do not implement it yourself unless I ask.`,
    "",
    "GOAL: complete the task and reply with a REPORT (branch, SHA, files, real verify output, notes)",
    `SCOPE: task \`${input.taskId}\` · ${input.title}${repo ? ` · repo \`${repo}\`` : ""}`,
    ...(scopeFiles.length > 0 ? [`FILES: ${scopeFiles.slice(0, 20).join(", ")}`] : []),
    `CONTEXT: status=${input.status}${stack ? ` · stack=${stack}` : ""}${docRefs.length > 0 ? ` · docs=${docRefs.slice(0, 10).join(", ")}` : ""}`,
    ...(graphHints ? [`GRAPH_HINTS: ${graphHints.slice(0, 600)}`] : []),
    "CONSTRAINTS: work in the given checkout/branch; do not run catenext; never publish credentials/secrets (paths only); no code dumps; no push, merge, or stash",
    `DONE WHEN: ${verifyCmd ? `\`${verifyCmd.slice(0, 300)}\` passes` : "tests/verify noted"}; focused commit; REPORT sent`,
    "",
    input.promptInstruction.trim().slice(0, 800),
  ];

  if (input.reviewFeedback?.trim()) {
    lines.push("", `revision feedback: ${input.reviewFeedback.trim().slice(0, 400)}`);
  }

  const sub = alias ? `\`${alias}\`` : "the right persona";
  lines.push(
    "",
    `1. \`catenext task start ${input.taskId}\`, then send ${sub} the output of \`catenext task brief ${input.taskId}\` (start from ${folder}${monorepo ? "; monorepo: use the host's worktree isolation" : ""}).`,
    `2. On REPORT: check SHA and verify, then \`catenext task record ${input.taskId} --commit <sha> --branch <branch> --verify "<cmd: output>" --notes "..."\` → NEEDS_REVIEW.`,
    "3. Present the APPROVAL NEEDED card; approval only on an explicit human reply.",
  );

  return lines.join("\n");
}
