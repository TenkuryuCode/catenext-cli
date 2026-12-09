import { homedir } from "node:os";
import { join } from "node:path";

/** Antigravity workspace entry pointer file (POSIX path). */
export const ANTIGRAVITY_ENTRY_FILE = ".agents/CATENEXT.md";

/** Antigravity workspace MCP configuration file (POSIX path). */
export const ANTIGRAVITY_MCP_CONFIG_PATH = ".agents/mcp_config.json";

/** Antigravity native workspace custom agents directory. */
export const ANTIGRAVITY_SUBAGENT_DIR = join(".agents", "agents");

/** Pre-v0.11 Antigravity workspace custom agents directory — still cleaned on remove/sync. */
export const ANTIGRAVITY_LEGACY_SUBAGENT_DIR = join(".agents", "catenext");

/** Legacy Antigravity subagent directories scanned on cleanup. */
export const ANTIGRAVITY_LEGACY_SUBAGENT_DIRS: readonly string[] = [
  ANTIGRAVITY_LEGACY_SUBAGENT_DIR,
];

/** Shared `.agents/skills` workspace directory used by Antigravity and other agent platforms. */
export const ANTIGRAVITY_WORKSPACE_SKILLS_DIR = join(".agents", "skills");
export const ANTIGRAVITY_WORKSPACE_SKILLS_DISPLAY_DIR = ".agents/skills";

/** Antigravity project `.agent/skills` workspace directory. */
export const ANTIGRAVITY_PROJECT_SKILLS_DIR = join(".agent", "skills");
export const ANTIGRAVITY_PROJECT_SKILLS_DISPLAY_DIR = ".agent/skills";

/** Global Antigravity custom agents directory (relative to home). */
export const ANTIGRAVITY_GLOBAL_AGENTS_REL_DIR = join(".gemini", "config", "agents");
export const ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR = "~/.gemini/config/agents";

/** Global secondary Antigravity custom agents directory (relative to home). */
export const ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_REL_DIR = join(".gemini", "antigravity", "agents");
export const ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_DISPLAY_DIR = "~/.gemini/antigravity/agents";

/** Global Gemini custom agents directory (relative to home). */
export const GEMINI_GLOBAL_AGENTS_REL_DIR = join(".gemini", "agents");
export const GEMINI_GLOBAL_AGENTS_DISPLAY_DIR = "~/.gemini/agents";

export type AntigravityGlobalAgentsSourceId =
  | "antigravity-config"
  | "antigravity-legacy"
  | "gemini-global";

export interface AntigravityGlobalAgentsDirSpec {
  readonly id: AntigravityGlobalAgentsSourceId;
  readonly relDir: string;
  readonly displayDir: string;
  readonly priority: number;
}

/**
 * Priority-ordered global agent discovery directories for Antigravity/Gemini.
 * First match wins per agent alias:
 * 1. `~/.gemini/config/agents` (Antigravity primary global)
 * 2. `~/.gemini/antigravity/agents` (Antigravity secondary global)
 * 3. `~/.gemini/agents` (Gemini global)
 */
export const ANTIGRAVITY_GLOBAL_AGENTS_DISCOVERY_DIRS: readonly AntigravityGlobalAgentsDirSpec[] = [
  {
    id: "antigravity-config",
    relDir: ANTIGRAVITY_GLOBAL_AGENTS_REL_DIR,
    displayDir: ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR,
    priority: 1,
  },
  {
    id: "antigravity-legacy",
    relDir: ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_REL_DIR,
    displayDir: ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_DISPLAY_DIR,
    priority: 2,
  },
  {
    id: "gemini-global",
    relDir: GEMINI_GLOBAL_AGENTS_REL_DIR,
    displayDir: GEMINI_GLOBAL_AGENTS_DISPLAY_DIR,
    priority: 3,
  },
] as const;

export interface ResolvedAntigravityGlobalAgentsDir extends AntigravityGlobalAgentsDirSpec {
  readonly absDir: string;
}

