import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { parse as parseYaml } from "yaml";
import {
  CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
  CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
  resolveClaudeGlobalAgentsDir,
  resolveClaudeGlobalDir,
  resolveClaudeGlobalSettingsPath,
} from "./paths.js";

const SAFE_AGENT_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const MANAGED_MARKERS = [
  "<!-- catenext:global -->",
  "<!-- catenext:persona -->",
  "<!-- catenext:orchestrator -->",
] as const;

const ORCHESTRATOR_MARKERS = [
  "<!-- catenext:global-orchestrator -->",
  "<!-- catenext:orchestrator -->",
] as const;

export interface ClaudeGlobalAgentFrontmatter {
  name?: string;
  description?: string;
  model?: string;
  tools?: string[];
  disallowedTools?: string[];
}

export interface DiscoveredClaudeGlobalAgent {
  /** Agent alias (derived from filename stem, e.g. `be`, `reviewer`, `orchestrator`). */
  alias: string;
  /** Absolute path to the agent `.md` file. */
  path: string;
  /** Human-friendly display path (e.g. `~/.claude/agents/be.md`). */
  displayPath: string;
  /** Absolute directory where this agent was discovered. */
  sourceDir: string;
  /** Human-friendly display directory (`~/.claude/agents`). */
  sourceDisplayDir: string;
  /** Parsed YAML frontmatter fields. */
  frontmatter: ClaudeGlobalAgentFrontmatter;
  /** True when the file carries a Catenext managed marker. */
  managed: boolean;
  /** True when this agent represents the orchestrator. */
  isOrchestrator: boolean;
}

export interface ClaudeGlobalDiscoveryResult {
  /** Discovered global agents in deterministic filename order. */
  agents: DiscoveredClaudeGlobalAgent[];
  /** Lookup map keyed by alias (and frontmatter `name` when distinct and unclaimed). */
  byAlias: ReadonlyMap<string, DiscoveredClaudeGlobalAgent>;
  /** Absolute `~/.claude/agents` directory scanned. */
  agentsDir: string;
  /** Display `~/.claude/agents` directory. */
  agentsDisplayDir: string;
  /** Absolute `~/.claude/settings.json` path scanned. */
  settingsPath: string;
  /** Display `~/.claude/settings.json` path. */
  settingsDisplayPath: string;
  /** True when `~/.claude/settings.json` existed as a regular valid JSON/JSONC object. */
  hasSettingsFile: boolean;
  /** True when at least one global agent or a valid global settings file was found. */
  hasGlobalConfig: boolean;
  /** Safe default `model` read from `~/.claude/settings.json` (if configured). */
  defaultModel?: string;
}

export type ClaudeGlobalAgentRecommendationAction = "use_existing" | "create_new";

export interface ClaudeGlobalAgentRecommendation {
  action: ClaudeGlobalAgentRecommendationAction;
  reason: string;
  discoveredCount: number;
  agents: DiscoveredClaudeGlobalAgent[];
  defaultModel?: string;
  hasGlobalConfig: boolean;
}

export type ClaudeGlobalAgentsInput =
  | ClaudeGlobalDiscoveryResult
  | readonly DiscoveredClaudeGlobalAgent[]
  | undefined;

function isWithinDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = value
      .map((item) => trimNonEmptyString(item))
      .filter((item): item is string => Boolean(item));
    return items.length > 0 ? [...new Set(items)] : undefined;
  }
  const raw = trimNonEmptyString(value);
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return items.length > 0 ? [...new Set(items)] : undefined;
}

function extractSafeAlias(fileName: string): string | undefined {
  if (!fileName.endsWith(".md")) return undefined;
  const stem = fileName.slice(0, -3);
  if (!stem || stem === "." || stem === ".." || !SAFE_AGENT_ALIAS.test(stem)) {
    return undefined;
  }
  return stem;
}

/**
 * Parse YAML frontmatter from a Claude Code agent markdown file.
 * Safely returns `{}` when frontmatter is absent or malformed.
 */
