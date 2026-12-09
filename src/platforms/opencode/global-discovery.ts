import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { parse as parseYaml } from "yaml";
import {
  OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY,
  OPENCODE_GLOBAL_CONFIG_DISPLAY_PATHS,
  type OpenCodeGlobalAgentsSourceId,
  type ResolvedOpenCodeGlobalAgentsDir,
  resolveOpenCodeGlobalAgentsDiscoveryDirs,
  resolveOpenCodeGlobalConfigDir,
  resolveOpenCodeGlobalConfigPaths,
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

export type OpenCodeGlobalAgentSourceId =
  | OpenCodeGlobalAgentsSourceId
  | "opencode-config-jsonc"
  | "opencode-config-json";

export type OpenCodePermissionValue = string | boolean | Record<string, string | boolean>;

export interface OpenCodeGlobalAgentFrontmatter {
  name?: string;
  description?: string;
  model?: string;
  mode?: string;
  permission?: Record<string, OpenCodePermissionValue>;
}

export interface DiscoveredOpenCodeGlobalAgent {
  /** Agent alias (derived from filename stem or config key, e.g. `be`, `reviewer`, `build`). */
  alias: string;
  /** Absolute path to the agent `.md` file or global `opencode.jsonc`/`opencode.json`. */
  path: string;
  /** Human-friendly display path (e.g. `~/.config/opencode/agents/be.md`). */
  displayPath: string;
  /** Absolute directory where this agent was discovered. */
  sourceDir: string;
  /** Human-friendly display directory (e.g. `~/.config/opencode/agents`). */
  sourceDisplayDir: string;
  /** Discovery tier id (`opencode-agents` | `opencode-agent` | `opencode-config-jsonc` | `opencode-config-json`). */
  sourceId: OpenCodeGlobalAgentSourceId;
  /** Parsed safe agent configuration / frontmatter fields. */
  frontmatter: OpenCodeGlobalAgentFrontmatter;
  /** True when the file carries a Catenext managed marker. */
  managed: boolean;
  /** True when this agent represents the orchestrator. */
  isOrchestrator: boolean;
}

export interface OpenCodeGlobalDiscoveryResult {
  /** Deduplicated global agents in deterministic priority order (first match wins per alias). */
  agents: DiscoveredOpenCodeGlobalAgent[];
  /** Lookup map keyed by alias (and frontmatter `name` when distinct and unclaimed). */
  byAlias: ReadonlyMap<string, DiscoveredOpenCodeGlobalAgent>;
  /** All global agent directories scanned in priority order. */
  scannedDirs: ResolvedOpenCodeGlobalAgentsDir[];
  /** Directories that existed and yielded at least one valid agent file. */
  activeDirs: ResolvedOpenCodeGlobalAgentsDir[];
  /** Global OpenCode config files checked in precedence order. */
  configPaths: readonly string[];
  /** First valid global config file discovered (if any). */
  activeConfigPath?: string;
  /** Human-friendly display path for `activeConfigPath`. */
  activeConfigDisplayPath?: string;
  /** True when at least one valid global `opencode.jsonc` or `opencode.json` file was found. */
  hasConfigFile: boolean;
  /** True when at least one global agent or a valid global config file was found. */
  hasGlobalConfig: boolean;
  /** Safe default `model` read from global `opencode.jsonc` / `opencode.json` (if configured). */
  defaultModel?: string;
}

export type OpenCodeGlobalAgentRecommendationAction = "use_existing" | "create_new";

export interface OpenCodeGlobalAgentRecommendation {
  action: OpenCodeGlobalAgentRecommendationAction;
  reason: string;
  discoveredCount: number;
  agents: DiscoveredOpenCodeGlobalAgent[];
  defaultModel?: string;
  hasGlobalConfig: boolean;
}

export type OpenCodeGlobalAgentsInput =
  | OpenCodeGlobalDiscoveryResult
  | readonly DiscoveredOpenCodeGlobalAgent[]
  | undefined;

interface GlobalConfigCandidate {
  readonly sourceId: "opencode-config-jsonc" | "opencode-config-json";
  readonly absPath: string;
  readonly displayPath: string;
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

function isSafeAlias(alias: string): boolean {
  return (
    Boolean(alias) &&
    alias !== "." &&
    alias !== ".." &&
    alias !== "__proto__" &&
    alias !== "constructor" &&
    alias !== "prototype" &&
    SAFE_AGENT_ALIAS.test(alias)
  );
}

function extractSafeAlias(fileName: string): string | undefined {
  if (!fileName.endsWith(".md")) return undefined;
  const stem = fileName.slice(0, -3);
  return isSafeAlias(stem) ? stem : undefined;
}

function sanitizePermission(value: unknown): Record<string, OpenCodePermissionValue> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, OpenCodePermissionValue> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const cleanKey = trimNonEmptyString(key);
    if (!cleanKey || cleanKey === "__proto__" || cleanKey === "constructor") continue;
    if (typeof raw === "boolean") {
      out[cleanKey] = raw;
      continue;
    }
    const str = trimNonEmptyString(raw);
    if (str) {
      out[cleanKey] = str;
      continue;
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const nested: Record<string, string | boolean> = {};
      for (const [nKey, nVal] of Object.entries(raw as Record<string, unknown>)) {
        const cleanNestedKey = trimNonEmptyString(nKey);
        if (!cleanNestedKey || cleanNestedKey === "__proto__" || cleanNestedKey === "constructor") {
          continue;
        }
        if (typeof nVal === "boolean") {
          nested[cleanNestedKey] = nVal;
        } else {
          const nStr = trimNonEmptyString(nVal);
          if (nStr) nested[cleanNestedKey] = nStr;
        }
      }
      if (Object.keys(nested).length > 0) {
        out[cleanKey] = nested;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractAgentFrontmatterFromRecord(
  record: Record<string, unknown>,
): OpenCodeGlobalAgentFrontmatter {
  const out: OpenCodeGlobalAgentFrontmatter = {};
  const name = trimNonEmptyString(record.name);
  if (name) out.name = name;
  const description = trimNonEmptyString(record.description);
  if (description) out.description = description;
  const model = trimNonEmptyString(record.model);
  if (model) out.model = model;
  const mode = trimNonEmptyString(record.mode);
  if (mode) out.mode = mode;
  const permission = sanitizePermission(record.permission);
  if (permission) out.permission = permission;
  return out;
}

/**
 * Parse YAML frontmatter from an OpenCode agent markdown file.
 * Safely returns `{}` when frontmatter is absent or malformed.
 */
export function parseOpenCodeAgentFrontmatter(content: string): OpenCodeGlobalAgentFrontmatter {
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
  return extractAgentFrontmatterFromRecord(parsed as Record<string, unknown>);
}

interface ParsedOpenCodeConfig {
  valid: boolean;
  defaultModel?: string;
  agents: Array<{ alias: string; frontmatter: OpenCodeGlobalAgentFrontmatter }>;
}

/**
 * Parse safe allowlisted fields from `~/.config/opencode/opencode.jsonc` or `opencode.json`.
 * Never extracts or retains API keys, provider credentials, `env`, or arbitrary secrets.
 */
function parseOpenCodeGlobalConfigFile(source: string): ParsedOpenCodeConfig {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(source, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length > 0 || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, agents: [] };
  }

  const record = parsed as Record<string, unknown>;
  const defaultModel = trimNonEmptyString(record.model);
  const agents: Array<{ alias: string; frontmatter: OpenCodeGlobalAgentFrontmatter }> = [];
  const seenInFile = new Set<string>();

  for (const mapKey of ["agent", "agents"] as const) {
    const rawMap = record[mapKey];
    if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) continue;
    for (const [alias, rawDef] of Object.entries(rawMap as Record<string, unknown>)) {
      if (!isSafeAlias(alias) || seenInFile.has(alias)) continue;
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      seenInFile.add(alias);
      agents.push({
        alias,
        frontmatter: extractAgentFrontmatterFromRecord(rawDef as Record<string, unknown>),
      });
    }
  }

  return {
    valid: true,
    ...(defaultModel ? { defaultModel } : {}),
    agents,
  };
}

function buildDiscoveredMarkdownAgent(
  alias: string,
  fileName: string,
  filePath: string,
  dir: ResolvedOpenCodeGlobalAgentsDir,
  content: string,
): DiscoveredOpenCodeGlobalAgent {
  const frontmatter = parseOpenCodeAgentFrontmatter(content);
  const managed = MANAGED_MARKERS.some((marker) => content.includes(marker));
  const isOrchestrator =
    alias === "orchestrator" ||
    frontmatter.name === "orchestrator" ||
    ORCHESTRATOR_MARKERS.some((marker) => content.includes(marker));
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

function buildDiscoveredConfigAgent(
  alias: string,
  frontmatter: OpenCodeGlobalAgentFrontmatter,
  candidate: GlobalConfigCandidate,
  configDir: string,
): DiscoveredOpenCodeGlobalAgent {
  const isOrchestrator = alias === "orchestrator" || frontmatter.name === "orchestrator";
  return {
    alias,
    path: candidate.absPath,
    displayPath: `${candidate.displayPath}#${alias}`,
    sourceDir: configDir,
    sourceDisplayDir: OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY,
    sourceId: candidate.sourceId,
    frontmatter,
    managed: false,
    isOrchestrator,
  };
}

function registerDiscoveredAgent(
  agent: DiscoveredOpenCodeGlobalAgent,
  seenAliases: Set<string>,
  agents: DiscoveredOpenCodeGlobalAgent[],
  byAlias: Map<string, DiscoveredOpenCodeGlobalAgent>,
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

function buildConfigCandidates(homeDir: string): GlobalConfigCandidate[] {
  const configPaths = resolveOpenCodeGlobalConfigPaths(homeDir);
  return [
    {
      sourceId: "opencode-config-jsonc",
      absPath: configPaths[0] ?? join(homeDir, ".config", "opencode", "opencode.jsonc"),
      displayPath: OPENCODE_GLOBAL_CONFIG_DISPLAY_PATHS[0],
    },
    {
      sourceId: "opencode-config-json",
      absPath: configPaths[1] ?? join(homeDir, ".config", "opencode", "opencode.json"),
      displayPath: OPENCODE_GLOBAL_CONFIG_DISPLAY_PATHS[1],
    },
  ];
}

/**
 * Scan global OpenCode user config and agents in strict priority order:
 * 1. `~/.config/opencode/agents/*.md`
 * 2. `~/.config/opencode/agent/*.md`
 * 3. `~/.config/opencode/opencode.jsonc` (`model` + `agent`/`agents` map)
 * 4. `~/.config/opencode/opencode.json` (`model` + `agent`/`agents` map)
 *
 * First match wins per alias. Symlinks, path escapes, malformed files, and secrets are safely ignored.
 */
export async function discoverOpenCodeGlobalConfig(
  homeDir: string = homedir(),
): Promise<OpenCodeGlobalDiscoveryResult> {
  const configDir = resolveOpenCodeGlobalConfigDir(homeDir);
  const scannedDirs = resolveOpenCodeGlobalAgentsDiscoveryDirs(homeDir);
  const configPaths = resolveOpenCodeGlobalConfigPaths(homeDir);
  const activeDirs: ResolvedOpenCodeGlobalAgentsDir[] = [];
  const agents: DiscoveredOpenCodeGlobalAgent[] = [];
  const byAlias = new Map<string, DiscoveredOpenCodeGlobalAgent>();
  const seenAliases = new Set<string>();
  let activeConfigPath: string | undefined;
  let activeConfigDisplayPath: string | undefined;
  let hasConfigFile = false;
  let defaultModel: string | undefined;

  const configDirStat = await lstat(configDir).catch(() => null);
  if (!configDirStat?.isDirectory() || !isWithinDir(homeDir, configDir)) {
    return {
      agents,
      byAlias,
      scannedDirs,
      activeDirs,
      configPaths,
      hasConfigFile,
      hasGlobalConfig: false,
    };
  }

  // 1. Scan markdown agent directories in priority order
  for (const dir of scannedDirs) {
    if (!isWithinDir(configDir, dir.absDir)) continue;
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

      const discovered = buildDiscoveredMarkdownAgent(alias, fileName, filePath, dir, content);
      if (registerDiscoveredAgent(discovered, seenAliases, agents, byAlias)) {
        foundInDir = true;
      }
    }

    if (foundInDir) activeDirs.push(dir);
  }

  // 2. Scan global opencode.jsonc / opencode.json without overwriting higher-priority markdown agents
  for (const candidate of buildConfigCandidates(homeDir)) {
    if (!isWithinDir(configDir, candidate.absPath)) continue;
    const fileStat = await lstat(candidate.absPath).catch(() => null);
    if (!fileStat?.isFile()) continue;

    const source = await readFile(candidate.absPath, "utf8").catch(() => null);
    if (source === null) continue;

    const parsed = parseOpenCodeGlobalConfigFile(source);
    if (!parsed.valid) continue;

    if (!hasConfigFile) {
      hasConfigFile = true;
      activeConfigPath = candidate.absPath;
      activeConfigDisplayPath = candidate.displayPath;
    }
    if (!defaultModel && parsed.defaultModel) {
      defaultModel = parsed.defaultModel;
    }
    for (const item of parsed.agents) {
      const discovered = buildDiscoveredConfigAgent(
        item.alias,
        item.frontmatter,
        candidate,
        configDir,
      );
      registerDiscoveredAgent(discovered, seenAliases, agents, byAlias);
    }
  }

  return {
    agents,
    byAlias,
    scannedDirs,
    activeDirs,
    configPaths,
    ...(activeConfigPath ? { activeConfigPath } : {}),
    ...(activeConfigDisplayPath ? { activeConfigDisplayPath } : {}),
    hasConfigFile,
    hasGlobalConfig: agents.length > 0 || hasConfigFile,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/** Alias of `discoverOpenCodeGlobalConfig` focused on global agents discovery. */
export async function discoverOpenCodeGlobalAgents(
  homeDir: string = homedir(),
): Promise<OpenCodeGlobalDiscoveryResult> {
  return discoverOpenCodeGlobalConfig(homeDir);
}

/**
 * Synchronous variant of `discoverOpenCodeGlobalConfig` for sync callers (e.g. `buildInterviewSetup`).
 * Follows the exact same priority order, symlink/path-escape guards, and secret filtering.
 */
export function discoverOpenCodeGlobalConfigSync(
  homeDir: string = homedir(),
): OpenCodeGlobalDiscoveryResult {
  const configDir = resolveOpenCodeGlobalConfigDir(homeDir);
  const scannedDirs = resolveOpenCodeGlobalAgentsDiscoveryDirs(homeDir);
  const configPaths = resolveOpenCodeGlobalConfigPaths(homeDir);
  const activeDirs: ResolvedOpenCodeGlobalAgentsDir[] = [];
  const agents: DiscoveredOpenCodeGlobalAgent[] = [];
  const byAlias = new Map<string, DiscoveredOpenCodeGlobalAgent>();
  const seenAliases = new Set<string>();
  let activeConfigPath: string | undefined;
  let activeConfigDisplayPath: string | undefined;
  let hasConfigFile = false;
  let defaultModel: string | undefined;

  let configDirStat: ReturnType<typeof lstatSync>;
  try {
    configDirStat = lstatSync(configDir);
  } catch {
    return {
      agents,
      byAlias,
      scannedDirs,
      activeDirs,
      configPaths,
      hasConfigFile,
      hasGlobalConfig: false,
    };
  }
  if (!configDirStat.isDirectory() || !isWithinDir(homeDir, configDir)) {
    return {
      agents,
      byAlias,
      scannedDirs,
      activeDirs,
      configPaths,
      hasConfigFile,
      hasGlobalConfig: false,
    };
  }

  // 1. Scan markdown agent directories in priority order
  for (const dir of scannedDirs) {
    if (!isWithinDir(configDir, dir.absDir)) continue;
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

      const discovered = buildDiscoveredMarkdownAgent(alias, fileName, filePath, dir, content);
      if (registerDiscoveredAgent(discovered, seenAliases, agents, byAlias)) {
        foundInDir = true;
      }
    }

    if (foundInDir) activeDirs.push(dir);
  }

  // 2. Scan global opencode.jsonc / opencode.json
  for (const candidate of buildConfigCandidates(homeDir)) {
    if (!isWithinDir(configDir, candidate.absPath)) continue;
    let fileStat: ReturnType<typeof lstatSync>;
    try {
      fileStat = lstatSync(candidate.absPath);
    } catch {
      continue;
    }
    if (!fileStat.isFile()) continue;

    let source: string;
    try {
      source = readFileSync(candidate.absPath, "utf8");
    } catch {
      continue;
    }

    const parsed = parseOpenCodeGlobalConfigFile(source);
    if (!parsed.valid) continue;

    if (!hasConfigFile) {
      hasConfigFile = true;
      activeConfigPath = candidate.absPath;
      activeConfigDisplayPath = candidate.displayPath;
    }
    if (!defaultModel && parsed.defaultModel) {
      defaultModel = parsed.defaultModel;
    }
    for (const item of parsed.agents) {
      const discovered = buildDiscoveredConfigAgent(
        item.alias,
        item.frontmatter,
        candidate,
        configDir,
      );
      registerDiscoveredAgent(discovered, seenAliases, agents, byAlias);
    }
  }

  return {
    agents,
    byAlias,
    scannedDirs,
    activeDirs,
    configPaths,
    ...(activeConfigPath ? { activeConfigPath } : {}),
    ...(activeConfigDisplayPath ? { activeConfigDisplayPath } : {}),
    hasConfigFile,
    hasGlobalConfig: agents.length > 0 || hasConfigFile,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/** Synchronous alias of `discoverOpenCodeGlobalConfigSync`. */
export function discoverOpenCodeGlobalAgentsSync(
  homeDir: string = homedir(),
): OpenCodeGlobalDiscoveryResult {
  return discoverOpenCodeGlobalConfigSync(homeDir);
}

/**
 * Recommend whether to reuse existing global OpenCode agents (`use_existing`)
 * or create new ones (`create_new`).
 */
export function recommendOpenCodeGlobalAgents(
  homeDirOrResult?: string | OpenCodeGlobalDiscoveryResult,
): OpenCodeGlobalAgentRecommendation {
  const result =
    typeof homeDirOrResult === "string" || homeDirOrResult === undefined
      ? discoverOpenCodeGlobalConfigSync(homeDirOrResult)
      : homeDirOrResult;

  const discoveredCount = result.agents.length;
  if (discoveredCount > 0) {
    const aliases = result.agents.map((a) => a.alias).join(", ");
    return {
      action: "use_existing",
      reason: `Found ${discoveredCount} global OpenCode agent(s) in ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY} (${aliases}). Recommended: use existing global agents.`,
      discoveredCount,
      agents: result.agents,
      ...(result.defaultModel ? { defaultModel: result.defaultModel } : {}),
      hasGlobalConfig: result.hasGlobalConfig,
    };
  }

  const reason = result.hasConfigFile
    ? `No global OpenCode agents found in ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY} (${result.activeConfigDisplayPath ?? OPENCODE_GLOBAL_CONFIG_DISPLAY_PATHS[0]} exists${result.defaultModel ? `, default model: ${result.defaultModel}` : ""}). Recommended: create new agents.`
    : `No global OpenCode agents found in ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}. Recommended: create new agents.`;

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
 * Look up a discovered global OpenCode agent's config by alias (or frontmatter `name`),
 * falling back to global `defaultModel` from `opencode.jsonc`/`opencode.json` when available.
 */
export function resolveOpenCodeGlobalAgentConfig(
  alias: string,
  discovery: OpenCodeGlobalAgentsInput,
): OpenCodeGlobalAgentFrontmatter | undefined {
  if (!discovery) return undefined;

  const isResult = !Array.isArray(discovery) && "byAlias" in discovery;
  const defaultModel = isResult ? discovery.defaultModel : undefined;

  let agent: DiscoveredOpenCodeGlobalAgent | undefined;
  if (isResult) {
    agent = discovery.byAlias.get(alias);
  } else {
    const list = discovery as readonly DiscoveredOpenCodeGlobalAgent[];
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
