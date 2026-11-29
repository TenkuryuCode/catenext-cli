import type { PlatformId } from "@catenext/shared";
import type { FileEdit } from "../init/maintenance.js";
import { readRepoFile } from "../init/repo-files.js";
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
    "Cold-start boot pointer. Read **[AGENTS.md](./AGENTS.md)** for orchestrator rules, templates, and CLI fallback.",
    "",
    "## Bootstrap (install if missing)",
    "",
    "1. Require Node ≥ 22.16; install `npm install -g catenext` (or `npx -y catenext …`).",
    "2. Ask `--platform` (`cursor|claude-code|codex|antigravity|opencode|vscode`), run `catenext init --platform <id> --dry-run`, apply, run `catenext verify --platform <id>`, then restart IDE.",
    "",
    "## First 60 seconds",
    "",
    "1. Read **[AGENTS.md](./AGENTS.md)** and check `.catenext/config.yaml`.",
    "2. Call `session_brief` (`catenext brief`); if `pending_approvals` exist, summarize them read-only and tell the human to run `catenext approve` in their own terminal.",
    "3. Kickoff brainstorm → save `sync-board`, plan DRAFT tasks, await approval, then delegate.",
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
export function renderEntryPointer(platform: PlatformId, entryPath: string): string {
  const link = masterLinkFrom(entryPath);
  const agentsMd = masterLinkFrom(entryPath).replace("CATENEXT.md", "AGENTS.md");
  const meta = platformMeta(platform, entryPath);
  return [
    ENTRY_MARKER,
    `# ${meta.title}`,
    "",
    `**New session:** open **[${MASTER_PROMPT_FILE}](${link})** first (master prompt).`,
    "",
    `Then follow [AGENTS.md](${agentsMd}) for full orchestrator rules.`,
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
  opts: { force?: boolean } = {},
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
    const after = renderEntryPointer(platform, path);
    if (after !== before) edits.push({ path, before, after });
  }
  return edits;
}
