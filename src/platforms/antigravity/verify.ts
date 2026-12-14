import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import { isMissingFile } from "../../core/config.js";
import { samePath } from "../../core/paths.js";
import { type Finding, finding } from "../../doctor/format.js";
import { readRepoFile } from "../../init/repo-files.js";
import type { CheckLine } from "../../verify/format.js";
import {
  ANTIGRAVITY_CODING_REQUIRED_TOOLS,
  ANTIGRAVITY_ORCHESTRATOR_REQUIRED_TOOLS,
  ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS,
} from "./frontmatter.js";
import { isManagedGlobalAgent, isManagedGlobalSkill } from "./global-sync.js";
import {
  ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR,
  ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR,
  ANTIGRAVITY_LEGACY_SUBAGENT_DIRS,
  ANTIGRAVITY_MCP_CONFIG_PATH,
  ANTIGRAVITY_SUBAGENT_DIR,
  resolveAntigravityGlobalAgentsDir,
  resolveAntigravityGlobalSkillsDir,
} from "./paths.js";

export interface AntigravityStubPersonaRef {
  alias: string;
  role: string;
}

export interface AntigravityVerifyOptions {
  /** Injectable home directory so tests never touch real `$HOME`. */
  homeDir?: string;
  /** Override CLI generator version for drift checks (tests). */
  cliVersion?: string;
}

export interface AntigravityGlobalStatus {
  optedIn: boolean;
  agentsDir: string;
  skillsDir: string;
  managedAgents: number;
  managedSkills: number;
  issues: string[];
}

export interface AntigravityMcpMismatch {
  scope: "workspace" | "global";
  path: string;
  displayPath: string;
  source: "cwd" | "--root" | "--project";
  configuredRoot: string;
}

const ORCHESTRATOR_MARKER = "<!-- catenext:orchestrator -->";
const SUBAGENT_MARKER = "<!-- catenext:persona -->";
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const STUB_VERSION_RE = /^<!-- catenext:version (\S+)(?: body:([0-9a-f]+))? -->$/m;
const GLOBAL_ROLE_RE = /You are Catenext persona \*\*[^*]+\*\* \(role:\s*([^)]+)\)/;

function currentGeneratorVersion(): string {
  return process.env.CATENEXT_BUILD_VERSION || "0.0.0-dev";
}

function hashStubBody(body: string): string {
  return createHash("sha256").update(body.replace(/\r\n?/g, "\n")).digest("hex").slice(0, 12);
}

const GLOBAL_MCP_CONFIG_CANDIDATES: ReadonlyArray<{ relPath: string; displayPath: string }> = [
  {
    relPath: join(".gemini", "config", "mcp_config.json"),
    displayPath: "~/.gemini/config/mcp_config.json",
  },
  {
    relPath: join(".gemini", "antigravity", "mcp_config.json"),
    displayPath: "~/.gemini/antigravity/mcp_config.json",
  },
];

function frontmatterBlock(content: string): string | null {
  const match = FRONTMATTER_RE.exec(content);
  return match ? (match[1] ?? "") : null;
}

