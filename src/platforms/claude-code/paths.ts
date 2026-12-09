import { homedir } from "node:os";
import { join } from "node:path";

/** Claude Code workspace entry pointer file (POSIX path). */
export const CLAUDE_ENTRY_FILE = "CLAUDE.md";

/** Claude Code workspace MCP configuration file (POSIX path). */
export const CLAUDE_MCP_CONFIG_PATH = ".mcp.json";

/** Claude Code native workspace subagents directory. */
export const CLAUDE_SUBAGENT_DIR = join(".claude", "agents");

/** Claude Code project `.claude/skills` workspace directory. */
export const CLAUDE_PROJECT_SKILLS_DIR = join(".claude", "skills");
export const CLAUDE_PROJECT_SKILLS_DISPLAY_DIR = ".claude/skills";

/** Global Claude Code root directory (relative to home). */
export const CLAUDE_GLOBAL_DIR_REL = ".claude";
export const CLAUDE_GLOBAL_DIR_DISPLAY = "~/.claude";

/** Global Claude Code agents directory (relative to home). */
export const CLAUDE_GLOBAL_AGENTS_REL_DIR = join(".claude", "agents");
export const CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR = "~/.claude/agents";

/** Global Claude Code settings file (relative to home). */
export const CLAUDE_GLOBAL_SETTINGS_REL_PATH = join(".claude", "settings.json");
export const CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH = "~/.claude/settings.json";

/** Global Claude Code skills directory (relative to home). */
export const CLAUDE_GLOBAL_SKILLS_REL_DIR = join(".claude", "skills");
export const CLAUDE_GLOBAL_SKILLS_DISPLAY_DIR = "~/.claude/skills";

export const CLAUDE_WORKSPACE_PATHS = {
  entryFile: CLAUDE_ENTRY_FILE,
  mcpConfig: CLAUDE_MCP_CONFIG_PATH,
  subagentDir: CLAUDE_SUBAGENT_DIR,
  skillsDir: CLAUDE_PROJECT_SKILLS_DIR,
  skillsDisplayDir: CLAUDE_PROJECT_SKILLS_DISPLAY_DIR,
} as const;

export const CLAUDE_GLOBAL_PATHS = {
  dirRel: CLAUDE_GLOBAL_DIR_REL,
  dirDisplay: CLAUDE_GLOBAL_DIR_DISPLAY,
  agentsRelDir: CLAUDE_GLOBAL_AGENTS_REL_DIR,
  agentsDisplayDir: CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
  settingsRelPath: CLAUDE_GLOBAL_SETTINGS_REL_PATH,
  settingsDisplayPath: CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
  skillsRelDir: CLAUDE_GLOBAL_SKILLS_REL_DIR,
  skillsDisplayDir: CLAUDE_GLOBAL_SKILLS_DISPLAY_DIR,
} as const;

export function resolveClaudeGlobalDir(homeDir: string = homedir()): string {
  return join(homeDir, CLAUDE_GLOBAL_DIR_REL);
}

export function resolveClaudeGlobalAgentsDir(homeDir: string = homedir()): string {
  return join(homeDir, CLAUDE_GLOBAL_AGENTS_REL_DIR);
}

export function resolveClaudeGlobalSettingsPath(homeDir: string = homedir()): string {
  return join(homeDir, CLAUDE_GLOBAL_SETTINGS_REL_PATH);
}

export function resolveClaudeGlobalSkillsDir(homeDir: string = homedir()): string {
  return join(homeDir, CLAUDE_GLOBAL_SKILLS_REL_DIR);
}

export function resolveClaudeGlobalPaths(homeDir: string = homedir()): {
  dir: string;
  agentsDir: string;
  settingsPath: string;
  skillsDir: string;
} {
  return {
    dir: resolveClaudeGlobalDir(homeDir),
    agentsDir: resolveClaudeGlobalAgentsDir(homeDir),
    settingsPath: resolveClaudeGlobalSettingsPath(homeDir),
    skillsDir: resolveClaudeGlobalSkillsDir(homeDir),
  };
}

export function resolveClaudeGlobalAgentPath(alias: string, homeDir: string = homedir()): string {
  return join(resolveClaudeGlobalAgentsDir(homeDir), `${alias}.md`);
}
