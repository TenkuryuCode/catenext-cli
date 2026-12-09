import { homedir } from "node:os";
import { join } from "node:path";

/** OpenCode workspace entry pointer file (POSIX path). */
export const OPENCODE_ENTRY_FILE = ".opencode/CATENEXT.md";

/** OpenCode native workspace subagents directory. */
export const OPENCODE_SUBAGENT_DIR = join(".opencode", "agents");

/** OpenCode project `.opencode/skills` workspace directory. */
export const OPENCODE_PROJECT_SKILLS_DIR = join(".opencode", "skills");
export const OPENCODE_PROJECT_SKILLS_DISPLAY_DIR = ".opencode/skills";

/** Default OpenCode workspace MCP/config file when none exists yet (POSIX path). */
export const OPENCODE_DEFAULT_CONFIG_PATH = "opencode.jsonc";

/** Candidate OpenCode workspace config paths checked in precedence order (POSIX paths). */
export const OPENCODE_CONFIG_PATHS = [
  ".opencode/opencode.jsonc",
  ".opencode/opencode.json",
  "opencode.jsonc",
  "opencode.json",
] as const;

/** Global OpenCode config root directory (relative to home). */
export const OPENCODE_GLOBAL_CONFIG_DIR_REL = join(".config", "opencode");
export const OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY = "~/.config/opencode";

/** Global OpenCode agents directory (relative to home). */
export const OPENCODE_GLOBAL_AGENTS_REL_DIR = join(".config", "opencode", "agents");
export const OPENCODE_GLOBAL_AGENTS_DISPLAY_DIR = "~/.config/opencode/agents";

/** Global singular/legacy OpenCode agent directory (relative to home). */
export const OPENCODE_GLOBAL_LEGACY_AGENTS_REL_DIR = join(".config", "opencode", "agent");
export const OPENCODE_GLOBAL_LEGACY_AGENTS_DISPLAY_DIR = "~/.config/opencode/agent";

export type OpenCodeGlobalAgentsSourceId = "opencode-agents" | "opencode-agent";

export interface OpenCodeGlobalAgentsDirSpec {
  readonly id: OpenCodeGlobalAgentsSourceId;
  readonly relDir: string;
  readonly displayDir: string;
  readonly priority: number;
}

/**
 * Priority-ordered global agent discovery directories for OpenCode.
 * First match wins per agent alias:
 * 1. `~/.config/opencode/agents` (primary plural directory)
 * 2. `~/.config/opencode/agent` (singular/legacy directory)
 */
export const OPENCODE_GLOBAL_AGENTS_DISCOVERY_DIRS: readonly OpenCodeGlobalAgentsDirSpec[] = [
  {
    id: "opencode-agents",
    relDir: OPENCODE_GLOBAL_AGENTS_REL_DIR,
    displayDir: OPENCODE_GLOBAL_AGENTS_DISPLAY_DIR,
    priority: 1,
  },
  {
    id: "opencode-agent",
    relDir: OPENCODE_GLOBAL_LEGACY_AGENTS_REL_DIR,
    displayDir: OPENCODE_GLOBAL_LEGACY_AGENTS_DISPLAY_DIR,
    priority: 2,
  },
] as const;

export interface ResolvedOpenCodeGlobalAgentsDir extends OpenCodeGlobalAgentsDirSpec {
  readonly absDir: string;
}

/** Global OpenCode JSONC config file (relative to home). */
export const OPENCODE_GLOBAL_CONFIG_JSONC_REL = join(".config", "opencode", "opencode.jsonc");
export const OPENCODE_GLOBAL_CONFIG_JSONC_DISPLAY = "~/.config/opencode/opencode.jsonc";

/** Global OpenCode JSON config file (relative to home). */
export const OPENCODE_GLOBAL_CONFIG_JSON_REL = join(".config", "opencode", "opencode.json");
export const OPENCODE_GLOBAL_CONFIG_JSON_DISPLAY = "~/.config/opencode/opencode.json";

/** Global OpenCode config files checked in precedence order (relative to home). */
export const OPENCODE_GLOBAL_CONFIG_REL_PATHS = [
  OPENCODE_GLOBAL_CONFIG_JSONC_REL,
  OPENCODE_GLOBAL_CONFIG_JSON_REL,
] as const;

export const OPENCODE_GLOBAL_CONFIG_DISPLAY_PATHS = [
  OPENCODE_GLOBAL_CONFIG_JSONC_DISPLAY,
  OPENCODE_GLOBAL_CONFIG_JSON_DISPLAY,
] as const;