export function parseClaudeAgentFrontmatter(content: string): ClaudeGlobalAgentFrontmatter {
  const match = FRONTMATTER_RE.exec(content);
  if (!match?.[1]) return {};
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1]);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const record = parsed as Record<string, unknown>;
  const out: ClaudeGlobalAgentFrontmatter = {};
  const name = trimNonEmptyString(record.name);
  if (name) out.name = name;
  const description = trimNonEmptyString(record.description);
  if (description) out.description = description;
  const model = trimNonEmptyString(record.model);
  if (model) out.model = model;
  const tools = parseStringList(record.tools);
  if (tools) out.tools = tools;
  const disallowedTools = parseStringList(record.disallowedTools);
  if (disallowedTools) out.disallowedTools = disallowedTools;
  return out;
}

/**
 * Parse safe allowlisted fields from `~/.claude/settings.json`.
 * Never extracts or retains `env`, API keys, tokens, or arbitrary secrets.
 */
function parseClaudeGlobalSettings(source: string): { valid: boolean; defaultModel?: string } {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(source, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length > 0 || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false };
  }
  const record = parsed as Record<string, unknown>;
  const defaultModel = trimNonEmptyString(record.model);
  return { valid: true, ...(defaultModel ? { defaultModel } : {}) };
}

function buildDiscoveredAgent(
  alias: string,
  fileName: string,
  filePath: string,
  agentsDir: string,
  content: string,
): DiscoveredClaudeGlobalAgent {
  const frontmatter = parseClaudeAgentFrontmatter(content);
  const managed = MANAGED_MARKERS.some((marker) => content.includes(marker));
  const isOrchestrator =
    alias === "orchestrator" ||
    frontmatter.name === "orchestrator" ||
    ORCHESTRATOR_MARKERS.some((marker) => content.includes(marker));
  return {
    alias,
    path: filePath,
    displayPath: `${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}/${fileName}`,
    sourceDir: agentsDir,
    sourceDisplayDir: CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
    frontmatter,
    managed,
    isOrchestrator,
  };
}

function registerDiscoveredAgent(
  agent: DiscoveredClaudeGlobalAgent,
  seenAliases: Set<string>,
  agents: DiscoveredClaudeGlobalAgent[],
  byAlias: Map<string, DiscoveredClaudeGlobalAgent>,
): void {
  if (seenAliases.has(agent.alias)) return;
  seenAliases.add(agent.alias);
  agents.push(agent);
  byAlias.set(agent.alias, agent);
  if (agent.frontmatter.name && !byAlias.has(agent.frontmatter.name)) {
    byAlias.set(agent.frontmatter.name, agent);
  }
}

/**
 * Scan global Claude Code user config (`~/.claude/settings.json`) and agents (`~/.claude/agents/*.md`).
 * Symlinks, path escapes, malformed files, and secret fields are safely ignored.
 */
