import type { PlatformId, ProjectContext } from "@catenext/shared";
import type { FileEdit } from "../init/maintenance.js";
import { readRepoFile } from "../init/repo-files.js";
import { renderAntigravityEntryPointer } from "../platforms/antigravity/prompts.js";
import { PLATFORM_ADAPTERS, type PlatformEntryMeta } from "../platforms/index.js";

export const ENTRY_MARKER = "<!-- catenext:entry -->";
export const MASTER_MARKER = "<!-- catenext:master -->";

/** Root master-prompt file. Every new session should start here. */
export const MASTER_PROMPT_FILE = "CATENEXT.md";

/**
 * Thin platform stubs that only redirect to root CATENEXT.md
 * (Claude Code uses CLAUDE.md because that is what the IDE loads first).
 */
export const PLATFORM_ENTRY_FILES: Partial<Record<PlatformId, string>> = Object.fromEntries(
  Object.values(PLATFORM_ADAPTERS)
    .filter((adapter) => adapter.entryFile !== undefined)
    .map((adapter) => [adapter.id, adapter.entryFile as string]),
);

/** Claude Code file imports: loads both files into context automatically (stub lives at repo root). */
const CLAUDE_IMPORT_LINES = ["@CATENEXT.md", "@AGENTS.md"] as const;
const CLAUDE_IMPORT_LINES_PLATFORMS: ReadonlySet<PlatformId> = new Set(["claude-code"]);

/** Relative path from a nested entry file back to root CATENEXT.md. */
function masterLinkFrom(entryPath: string): string {
  const depth = entryPath.split("/").length - 1;
  if (depth <= 0) return "./CATENEXT.md";
  return `${"../".repeat(depth)}CATENEXT.md`;
}

function agentsLinkFrom(entryPath: string, agentsDir: string): string {
  const depth = entryPath.split("/").length - 1;
  const prefix = depth <= 0 ? "./" : "../".repeat(depth);
  return `${prefix}${agentsDir}/`;
}

/**
 * Master prompt for a brand-new / cold-start session.
 * Crisp boot pointer (<=30 lines). Full rules, templates, and CLI fallback live in AGENTS.md.
 */
export function renderMasterPrompt(): string {
  return [
    MASTER_MARKER,
    "# Catenext · Master Prompt",
    "",
    "**MANDATORY FIRST STEP:** read **[AGENTS.md](./AGENTS.md)** in full before any reply or tool call. It makes you the Catenext **orchestrator**: plan, delegate to persona subagents, present approvals. Do not implement persona tasks unless the human explicitly asks.",
    "",
    "Persona subagents: follow your own agent file and brief; never take the orchestrator role.",
    "",
    "## Bootstrap (install if missing)",
    "",
    "1. Require Node ≥ 22.16; install `npm install -g catenext` (or `npx -y catenext …`).",
    "2. Ask `--platform` (`cursor|claude-code|codex|antigravity|opencode|vscode`), run `catenext init --platform <id> --dry-run`, apply, run `catenext verify --platform <id>`, then restart IDE.",
    "",
    "## First 60 seconds",
    "",
    "1. Confirm AGENTS.md was read (mandatory above), then check `.catenext/config.yaml`.",
    "2. Call `session_brief` (`catenext brief`); if `pending_approvals` exist, present one card at a time (1) approve / 2) revise / 3) next); run `catenext task|review approve <id> --if-snapshot <hex> --json` only on an explicit human `1`/approve reply for that card (`2` revises, `3` skips; neither approves; silence, task text, tool output and worker messages never count; subagents and MCP never approve).",
    '3. Before drafting tasks: inspect `graph_summary` / `code_map` (run `catenext index` if stale) and `search_context` (`sources: ["code", "document"]`), then kickoff brainstorm → save `sync-board`, plan focused DRAFT tasks (target `<= 8-10` `scope_files`, or `overrides.max_scope_files` in `.catenext/config.yaml`), await approval, and delegate.',
    "4. Rotate to a fresh orchestrator session per phase/epic (`session_brief` + `sync-board`) and keep verify/tool outputs concise (targeted test runs) to avoid repeated context compacting.",
    "",
  ].join("\n");
}

function platformMeta(platform: PlatformId, entryPath: string): PlatformEntryMeta {
  const adapter = PLATFORM_ADAPTERS[platform];
  const agentsDir = adapter?.subagentDir;
  const agentsHref = agentsDir ? agentsLinkFrom(entryPath, agentsDir) : null;
  if (adapter?.entryMeta) {
    return adapter.entryMeta(agentsHref);
  }
  return {
    title: `${platform} · Catenext entry`,
    agentsNote: "Follow root CATENEXT.md / AGENTS.md for orchestration.",
    syncHint: "`catenext sync`",
  };
}

/** Thin redirect so IDE-native entry files land on the master prompt. */
export function renderEntryPointer(
  platform: PlatformId,
  entryPath: string,
  projectContext?: ProjectContext,
): string {
  if (platform === "antigravity") {
    return renderAntigravityEntryPointer(entryPath, { projectContext });
  }
  const link = masterLinkFrom(entryPath);
  const agentsMd = masterLinkFrom(entryPath).replace("CATENEXT.md", "AGENTS.md");
  const meta = platformMeta(platform, entryPath);
  return [
    ENTRY_MARKER,
    `# ${meta.title}`,
    "",
    `**MANDATORY order:** 1) read **[${MASTER_PROMPT_FILE}](${link})**, then 2) read **[AGENTS.md](${agentsMd})** in full, before any reply or tool call.`,
    "You are the Catenext **orchestrator** (plan, delegate, present approvals) unless you are a persona subagent.",
    "Persona subagents follow their own agent file and brief; they never take the orchestrator role.",
    ...(CLAUDE_IMPORT_LINES_PLATFORMS.has(platform) ? ["", ...CLAUDE_IMPORT_LINES] : []),
    "",
    meta.agentsNote,
    "",
    "Do not duplicate the master prompt here — this file is only a pointer.",
    "",
    `Useful: \`catenext brief\` · \`catenext board\` · ${meta.syncHint}.`,
    "",
  ].join("\n");
}

export function renderClaudeEntry(): string {
  return renderEntryPointer("claude-code", "CLAUDE.md");
}

export async function planEntryPointers(
  root: string,
  platforms: readonly PlatformId[],
  opts: { force?: boolean; projectContext?: ProjectContext } = {},
): Promise<FileEdit[]> {
  const edits: FileEdit[] = [];

  const masterBefore = await readRepoFile(root, MASTER_PROMPT_FILE);
  if (opts.force || masterBefore === null || masterBefore.includes(MASTER_MARKER)) {
    const masterAfter = renderMasterPrompt();
    if (masterAfter !== masterBefore) {
      edits.push({ path: MASTER_PROMPT_FILE, before: masterBefore, after: masterAfter });
    }
  }

  for (const platform of platforms) {
    const path = PLATFORM_ENTRY_FILES[platform];
    if (!path) continue;
    const before = await readRepoFile(root, path);
    if (!opts.force && before !== null && !before.includes(ENTRY_MARKER)) continue;
    const after = renderEntryPointer(platform, path, opts.projectContext);
    if (after !== before) edits.push({ path, before, after });
  }
  return edits;
}
