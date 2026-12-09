import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { PersonaItem } from "../types.js";
import {
  ANTIGRAVITY_GLOBAL_MARKER,
  ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER,
} from "./global-sync.js";
import {
  type AntigravityGlobalAgentsSourceId,
  type ResolvedAntigravityGlobalAgentsDir,
  resolveAntigravityGlobalAgentsDiscoveryDirs,
} from "./paths.js";

const SAFE_AGENT_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const KNOWN_ALIAS_ROLES: Readonly<Record<string, string>> = {
  be: "backend",
  backend: "backend",
  fe: "frontend",
  frontend: "frontend",
  reviewer: "reviewer",
  rev: "reviewer",
  arch: "architect",
  architect: "architect",
  tester: "tester",
  qa: "tester",
  security: "security",
  sec: "security",
  android: "android",
  mobile: "mobile",
  scribe: "scribe",
  docs: "docs",
  devops: "devops",
};

export interface AntigravityGlobalAgentFrontmatter {
  name?: string;
  description?: string;
  model?: string;
  subagent?: boolean;
  mainAgent?: boolean;
  tools?: string[];
  disallowedTools?: string[];
  inheritMcp?: boolean;
  commandExecutionPolicy?: string;
}

export interface DiscoveredAntigravityGlobalAgent {
  /** Agent alias (derived from filename stem, e.g. `be`, `orchestrator`, `researcher`). */
  alias: string;
  /** Absolute path to the agent `.md` file. */
  path: string;
  /** Human-friendly display path (e.g. `~/.gemini/config/agents/be.md`). */
  displayPath: string;
  /** Absolute directory where this agent was discovered. */
  sourceDir: string;
  /** Human-friendly display directory (e.g. `~/.gemini/config/agents`). */
  sourceDisplayDir: string;
  /** Discovery tier id (`antigravity-config` | `antigravity-legacy` | `gemini-global`). */
  sourceId: AntigravityGlobalAgentsSourceId;
  /** Parsed YAML frontmatter fields. */
  frontmatter: AntigravityGlobalAgentFrontmatter;
  /** True when the file carries `<!-- catenext:global -->`. */
  managed: boolean;
  /** True when this agent represents the orchestrator. */
  isOrchestrator: boolean;
}

export interface AntigravityGlobalDiscoveryResult {
  /** Deduplicated global agents in deterministic priority order (first match wins per alias). */
  agents: DiscoveredAntigravityGlobalAgent[];
  /** Lookup map keyed by alias (and frontmatter `name` when distinct and unclaimed). */
  byAlias: ReadonlyMap<string, DiscoveredAntigravityGlobalAgent>;
  /** All global directories scanned in priority order. */
  scannedDirs: ResolvedAntigravityGlobalAgentsDir[];
  /** Directories that existed and yielded at least one valid agent file. */
  activeDirs: ResolvedAntigravityGlobalAgentsDir[];
}

function isWithinDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseToolList(value: unknown): string[] | undefined {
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

/**
 * Parse YAML frontmatter from an Antigravity/Gemini agent markdown file.
 * Safely returns `{}` when frontmatter is absent or malformed.
 */
export function parseAntigravityFrontmatter(content: string): AntigravityGlobalAgentFrontmatter {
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
  const out: AntigravityGlobalAgentFrontmatter = {};
  const name = trimNonEmptyString(record.name);
  if (name) out.name = name;
  const description = trimNonEmptyString(record.description);
  if (description) out.description = description;
  const model = trimNonEmptyString(record.model);
  if (model) out.model = model;
  if (typeof record.subagent === "boolean") out.subagent = record.subagent;
  if (typeof record.mainAgent === "boolean") out.mainAgent = record.mainAgent;
  const tools = parseToolList(record.tools);
  if (tools) out.tools = tools;
  const disallowedTools = parseToolList(record.disallowedTools);
  if (disallowedTools) out.disallowedTools = disallowedTools;
  if (typeof record.inheritMcp === "boolean") out.inheritMcp = record.inheritMcp;
  const commandExecutionPolicy = trimNonEmptyString(record.commandExecutionPolicy);
  if (commandExecutionPolicy) out.commandExecutionPolicy = commandExecutionPolicy;
  return out;
}

function buildDiscoveredAgent(
  alias: string,
  fileName: string,
  filePath: string,
  dir: ResolvedAntigravityGlobalAgentsDir,
  content: string,
): DiscoveredAntigravityGlobalAgent {
  const frontmatter = parseAntigravityFrontmatter(content);
  const managed = content.includes(ANTIGRAVITY_GLOBAL_MARKER);
  const isOrchestrator =
    alias === "orchestrator" ||
    frontmatter.name === "orchestrator" ||
    content.includes(ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER);
  return {
    alias,
    path: filePath,
    displayPath: `${dir.displayDir}/${fileName}`,
    sourceDir: dir.absDir,
    sourceDisplayDir: dir.displayDir,
    sourceId: dir.id,
    frontmatter,
    managed,
    isOrchestrator,
  };
}

function registerDiscoveredAgent(
  agent: DiscoveredAntigravityGlobalAgent,
  seenAliases: Set<string>,
  agents: DiscoveredAntigravityGlobalAgent[],
  byAlias: Map<string, DiscoveredAntigravityGlobalAgent>,
): boolean {
  if (seenAliases.has(agent.alias)) return false;
  seenAliases.add(agent.alias);
  agents.push(agent);
  byAlias.set(agent.alias, agent);
  if (agent.frontmatter.name && !byAlias.has(agent.frontmatter.name)) {
    byAlias.set(agent.frontmatter.name, agent);
  }
  return true;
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
 * Scan global Antigravity/Gemini agent directories in priority order:
 * 1. `~/.gemini/config/agents/*.md`
 * 2. `~/.gemini/antigravity/agents/*.md`
 * 3. `~/.gemini/agents/*.md`
 *
 * First match wins per agent alias. Symlinks, path escapes, and unreadable files are safely ignored.
 */
export async function discoverAntigravityGlobalAgents(
  homeDir: string = homedir(),
): Promise<AntigravityGlobalDiscoveryResult> {
  const scannedDirs = resolveAntigravityGlobalAgentsDiscoveryDirs(homeDir);
  const activeDirs: ResolvedAntigravityGlobalAgentsDir[] = [];
  const agents: DiscoveredAntigravityGlobalAgent[] = [];
  const byAlias = new Map<string, DiscoveredAntigravityGlobalAgent>();
  const seenAliases = new Set<string>();

  for (const dir of scannedDirs) {
    const dirStat = await lstat(dir.absDir).catch(() => null);
    if (!dirStat?.isDirectory()) continue;

    const entries = await readdir(dir.absDir).catch(() => [] as string[]);
    let foundInDir = false;

    for (const fileName of entries.sort()) {
      const alias = extractSafeAlias(fileName);
      if (!alias) continue;
      const filePath = join(dir.absDir, fileName);
      if (!isWithinDir(dir.absDir, filePath)) continue;

      const fileStat = await lstat(filePath).catch(() => null);
      if (!fileStat?.isFile()) continue;

      const content = await readFile(filePath, "utf8").catch(() => null);
      if (content === null) continue;

      const discovered = buildDiscoveredAgent(alias, fileName, filePath, dir, content);
      if (registerDiscoveredAgent(discovered, seenAliases, agents, byAlias)) {
        foundInDir = true;
      }
    }

    if (foundInDir) activeDirs.push(dir);
  }

  return { agents, byAlias, scannedDirs, activeDirs };
}

/**
 * Synchronous variant of `discoverAntigravityGlobalAgents` for sync callers (e.g. `buildInterviewSetup`).
 * Follows the exact same priority order and symlink/path-escape safety checks.
 */
export function discoverAntigravityGlobalAgentsSync(
  homeDir: string = homedir(),
): AntigravityGlobalDiscoveryResult {
  const scannedDirs = resolveAntigravityGlobalAgentsDiscoveryDirs(homeDir);
  const activeDirs: ResolvedAntigravityGlobalAgentsDir[] = [];
  const agents: DiscoveredAntigravityGlobalAgent[] = [];
  const byAlias = new Map<string, DiscoveredAntigravityGlobalAgent>();
  const seenAliases = new Set<string>();

  for (const dir of scannedDirs) {
    let dirStat: ReturnType<typeof lstatSync>;
    try {
      dirStat = lstatSync(dir.absDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;

    let entries: string[];
    try {
      entries = readdirSync(dir.absDir);
    } catch {
      continue;
    }

    let foundInDir = false;
    for (const fileName of entries.sort()) {
      const alias = extractSafeAlias(fileName);
      if (!alias) continue;
      const filePath = join(dir.absDir, fileName);
      if (!isWithinDir(dir.absDir, filePath)) continue;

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

      const discovered = buildDiscoveredAgent(alias, fileName, filePath, dir, content);
      if (registerDiscoveredAgent(discovered, seenAliases, agents, byAlias)) {
        foundInDir = true;
      }
    }

    if (foundInDir) activeDirs.push(dir);
  }

  return { agents, byAlias, scannedDirs, activeDirs };
}

export type AntigravityGlobalAgentsInput =
  | AntigravityGlobalDiscoveryResult
  | readonly DiscoveredAntigravityGlobalAgent[]
  | undefined;

function toAgentsList(
  discovered: AntigravityGlobalAgentsInput,
): readonly DiscoveredAntigravityGlobalAgent[] {
  if (!discovered) return [];
  return Array.isArray(discovered)
    ? discovered
    : (discovered as AntigravityGlobalDiscoveryResult).agents;
}

/**
 * Look up a discovered global agent's frontmatter config by alias (or frontmatter `name`).
 */
export function resolveAntigravityGlobalAgentConfig(
  alias: string,
  discovered: AntigravityGlobalAgentsInput,
): AntigravityGlobalAgentFrontmatter | undefined {
  if (!discovered) return undefined;
  if (!Array.isArray(discovered) && "byAlias" in discovered) {
    return discovered.byAlias.get(alias)?.frontmatter;
  }
  const agents = toAgentsList(discovered);
  const direct = agents.find((agent) => agent.alias === alias);
  if (direct) return direct.frontmatter;
  return agents.find((agent) => agent.frontmatter.name === alias)?.frontmatter;
}

function inferGlobalAgentRole(agent: DiscoveredAntigravityGlobalAgent): string {
  const known = KNOWN_ALIAS_ROLES[agent.alias.toLowerCase()];
  if (known) return known;
  return "global";
}

/**
 * Merge discovered global Antigravity/Gemini agents with local project personas:
 * - Local personas keep their explicit `platform_models.antigravity`; if unset, they inherit
 *   a matching global agent's `model` (when non-empty and not `"inherit"`).
 * - Non-orchestrator global agents not present in `localPersonas` are appended so Antigravity
 *   orchestrator routing and init/sync flows recognize them automatically.
 * - Never mutates `localPersonas`.
 */
export function mergeAntigravityGlobalPersonas(
  localPersonas: readonly PersonaItem[],
  discovered: AntigravityGlobalAgentsInput,
): PersonaItem[] {
  const globalAgents = toAgentsList(discovered);
  if (globalAgents.length === 0) return [...localPersonas];

  const localAliases = new Set<string>();
  const merged: PersonaItem[] = localPersonas.map((persona) => {
    localAliases.add(persona.alias);
    const localModel = persona.platform_models?.antigravity?.trim();
    if (localModel) return persona;

    const globalConfig = resolveAntigravityGlobalAgentConfig(persona.alias, discovered);
    const globalModel = globalConfig?.model?.trim();
    if (!globalModel || globalModel === "inherit") return persona;

    return {
      ...persona,
      platform_models: {
        ...persona.platform_models,
        antigravity: globalModel,
      },
    };
  });

  for (const agent of globalAgents) {
    if (agent.isOrchestrator || localAliases.has(agent.alias)) continue;
    const globalModel = agent.frontmatter.model?.trim();
    const rule = agent.frontmatter.description?.slice(0, 300);
    merged.push({
      alias: agent.alias,
      role: inferGlobalAgentRole(agent),
      rules: rule ? [rule] : [],
      repos: [],
      scope: "project",
      ...(globalModel && globalModel !== "inherit"
        ? { platform_models: { antigravity: globalModel } }
        : {}),
    });
  }

  return merged;
}