/** Global Antigravity skills directory (relative to home). */
export const ANTIGRAVITY_GLOBAL_SKILLS_REL_DIR = join(".gemini", "config", "skills");
export const ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR = "~/.gemini/config/skills";

/** Global secondary/legacy Antigravity skills directory (relative to home). */
export const ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_REL_DIR = join(".gemini", "antigravity", "skills");
export const ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_DISPLAY_DIR = "~/.gemini/antigravity/skills";

export const ANTIGRAVITY_WORKSPACE_PATHS = {
  entryFile: ANTIGRAVITY_ENTRY_FILE,
  mcpConfig: ANTIGRAVITY_MCP_CONFIG_PATH,
  subagentDir: ANTIGRAVITY_SUBAGENT_DIR,
  legacySubagentDirs: ANTIGRAVITY_LEGACY_SUBAGENT_DIRS,
  skillsDir: ANTIGRAVITY_WORKSPACE_SKILLS_DIR,
  skillsDisplayDir: ANTIGRAVITY_WORKSPACE_SKILLS_DISPLAY_DIR,
  projectSkillsDir: ANTIGRAVITY_PROJECT_SKILLS_DIR,
  projectSkillsDisplayDir: ANTIGRAVITY_PROJECT_SKILLS_DISPLAY_DIR,
} as const;

export const ANTIGRAVITY_GLOBAL_PATHS = {
  agentsRelDir: ANTIGRAVITY_GLOBAL_AGENTS_REL_DIR,
  agentsDisplayDir: ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR,
  skillsRelDir: ANTIGRAVITY_GLOBAL_SKILLS_REL_DIR,
  skillsDisplayDir: ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR,
  legacySkillsRelDir: ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_REL_DIR,
  legacySkillsDisplayDir: ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_DISPLAY_DIR,
} as const;

export function resolveAntigravityGlobalAgentsDir(homeDir: string = homedir()): string {
  return join(homeDir, ANTIGRAVITY_GLOBAL_AGENTS_REL_DIR);
}

export function resolveAntigravitySecondaryGlobalAgentsDir(homeDir: string = homedir()): string {
  return join(homeDir, ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_REL_DIR);
}

export function resolveGeminiGlobalAgentsDir(homeDir: string = homedir()): string {
  return join(homeDir, GEMINI_GLOBAL_AGENTS_REL_DIR);
}

export function resolveAntigravityGlobalAgentsDiscoveryDirs(
  homeDir: string = homedir(),
): ResolvedAntigravityGlobalAgentsDir[] {
  return ANTIGRAVITY_GLOBAL_AGENTS_DISCOVERY_DIRS.map((spec) => ({
    ...spec,
    absDir: join(homeDir, spec.relDir),
  }));
}

export function resolveAntigravityGlobalSkillsDir(homeDir: string = homedir()): string {
  return join(homeDir, ANTIGRAVITY_GLOBAL_SKILLS_REL_DIR);
}

export function resolveAntigravityLegacyGlobalSkillsDir(homeDir: string = homedir()): string {
  return join(homeDir, ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_REL_DIR);
}

export function resolveAntigravityGlobalPaths(homeDir: string = homedir()): {
  agentsDir: string;
  skillsDir: string;
  legacySkillsDir: string;
} {
  return {
    agentsDir: resolveAntigravityGlobalAgentsDir(homeDir),
    skillsDir: resolveAntigravityGlobalSkillsDir(homeDir),
    legacySkillsDir: resolveAntigravityLegacyGlobalSkillsDir(homeDir),
  };
}

export function resolveAntigravityGlobalAgentPath(
  alias: string,
  homeDir: string = homedir(),
): string {
  return join(resolveAntigravityGlobalAgentsDir(homeDir), `${alias}.md`);
}

export function resolveAntigravityGlobalSkillPath(
  name: string,
  homeDir: string = homedir(),
): string {
  return join(resolveAntigravityGlobalSkillsDir(homeDir), name, "SKILL.md");
}