/** Global OpenCode skills directory (relative to home). */
export const OPENCODE_GLOBAL_SKILLS_REL_DIR = join(".config", "opencode", "skills");
export const OPENCODE_GLOBAL_SKILLS_DISPLAY_DIR = "~/.config/opencode/skills";

export const OPENCODE_WORKSPACE_PATHS = {
  entryFile: OPENCODE_ENTRY_FILE,
  subagentDir: OPENCODE_SUBAGENT_DIR,
  skillsDir: OPENCODE_PROJECT_SKILLS_DIR,
  skillsDisplayDir: OPENCODE_PROJECT_SKILLS_DISPLAY_DIR,
  defaultConfigPath: OPENCODE_DEFAULT_CONFIG_PATH,
  configPaths: OPENCODE_CONFIG_PATHS,
} as const;

export const OPENCODE_GLOBAL_PATHS = {
  configDirRel: OPENCODE_GLOBAL_CONFIG_DIR_REL,
  configDirDisplay: OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY,
  agentsRelDir: OPENCODE_GLOBAL_AGENTS_REL_DIR,
  agentsDisplayDir: OPENCODE_GLOBAL_AGENTS_DISPLAY_DIR,
  legacyAgentsRelDir: OPENCODE_GLOBAL_LEGACY_AGENTS_REL_DIR,
  legacyAgentsDisplayDir: OPENCODE_GLOBAL_LEGACY_AGENTS_DISPLAY_DIR,
  configJsoncRel: OPENCODE_GLOBAL_CONFIG_JSONC_REL,
  configJsoncDisplay: OPENCODE_GLOBAL_CONFIG_JSONC_DISPLAY,
  configJsonRel: OPENCODE_GLOBAL_CONFIG_JSON_REL,
  configJsonDisplay: OPENCODE_GLOBAL_CONFIG_JSON_DISPLAY,
  skillsRelDir: OPENCODE_GLOBAL_SKILLS_REL_DIR,
  skillsDisplayDir: OPENCODE_GLOBAL_SKILLS_DISPLAY_DIR,
} as const;

export function resolveOpenCodeGlobalConfigDir(homeDir: string = homedir()): string {
  return join(homeDir, OPENCODE_GLOBAL_CONFIG_DIR_REL);
}

export function resolveOpenCodeGlobalAgentsDir(homeDir: string = homedir()): string {
  return join(homeDir, OPENCODE_GLOBAL_AGENTS_REL_DIR);
}

export function resolveOpenCodeGlobalLegacyAgentsDir(homeDir: string = homedir()): string {
  return join(homeDir, OPENCODE_GLOBAL_LEGACY_AGENTS_REL_DIR);
}

export function resolveOpenCodeGlobalAgentsDiscoveryDirs(
  homeDir: string = homedir(),
): ResolvedOpenCodeGlobalAgentsDir[] {
  return OPENCODE_GLOBAL_AGENTS_DISCOVERY_DIRS.map((spec) => ({
    ...spec,
    absDir: join(homeDir, spec.relDir),
  }));
}

export function resolveOpenCodeGlobalConfigPaths(homeDir: string = homedir()): readonly string[] {
  return OPENCODE_GLOBAL_CONFIG_REL_PATHS.map((relPath) => join(homeDir, relPath));
}

export function resolveOpenCodeGlobalSkillsDir(homeDir: string = homedir()): string {
  return join(homeDir, OPENCODE_GLOBAL_SKILLS_REL_DIR);
}

export function resolveOpenCodeGlobalPaths(homeDir: string = homedir()): {
  configDir: string;
  agentsDir: string;
  legacyAgentsDir: string;
  configJsoncPath: string;
  configJsonPath: string;
  skillsDir: string;
} {
  return {
    configDir: resolveOpenCodeGlobalConfigDir(homeDir),
    agentsDir: resolveOpenCodeGlobalAgentsDir(homeDir),
    legacyAgentsDir: resolveOpenCodeGlobalLegacyAgentsDir(homeDir),
    configJsoncPath: join(homeDir, OPENCODE_GLOBAL_CONFIG_JSONC_REL),
    configJsonPath: join(homeDir, OPENCODE_GLOBAL_CONFIG_JSON_REL),
    skillsDir: resolveOpenCodeGlobalSkillsDir(homeDir),
  };
}
