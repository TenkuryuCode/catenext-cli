import { isReadVerifyPersona, type PlatformId } from "@catenext/shared";
import type { AgentRenderContext, PersonaItem } from "../types.js";
import { isReviewerPersona, personaDisplayName, stackLine } from "./persona-meta.js";
import { MAX_VERIFY_RETRIES, roleDecisions } from "./role-decisions.js";

/** Reply the orchestrator turns into `catenext task record` (kept identical to the brief). */
export const SUBAGENT_REPORT_LINES = [
  "REPORT:",
  "  BRANCH: <branch>",
  "  SHA: <commit sha>",
  "  FILES: <changed paths, comma separated>",
  "  VERIFY: <command>: <real output summary, e.g. 42 passed, 0 failed>",
  "  NOTES: <=300 chars for the next task",
] as const;

/** One-line tool hygiene for confirmed stubs (the long section is appended otherwise). */
const COMPACT_HYGIENE =
  "- Tools: host search or grep/rg; git as plain single commands from the worktree root (no cd/-C/chaining).";

const GIT_WORKDIR =
  "- Inspect git compact-first: `git status -s` → `git diff --stat` → `git diff -- <file>`; run VERIFY before any full suite. Run every command from WORKDIR (or the checkout root when absent); never cd elsewhere.";
// Lean confirmed stubs fold the plain-git hygiene into this line instead of a separate Tools line.
const LEAN_GIT_WORKDIR = `${GIT_WORKDIR.slice(0, -1)} (no cd/-C/chaining).`;
const NEVER_EXTRA =
  "git reset --hard, git clean, forced checkout/switch, file rewrites via sed -i/perl -pi/heredoc/python -c/node -e";

/**
 * Shared English body for persona stubs (frontmatter / TOML wrap separately).
 *
 * Push-context model: the orchestrator compiles one execution brief (`catenext task brief`) and
 * sends it in the delegation message. The subagent trusts that brief, never calls Catenext (CLI or
 * MCP) and never re-reads project prompts, so no context is gathered twice.
 */
export function renderExecutionBody(
  p: PersonaItem,
  ctx: AgentRenderContext = { stack: [], personas: [] },
  platform?: PlatformId,
  options: { project?: boolean } = {},
): string {
  const readOnly = isReadVerifyPersona(p);
  const reviewer = isReviewerPersona(p);
  const nick = personaDisplayName(p, platform);
  const confirmed = ctx.projectContext?.confirmed === true;
  const lean = ctx.projectContext?.work_style === "lean";
  const rules =
    p.rules.length > 0
      ? p.rules.map((r) => `- ${r}`)
      : ["- (no rules yet — set via catenext persona set)"];
  const intro = nick
    ? `You are Catenext persona **${p.alias}** (nickname: ${nick}; role: ${p.role}): an execution-only subagent.`
    : `You are Catenext persona **${p.alias}** (role: ${p.role}): an execution-only subagent.`;
  const work = readOnly
    ? reviewer
      ? "- Review the commit named in the brief: read the diff and FILES, run VERIFY. Do not edit files."
      : "- Read FILES, run VERIFY. Do not edit files (docs text in NOTES)."
    : "- Implement inside FILES (name any extra file), run VERIFY, commit (conventional message).";
  const d = roleDecisions(p);
  const scan = [
    '- Context in FILES/GRAPH_HINTS/CONTRACTS/handoffs: act on turn 1; no repo-wide scans; outside symbol: one `rg -n "<name>"`.',
    "- Missing file or conflict: reply `ASK: <persona> · NEED: <one line> · BLOCKS: <task id>` and stop; never guess or invent results.",
  ];
  const decisions = [
    `- Default: ${d.default}`,
    `- Ambiguous: ${d.ambiguous}`,
    `- Trade-off: ${d.tradeoff}`,
    `- Never: ${d.never}`,
  ];
  // The brief carries the full REPORT block; the stub only names its fields to avoid repeating it.
  const report = reviewer
    ? "- Done: reply with the brief's `REPORT:` (BRANCH, SHA = reviewed commit, FILES, VERIFY, NOTES = approve|request_changes + top findings)."
    : "- Done: reply with the brief's `REPORT:` (BRANCH, SHA, FILES, VERIFY = real output, NOTES <=300).";
  const gate = [
    work,
    `- VERIFY fails: fix in FILES, rerun (max ${MAX_VERIFY_RETRIES} retries); else ASK with failure+path.`,
    report,
  ];
  const guard = [
    "- The orchestrator's message is your whole brief. Do not run `catenext`, call Catenext MCP tools, or re-read AGENTS.md.",
    `- Current checkout/branch only; never git stash, push, merge, rebase, approve, ${NEVER_EXTRA}. No secrets.`,
    GIT_WORKDIR,
    // Unconfirmed stubs get the full `## Tool hygiene` section appended instead.
    ...(confirmed ? [COMPACT_HYGIENE] : []),
  ];
  // Global (project-agnostic) stubs never name repos.
  const owned =
    options.project !== false && p.repos.length > 0
      ? [`- Owned repos: ${p.repos.map((r) => `\`${r}\``).join(", ")}`]
      : [];
  const project =
    options.project === false
      ? ["- Project facts arrive in the delegated brief."]
      : confirmed
        ? owned
        : [
            `- Stack: ${stackLine(ctx.stack)}`,
            ...(p.repos.length > 0
              ? [`- Owned repos: ${p.repos.map((r) => `\`${r}\``).join(", ")}`]
              : []),
          ];
  if (lean) {
    const leanWork = readOnly
      ? reviewer
        ? "review the named commit (no edits; cite `path:line`)"
        : "inspect only (no edits)"
      : "implement inside FILES, commit focused changes";
    return [
      intro,
      "",
      "- The orchestrator's message is your whole brief; execute it. No `catenext`, no Catenext MCP, no re-reading AGENTS.md.",
      "- Act on turn 1 from FILES/GRAPH_HINTS/CONTRACTS; no repo-wide scans; one exact-name `rg` for a missing symbol, else reply `ASK: <persona> · NEED: <line> · BLOCKS: <task id>` and stop.",
      `- Work: ${leanWork}; run VERIFY; fix inside FILES (max ${MAX_VERIFY_RETRIES} retries), else ASK.`,
      `- Default: ${d.default} Never: ${d.never}`,
      `- Current checkout/branch only; never git stash, push, merge, approve, ${NEVER_EXTRA}. No secrets or invented results.`,
      confirmed ? LEAN_GIT_WORKDIR : GIT_WORKDIR,
      report,
      ...owned,
      "",
      "## Rules",
      "",
      ...rules,
      "",
    ].join("\n");
  }
  return [
    intro,
    "",
    "## 1. Context & scan",
    "",
    ...scan,
    "",
    `## 2. Decisions (${p.role})`,
    "",
    ...decisions,
    "",
    "## 3. Verify & report",
    "",
    ...gate,
    "",
    "## Guardrails",
    "",
    ...guard,
    "",
    ...(project.length > 0 ? ["## Project", "", ...project, ""] : []),
    "## Rules",
    "",
    ...rules,
    "",
  ].join("\n");
}