function frontmatterField(block: string, key: string): string | undefined {
  const line = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(block);
  return line ? (line[1] ?? "").trim().replace(/^['"]|['"]$/g, "") : undefined;
}

function parseAntigravityToolListField(content: string, key: string): string[] | null {
  const block = frontmatterBlock(content);
  if (block === null) return null;
  const line = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(block);
  if (!line) return null;
  const raw = (line[1] ?? "").trim();
  if (!raw) return [];
  const inner = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return inner
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

/** Parse `tools` list from YAML frontmatter (inline array or comma-separated). */
export function parseAntigravityTools(content: string): string[] | null {
  return parseAntigravityToolListField(content, "tools");
}

/** Parse `disallowedTools` list from YAML frontmatter (inline array or comma-separated). */
export function parseAntigravityDisallowedTools(content: string): string[] | null {
  return parseAntigravityToolListField(content, "disallowedTools");
}

/** Legacy (undocumented) frontmatter fields still present in an older stub. */
export function antigravityLegacyFields(content: string): string[] {
  const block = frontmatterBlock(content);
  if (block === null) return [];
  return ["inheritMcp", "disallowedTools"].filter((key) => new RegExp(`^${key}:`, "m").test(block));
}

/** Validate Antigravity frontmatter fields for one orchestrator or persona stub. */
export function validateAntigravityStubFrontmatter(
  file: string,
  content: string,
  opts: { alias: string; role?: string; isOrchestrator: boolean },
): string[] {
  const block = frontmatterBlock(content);
  if (block === null) return [`${file}: frontmatter YAML tidak ada`];

  const issues: string[] = [];
  if (frontmatterField(block, "name") !== opts.alias) issues.push("name");
  if (!frontmatterField(block, "description")) issues.push("description");
  if (!frontmatterField(block, "model")) issues.push("model");

  if (opts.isOrchestrator) {
    if (frontmatterField(block, "subagent") !== "false") issues.push("subagent: false");
    if (frontmatterField(block, "mainAgent") !== "true") issues.push("mainAgent: true");

    const tools = parseAntigravityTools(content);
    if (!tools) {
      issues.push(`tools (${ANTIGRAVITY_ORCHESTRATOR_REQUIRED_TOOLS.join(", ")}) tidak ada`);
    } else {
      const toolSet = new Set(tools);
      const missing = ANTIGRAVITY_ORCHESTRATOR_REQUIRED_TOOLS.filter((t) => !toolSet.has(t));
      if (missing.length > 0) {
        issues.push(`tools kurang ${missing.join(", ")}`);
      }
    }
  } else {
    if (frontmatterField(block, "subagent") !== "true") issues.push("subagent: true");
    if (frontmatterField(block, "mainAgent") !== "false") issues.push("mainAgent: false");

    const role = opts.role ?? opts.alias;
    if (isReadVerifyPersona({ alias: opts.alias, role })) {
      const allowedTools = parseAntigravityTools(content);
      if (!allowedTools) {
        issues.push("tools (allowlist) tidak ada");
      } else {
        const forbiddenSet = new Set<string>(ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS);
        const forbidden = allowedTools.filter((t) => forbiddenSet.has(t));
        if (forbidden.length > 0) {
          issues.push(`tools tidak boleh memuat ${forbidden.join(", ")}`);
        }
      }
    } else {
      const tools = parseAntigravityTools(content);
      if (!tools) {
        issues.push(`tools (${ANTIGRAVITY_CODING_REQUIRED_TOOLS.join(", ")}) tidak ada`);
      } else {
        const toolSet = new Set(tools);
        const missing = ANTIGRAVITY_CODING_REQUIRED_TOOLS.filter((t) => !toolSet.has(t));
        if (missing.length > 0) {
          issues.push(`tools kurang ${missing.join(", ")}`);
        }
      }
      if (!frontmatterField(block, "commandExecutionPolicy")) {
        issues.push("commandExecutionPolicy");
      }
    }
  }

  return issues.map((issue) => `${file}: ${issue}`);
}

/** Inspect `.agents/agents/*.md` Catenext stubs for valid Antigravity frontmatter. */
export async function inspectAntigravityStubFrontmatter(
  root: string,
  personas: readonly AntigravityStubPersonaRef[],
): Promise<CheckLine | null> {
  const dir = ANTIGRAVITY_SUBAGENT_DIR;
  const entries = await readdir(join(root, dir)).catch(() => [] as string[]);
  const files = new Set<string>(entries.filter((name) => name.endsWith(".md")));
  for (const { alias } of personas) files.add(`${alias}.md`);

  const roleByAlias = new Map(personas.map((p) => [p.alias, p.role]));
  const issues: string[] = [];
  let inspected = 0;

  for (const file of [...files].sort()) {
    const rel = join(dir, file);
    const body = await readRepoFile(root, rel);
    if (!body) continue;
    const isOrch = file === "orchestrator.md" && body.includes(ORCHESTRATOR_MARKER);
    const isPersona = !isOrch && body.includes(SUBAGENT_MARKER);
    if (!isOrch && !isPersona) continue;
    inspected++;
    const alias = file.replace(/\.md$/, "");
    issues.push(
      ...validateAntigravityStubFrontmatter(rel, body, {
        alias,
        role: roleByAlias.get(alias) ?? alias,
        isOrchestrator: isOrch,
      }),
    );
  }

  if (inspected === 0) return null;
  const label = `Frontmatter stub Antigravity: ${dir}`;
  if (issues.length === 0) return { id: "stubs.antigravity.frontmatter", ok: true, label };
  return {
    id: "stubs.antigravity.frontmatter",
    ok: false,
    label,
    hint: `${issues.join("; ")}. Jalankan \`catenext sync --force\`.`,
    fixKey: "sync-force",
  };
}

/** Version/body drift problems of one Antigravity stub when a version marker is present. */
export function antigravityStubDriftIssues(
  file: string,
  content: string,
  opts: { alias: string; isOrchestrator: boolean; cliVersion: string },
): string[] {
  const normalized = content.replace(/\r\n?/g, "\n");
  const issues: string[] = [];
  const marker = STUB_VERSION_RE.exec(normalized);
  if (marker) {
    if (marker[1] !== opts.cliVersion) {
      issues.push(`versi stub v${marker[1]} (CLI v${opts.cliVersion})`);
    }
    if (!opts.isOrchestrator && marker[2]) {
      const rest = normalized.slice((marker.index ?? 0) + marker[0].length);
      const sepIdx = rest.indexOf("\n\n");
      const body = sepIdx === -1 ? "" : rest.slice(sepIdx + 2);
      if (marker[2] !== hashStubBody(body)) issues.push("isi body (hash)");
    }
  }
  return issues.map((issue) => `${file}: ${issue}`);
}

/** Inspect Antigravity stubs for version/body drift and stale legacy `.agents/catenext` files. */
export async function inspectAntigravityStubDrift(
  root: string,
  personas: readonly AntigravityStubPersonaRef[],
  cliVersion: string = currentGeneratorVersion(),
): Promise<CheckLine | null> {
  const dir = ANTIGRAVITY_SUBAGENT_DIR;
  const entries = await readdir(join(root, dir)).catch(() => [] as string[]);
  const files = new Set<string>(entries.filter((name) => name.endsWith(".md")));
  for (const { alias } of personas) files.add(`${alias}.md`);

  const issues: string[] = [];
  const legacy: string[] = [];
  let inspected = 0;

  for (const file of [...files].sort()) {
    const rel = join(dir, file);
    const body = await readRepoFile(root, rel);
    if (!body) continue;
    const isOrch = file === "orchestrator.md" && body.includes(ORCHESTRATOR_MARKER);
    const isPersona = !isOrch && body.includes(SUBAGENT_MARKER);
    if (!isOrch && !isPersona) continue;
    inspected++;
    const legacyFields = antigravityLegacyFields(body);
    if (legacyFields.length > 0) legacy.push(`${rel}: legacy fields ${legacyFields.join(", ")}`);
    issues.push(
      ...antigravityStubDriftIssues(rel, body, {
        alias: file.replace(/\.md$/, ""),
        isOrchestrator: isOrch,
        cliVersion,
      }),
    );
  }

  for (const legacyDir of ANTIGRAVITY_LEGACY_SUBAGENT_DIRS) {
    const legacyEntries = await readdir(join(root, legacyDir)).catch(() => [] as string[]);
    for (const file of legacyEntries.filter((name) => name.endsWith(".md")).sort()) {
      const rel = join(legacyDir, file);
      const body = await readRepoFile(root, rel);
      if (!body) continue;
      if (body.includes(ORCHESTRATOR_MARKER) || body.includes(SUBAGENT_MARKER)) {
        issues.push(`${rel}: stub lokasi lama (${legacyDir})`);
      }
    }
  }

  if (inspected === 0 && issues.length === 0) return null;
  const label = `Drift stub Antigravity: ${dir}`;
  if (issues.length === 0 && legacy.length > 0) {
    return {
      id: "stubs.antigravity.drift",
      ok: true,
      warn: true,
      label,
      hint: `Field lama tidak terdokumentasi (inheritMcp/disallowedTools): ${legacy.join("; ")}. Jalankan \`catenext sync --fix\`.`,
      fixKey: "sync-fix",
    };
  }
  if (issues.length === 0) return { id: "stubs.antigravity.drift", ok: true, label };
  return {
    id: "stubs.antigravity.drift",
    ok: false,
    label,
    hint: `Stub drift Antigravity: ${issues.join("; ")}. Jalankan \`catenext sync --force\`.`,
    fixKey: "sync-force",
  };
}

async function readRegularFile(targetPath: string): Promise<string | null> {
  try {
    const stat = await lstat(targetPath);
    if (!stat.isFile()) return null;
    return await readFile(targetPath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return null;
    return null;
  }
}

/**
 * Inspect opt-in global Antigravity agents (`~/.gemini/config/agents/`) and skills
 * (`~/.gemini/config/skills/`). Non-blocking when the user has not opted in.
 */
export async function inspectAntigravityGlobalSync(
  options: { homeDir?: string } = {},
): Promise<AntigravityGlobalStatus> {
  const homeDir = options.homeDir ?? homedir();
  const agentsDir = resolveAntigravityGlobalAgentsDir(homeDir);
  const skillsDir = resolveAntigravityGlobalSkillsDir(homeDir);
  let managedAgents = 0;
  let managedSkills = 0;
  const issues: string[] = [];

  const agentEntries = await readdir(agentsDir).catch(() => [] as string[]);
  for (const file of agentEntries.filter((name) => name.endsWith(".md")).sort()) {
    const content = await readRegularFile(join(agentsDir, file));
    if (!isManagedGlobalAgent(content)) continue;
    managedAgents++;
    const displayPath = `${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR}/${file}`;
    const alias = file.replace(/\.md$/, "");
    const isOrchestrator =
      alias === "orchestrator" && isManagedGlobalAgent(content, "orchestrator");
    const roleMatch = GLOBAL_ROLE_RE.exec(content ?? "");
    const role = roleMatch?.[1]?.trim() || alias;
    issues.push(
      ...validateAntigravityStubFrontmatter(displayPath, content ?? "", {
        alias,
        role,
        isOrchestrator,
      }),
    );
  }

  const skillEntries = await readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  for (const dirent of skillEntries
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const content = await readRegularFile(join(skillsDir, dirent.name, "SKILL.md"));
    if (!isManagedGlobalSkill(content)) continue;
    managedSkills++;
    const displayPath = `${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR}/${dirent.name}/SKILL.md`;
    const block = frontmatterBlock(content ?? "");
    if (block === null) {
      issues.push(`${displayPath}: frontmatter YAML tidak ada`);
      continue;
    }
    if (frontmatterField(block, "name") !== dirent.name) {
      issues.push(`${displayPath}: name`);
    }
    if (!frontmatterField(block, "description")) {
      issues.push(`${displayPath}: description`);
    }
  }

  return {
    optedIn: managedAgents > 0 || managedSkills > 0,
    agentsDir,
    skillsDir,
    managedAgents,
    managedSkills,
    issues,
  };
}

function isWorkspaceVariable(value: string): boolean {
  return /\$\{[^}]+\}/.test(value);
}

function extractMcpConfiguredRoots(
  entry: unknown,
): Array<{ source: "cwd" | "--root" | "--project"; configuredRoot: string }> {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
  const record = entry as Record<string, unknown>;
  const out: Array<{ source: "cwd" | "--root" | "--project"; configuredRoot: string }> = [];

  if (typeof record.cwd === "string" && record.cwd.trim()) {
    out.push({ source: "cwd", configuredRoot: record.cwd.trim() });
  }

  if (Array.isArray(record.args)) {
    const args = record.args.filter((item): item is string => typeof item === "string");
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (arg === "--root" || arg === "--project") {
        const next = args[i + 1]?.trim();
        if (next) {
          out.push({ source: arg, configuredRoot: next });
          i++;
        }
      } else if (arg.startsWith("--root=")) {
        const value = arg.slice("--root=".length).trim();
        if (value) out.push({ source: "--root", configuredRoot: value });
      } else if (arg.startsWith("--project=")) {
        const value = arg.slice("--project=".length).trim();
        if (value) out.push({ source: "--project", configuredRoot: value });
      }
    }
  }

  return out;
}

function inspectMcpJsonForRootMismatch(
  content: string | null,
  root: string,
  meta: { scope: "workspace" | "global"; path: string; displayPath: string },
): AntigravityMcpMismatch[] {
  if (!content) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const servers = (parsed as Record<string, unknown>).mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  const catenext = (servers as Record<string, unknown>).catenext;
  if (!catenext) return [];

  const mismatches: AntigravityMcpMismatch[] = [];
  for (const { source, configuredRoot } of extractMcpConfiguredRoots(catenext)) {
    if (isWorkspaceVariable(configuredRoot)) continue;
    const candidate = isAbsolute(configuredRoot) ? configuredRoot : resolve(root, configuredRoot);
    if (!samePath(candidate, root)) {
      mismatches.push({
        scope: meta.scope,
        path: meta.path,
        displayPath: meta.displayPath,
        source,
        configuredRoot,
      });
    }
  }
  return mismatches;
}

/**
 * Inspect workspace `.agents/mcp_config.json` and global `~/.gemini/{config,antigravity}/mcp_config.json`
 * (when present) for a `catenext` MCP entry pointing to a different repo root than `root`.
 */
export async function inspectAntigravityMcpRootMismatch(
  root: string,
  options: { homeDir?: string } = {},
): Promise<AntigravityMcpMismatch[]> {
  const homeDir = options.homeDir ?? homedir();
  const mismatches: AntigravityMcpMismatch[] = [];

  const workspaceContent = await readRepoFile(root, ANTIGRAVITY_MCP_CONFIG_PATH).catch(() => null);
  mismatches.push(
    ...inspectMcpJsonForRootMismatch(workspaceContent, root, {
      scope: "workspace",
      path: join(root, ANTIGRAVITY_MCP_CONFIG_PATH),
      displayPath: ANTIGRAVITY_MCP_CONFIG_PATH,
    }),
  );

  for (const candidate of GLOBAL_MCP_CONFIG_CANDIDATES) {
    const fullPath = join(homeDir, candidate.relPath);
    const content = await readRegularFile(fullPath);
    mismatches.push(
      ...inspectMcpJsonForRootMismatch(content, root, {
        scope: "global",
        path: fullPath,
        displayPath: candidate.displayPath,
      }),
    );
  }

  return mismatches;
}

function formatMismatchDetail(mismatch: AntigravityMcpMismatch): string {
  return `${mismatch.displayPath} (${mismatch.source} -> ${mismatch.configuredRoot})`;
}

/** Verify Antigravity-specific global sync status and MCP repo root alignment. */
export async function verifyAntigravity(
  root: string,
  options: AntigravityVerifyOptions = {},
): Promise<CheckLine[]> {
  const lines: CheckLine[] = [];
  const globalStatus = await inspectAntigravityGlobalSync({ homeDir: options.homeDir });
  if (!globalStatus.optedIn) {
    lines.push({
      id: "antigravity.global",
      ok: true,
      label:
        "Sinkronisasi global Antigravity: belum diaktifkan (opsional; workspace .agents/agents aktif)",
    });
  } else if (globalStatus.issues.length === 0) {
    lines.push({
      id: "antigravity.global",
      ok: true,
      label: `Sinkronisasi global Antigravity: aktif (${globalStatus.managedAgents} agen, ${globalStatus.managedSkills} skill terkelola)`,
    });
  } else {
    lines.push({
      id: "antigravity.global",
      ok: true,
      warn: true,
      label: `Sinkronisasi global Antigravity: ${globalStatus.managedAgents} agen, ${globalStatus.managedSkills} skill terkelola (perlu pembaruan)`,
      hint: `${globalStatus.issues.join("; ")}. Jalankan \`catenext init --platform antigravity --global\` untuk menyelaraskan ulang.`,
    });
  }

  const mismatches = await inspectAntigravityMcpRootMismatch(root, { homeDir: options.homeDir });
  if (mismatches.length === 0) {
    lines.push({
      id: "antigravity.mcp.root",
      ok: true,
      label: "Root MCP Antigravity: sesuai workspace aktif",
    });
  } else {
    const hasWorkspace = mismatches.some((m) => m.scope === "workspace");
    const hasGlobal = mismatches.some((m) => m.scope === "global");
    const action =
      hasWorkspace && hasGlobal
        ? "Jalankan `catenext sync --fix` untuk workspace dan perbarui/hapus entri global yang mengarah ke repo lain."
        : hasWorkspace
          ? "Jalankan `catenext sync --fix` untuk menyelaraskan `.agents/mcp_config.json` ke workspace aktif."
          : "Perbarui atau hapus entri `catenext` di konfigurasi MCP global Antigravity agar tidak menimpa workspace aktif.";
    lines.push({
      id: "antigravity.mcp.root",
      ok: true,
      warn: true,
      label: "Root MCP Antigravity: mengarah ke repo berbeda",
      hint: `Workspace aktif: ${resolve(root)}. Mismatch: ${mismatches.map(formatMismatchDetail).join("; ")}. ${action}`,
      ...(hasWorkspace ? { fixKey: "sync-fix" as const } : {}),
    });
  }

  return lines;
}

/** Doctor findings for Antigravity global sync status and MCP repo root alignment. */
export async function doctorAntigravity(
  root: string,
  options: AntigravityVerifyOptions = {},
): Promise<Finding[]> {
  const checks: Finding[] = [];
  const globalStatus = await inspectAntigravityGlobalSync({ homeDir: options.homeDir });
  if (!globalStatus.optedIn) {
    checks.push(
      finding(
        "antigravity.global",
        "ok",
        "Antigravity global sync is not enabled (opt-in; workspace .agents/agents is active).",
      ),
    );
  } else if (globalStatus.issues.length === 0) {
    checks.push(
      finding(
        "antigravity.global",
        "ok",
        `Antigravity global sync is active (${globalStatus.managedAgents} managed agents, ${globalStatus.managedSkills} managed skills).`,
      ),
    );
  } else {
    checks.push({
      ...finding(
        "antigravity.global",
        "warning",
        `Antigravity global stubs have issues: ${globalStatus.issues.join("; ")}. Run \`catenext init --platform antigravity --global\` to resync.`,
      ),
      fix: "catenext init --platform antigravity --global --dry-run",
    });
  }

  const mismatches = await inspectAntigravityMcpRootMismatch(root, { homeDir: options.homeDir });
  if (mismatches.length === 0) {
    checks.push(
      finding(
        "antigravity.mcp.root",
        "ok",
        "No Antigravity MCP repo root mismatch detected.",
        ANTIGRAVITY_MCP_CONFIG_PATH,
      ),
    );
  } else {
    for (const mismatch of mismatches) {
      const hint =
        mismatch.scope === "workspace"
          ? "Run `catenext sync --fix` to align `.agents/mcp_config.json` with this workspace."
          : "Update or remove the global `catenext` MCP entry so Antigravity uses this workspace's repo root.";
      checks.push({
        ...finding(
          "antigravity.mcp.root",
          "warning",
          `Antigravity MCP \`catenext\` ${mismatch.source} points to "${mismatch.configuredRoot}" instead of active workspace "${resolve(root)}". ${hint}`,
          mismatch.displayPath,
        ),
        ...(mismatch.scope === "workspace" ? { fix: "catenext sync --fix --dry-run" } : {}),
      });
    }
  }

  return checks;
}

/** Map Antigravity stub artifact check lines to descriptive doctor findings. */
export function antigravityArtifactFinding(line: CheckLine): Finding | null {
  const id = line.id;
  if (id !== "stubs.antigravity.frontmatter" && id !== "stubs.antigravity.drift") return null;
  const idx = line.label.indexOf(": ");
  const path = idx === -1 ? undefined : line.label.slice(idx + 2);
  if (id === "stubs.antigravity.frontmatter") {
    return line.ok
      ? finding(id, "ok", "Antigravity stub frontmatter is valid.", path)
      : finding(
          id,
          "warning",
          line.hint ?? "Invalid Antigravity stub frontmatter. Run `catenext sync --force`.",
          path,
        );
  }
  return line.ok
    ? finding(id, "ok", "Antigravity stubs are in sync.", path)
    : finding(
        id,
        "warning",
        line.hint ?? "Antigravity stub drift detected. Run `catenext sync --force`.",
        path,
      );
}
