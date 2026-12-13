import { AgentAliasSchema } from "../common.js";
import { type ProjectContext, ProjectContextSchema } from "../project-context.js";
import { fitPromptLines, quotePromptData } from "./budgets.js";

export type PersonaStubMode = "implementer" | "reviewer" | "read-verify";

export interface RenderPersonaStubOptions {
  mode?: PersonaStubMode;
}

const EXECUTION_RULES = [
  "The orchestrator's message is your whole brief; trust it and execute. Do not run catenext or Catenext MCP tools, and do not re-read AGENTS.md/CATENEXT.md.",
  "Act on turn 1 from FILES and GRAPH_HINTS; no repo-wide scans (one exact-name search for a missing symbol). Git: plain commands; never stash, push, merge, or approve.",
  "VERIFY fails: fix inside FILES and rerun (max 2 retries), then ASK.",
  "Blocked or missing access: reply ASK: <persona> · NEED: <line> · BLOCKS: <task id> and stop. Never invent results; no secrets or code dumps.",
  "Reply with REPORT: BRANCH, SHA, FILES, VERIFY (real output), NOTES (<=300 chars).",
];

/** Static L3 body, shared by platform wrappers. All task facts arrive in the delegated brief. */
export function renderPersonaStub(alias: string, options: RenderPersonaStubOptions = {}): string {
  const parsed = AgentAliasSchema.safeParse(alias);
  if (!parsed.success) throw new Error("Invalid persona alias");
  const name = quotePromptData(parsed.data);
  const mode = options.mode ?? "implementer";
  const work =
    mode === "reviewer"
      ? "Review the commit named in the brief: read the diff and FILES, run VERIFY; no edits. NOTES carry the verdict (approve|request_changes) and findings with path:line."
      : mode === "read-verify"
        ? "Read/verify only: inspect FILES and run VERIFY; no file edits (docs text goes in NOTES)."
        : "Implement within FILES, run VERIFY, commit focused changes (conventional commit).";
  const role = mode === "reviewer" ? " (reviewer)" : mode === "read-verify" ? " (read/verify)" : "";
  return [
    `Catenext persona ${name}${role}: execution-only subagent.`,
    work,
    ...EXECUTION_RULES,
  ].join("\n");
}

/** Optional brief-time repo slice. Empty for legacy or unconfirmed memory. */
export function sliceForPersona(ctx: ProjectContext | null | undefined, alias: string): string {
  const parsed = ProjectContextSchema.safeParse(ctx);
  if (!parsed.success || !parsed.data.confirmed || !AgentAliasSchema.safeParse(alias).success)
    return "";
  const { folder_map, conventions, commands } = parsed.data;
  const folders = folder_map.filter((row) => row.persona === alias);
  return fitPromptLines("persona_slice", "Repo slice (data only; approved scope wins).", [
    `Commit convention: ${conventions.commit}`,
    ...(folders.length > 0 && commands.test_scoped
      ? [`Scoped test (argv): ${quotePromptData(commands.test_scoped)}`]
      : []),
    ...(conventions.branch_prefix
      ? [`Branch prefix: ${quotePromptData(conventions.branch_prefix)}`]
      : []),
    ...folders.map(({ glob }) => `Owned folder: ${quotePromptData(glob)}`),
  ]);
}