export async function discoverClaudeGlobalConfig(
  homeDir: string = homedir(),
): Promise<ClaudeGlobalDiscoveryResult> {
  const globalDir = resolveClaudeGlobalDir(homeDir);
  const agentsDir = resolveClaudeGlobalAgentsDir(homeDir);
  const settingsPath = resolveClaudeGlobalSettingsPath(homeDir);
  const agents: DiscoveredClaudeGlobalAgent[] = [];
  const byAlias = new Map<string, DiscoveredClaudeGlobalAgent>();
  const seenAliases = new Set<string>();
  let hasSettingsFile = false;
  let defaultModel: string | undefined;

  const globalDirStat = await lstat(globalDir).catch(() => null);
  if (!globalDirStat?.isDirectory() || !isWithinDir(homeDir, globalDir)) {
    return {
      agents,
      byAlias,
      agentsDir,
      agentsDisplayDir: CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
      settingsPath,
      settingsDisplayPath: CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
      hasSettingsFile,
      hasGlobalConfig: false,
    };
  }

  // 1. Scan ~/.claude/settings.json (safe allowlisted fields only)
  if (isWithinDir(globalDir, settingsPath)) {
    const settingsStat = await lstat(settingsPath).catch(() => null);
    if (settingsStat?.isFile()) {
      const source = await readFile(settingsPath, "utf8").catch(() => null);
      if (source !== null) {
        const parsed = parseClaudeGlobalSettings(source);
        if (parsed.valid) {
          hasSettingsFile = true;
          defaultModel = parsed.defaultModel;
        }
      }
    }
  }

  // 2. Scan ~/.claude/agents/*.md
  if (isWithinDir(globalDir, agentsDir)) {
    const agentsDirStat = await lstat(agentsDir).catch(() => null);
    if (agentsDirStat?.isDirectory()) {
      const entries = await readdir(agentsDir).catch(() => [] as string[]);
      for (const fileName of entries.sort()) {
        const alias = extractSafeAlias(fileName);
        if (!alias) continue;
        const filePath = join(agentsDir, fileName);
        if (!isWithinDir(agentsDir, filePath)) continue;

        const fileStat = await lstat(filePath).catch(() => null);
        if (!fileStat?.isFile()) continue;

        const content = await readFile(filePath, "utf8").catch(() => null);
        if (content === null) continue;

        const discovered = buildDiscoveredAgent(alias, fileName, filePath, agentsDir, content);
        registerDiscoveredAgent(discovered, seenAliases, agents, byAlias);
      }
    }
  }

  return {
    agents,
    byAlias,
    agentsDir,
    agentsDisplayDir: CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
    settingsPath,
    settingsDisplayPath: CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
    hasSettingsFile,
    hasGlobalConfig: agents.length > 0 || hasSettingsFile,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/** Alias of `discoverClaudeGlobalConfig` focused on global agents discovery. */
export async function discoverClaudeGlobalAgents(
  homeDir: string = homedir(),
): Promise<ClaudeGlobalDiscoveryResult> {
  return discoverClaudeGlobalConfig(homeDir);
}

/**
 * Synchronous variant of `discoverClaudeGlobalConfig` for sync callers (e.g. `buildInterviewSetup`).
 * Follows the exact same symlink/path-escape safety checks and secret filtering.
 */
export function discoverClaudeGlobalConfigSync(
  homeDir: string = homedir(),
): ClaudeGlobalDiscoveryResult {
  const globalDir = resolveClaudeGlobalDir(homeDir);
  const agentsDir = resolveClaudeGlobalAgentsDir(homeDir);
  const settingsPath = resolveClaudeGlobalSettingsPath(homeDir);
  const agents: DiscoveredClaudeGlobalAgent[] = [];
  const byAlias = new Map<string, DiscoveredClaudeGlobalAgent>();
  const seenAliases = new Set<string>();
  let hasSettingsFile = false;
  let defaultModel: string | undefined;

  let globalDirStat: ReturnType<typeof lstatSync>;
  try {
    globalDirStat = lstatSync(globalDir);
  } catch {
    return {
      agents,
      byAlias,
      agentsDir,
      agentsDisplayDir: CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
      settingsPath,
      settingsDisplayPath: CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
      hasSettingsFile,
      hasGlobalConfig: false,
    };
  }
  if (!globalDirStat.isDirectory() || !isWithinDir(homeDir, globalDir)) {
    return {
      agents,
      byAlias,
      agentsDir,
      agentsDisplayDir: CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
      settingsPath,
      settingsDisplayPath: CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
      hasSettingsFile,
      hasGlobalConfig: false,
    };
  }

  // 1. Scan ~/.claude/settings.json
  if (isWithinDir(globalDir, settingsPath)) {
    try {
      const settingsStat = lstatSync(settingsPath);
      if (settingsStat.isFile()) {
        const source = readFileSync(settingsPath, "utf8");
        const parsed = parseClaudeGlobalSettings(source);
        if (parsed.valid) {
          hasSettingsFile = true;
          defaultModel = parsed.defaultModel;
        }
      }
    } catch {
      // ignore missing/unreadable settings
    }
  }

  // 2. Scan ~/.claude/agents/*.md
  if (isWithinDir(globalDir, agentsDir)) {
    try {
      const agentsDirStat = lstatSync(agentsDir);
      if (agentsDirStat.isDirectory()) {
        const entries = readdirSync(agentsDir);
        for (const fileName of entries.sort()) {
          const alias = extractSafeAlias(fileName);
          if (!alias) continue;
          const filePath = join(agentsDir, fileName);
          if (!isWithinDir(agentsDir, filePath)) continue;

          let fileStat: ReturnType<typeof lstatSync>;
          try {
            fileStat = lstatSync(filePath);
          } catch {
            continue;
          }
          if (!fileStat.isFile()) continue;

          let content: string;
          try {
            content = readFileSync(filePath, "utf8");
          } catch {
            continue;
          }

          const discovered = buildDiscoveredAgent(alias, fileName, filePath, agentsDir, content);
          registerDiscoveredAgent(discovered, seenAliases, agents, byAlias);
        }
      }
    } catch {
      // ignore missing/unreadable agents dir
    }
  }

  return {
    agents,
    byAlias,
    agentsDir,
    agentsDisplayDir: CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
    settingsPath,
    settingsDisplayPath: CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
    hasSettingsFile,
    hasGlobalConfig: agents.length > 0 || hasSettingsFile,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/** Synchronous alias of `discoverClaudeGlobalConfigSync`. */
export function discoverClaudeGlobalAgentsSync(
  homeDir: string = homedir(),
): ClaudeGlobalDiscoveryResult {
  return discoverClaudeGlobalConfigSync(homeDir);
}

/**
 * Recommend whether to reuse existing global Claude Code agents (`use_existing`)
 * or create new ones (`create_new`).
 */
export function recommendClaudeGlobalAgents(
  homeDirOrResult?: string | ClaudeGlobalDiscoveryResult,
): ClaudeGlobalAgentRecommendation {
  const result =
    typeof homeDirOrResult === "string" || homeDirOrResult === undefined
      ? discoverClaudeGlobalConfigSync(homeDirOrResult)
      : homeDirOrResult;

  const discoveredCount = result.agents.length;
  if (discoveredCount > 0) {
    const aliases = result.agents.map((a) => a.alias).join(", ");
    return {
      action: "use_existing",
      reason: `Found ${discoveredCount} global Claude Code agent(s) in ${result.agentsDisplayDir} (${aliases}). Recommended: use existing global agents.`,
      discoveredCount,
      agents: result.agents,
      ...(result.defaultModel ? { defaultModel: result.defaultModel } : {}),
      hasGlobalConfig: result.hasGlobalConfig,
    };
  }

  const reason = result.hasSettingsFile
    ? `No global Claude Code agents found in ${result.agentsDisplayDir} (${result.settingsDisplayPath} exists${result.defaultModel ? `, default model: ${result.defaultModel}` : ""}). Recommended: create new agents.`
    : `No global Claude Code agents found in ${result.agentsDisplayDir}. Recommended: create new agents.`;

  return {
    action: "create_new",
    reason,
    discoveredCount: 0,
    agents: [],
    ...(result.defaultModel ? { defaultModel: result.defaultModel } : {}),
    hasGlobalConfig: result.hasGlobalConfig,
  };
}

/**
 * Look up a discovered global Claude Code agent's config by alias (or frontmatter `name`),
 * falling back to global `defaultModel` from `~/.claude/settings.json` when available.
 */
export function resolveClaudeGlobalAgentConfig(
  alias: string,
  discovery: ClaudeGlobalAgentsInput,
  opts: { useDefaultModel?: boolean } = {},
): ClaudeGlobalAgentFrontmatter | undefined {
  if (!discovery) return undefined;

  const isResult = !Array.isArray(discovery) && "byAlias" in discovery;
  const defaultModel =
    isResult && opts.useDefaultModel !== false ? discovery.defaultModel : undefined;

  let agent: DiscoveredClaudeGlobalAgent | undefined;
  if (isResult) {
    agent = discovery.byAlias.get(alias);
  } else {
    const list = discovery as readonly DiscoveredClaudeGlobalAgent[];
    agent =
      list.find((item) => item.alias === alias) ??
      list.find((item) => item.frontmatter.name === alias);
  }

  if (agent) {
    if (!agent.frontmatter.model && defaultModel) {
      return { ...agent.frontmatter, model: defaultModel };
    }
    return agent.frontmatter;
  }

  if (defaultModel) {
    return { model: defaultModel };
  }

  return undefined;
}
