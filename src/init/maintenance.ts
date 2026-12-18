import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { checkConfigCompatibility, type PlatformId, SUPPORTED_PLATFORMS } from "@catenext/shared";
import {
  entryPointerAdvice,
  inspectEntryPointer,
  MASTER_MARKER,
  MASTER_PROMPT_FILE,
  PLATFORM_ENTRY_FILES,
  renderMasterPrompt,
} from "../agents/entry-pointers.js";
import { catenextSubagentFiles, generatorVersion, SUBAGENT_DIRS } from "../agents/subagents.js";
import { CONFIG_PATH, configuredPlatforms, parseConfig, stateFilePath } from "../core/config.js";
import {
  type AntigravityGlobalManagedStatus,
  type AntigravityGlobalSyncPlan,
  applyAntigravityGlobalEdits,
  detectManagedAntigravityGlobal,
  planAntigravityGlobalClean,
  planAntigravityGlobalSync,
  summarizeAntigravityGlobalEdits,
} from "../platforms/antigravity/global-sync.js";
import type { PersonaItem } from "../platforms/types.js";
import { listSkills, SKILLS_DIR } from "../skills/index.js";
import {
  AGENTS_MD,
  BLOCK_START,
  brokenAgentsBlock,
  extractAgentsBlock,
  removeAgentsBlock,
  upsertAgentsBlock,
} from "./agents-md.js";
import { assertFolderMapPersonas, readProjectPersonas } from "./answers.js";
import {
  claudeTrustReminder,
  planClaudeSettings,
  planClaudeSettingsRemoval,
} from "./claude-settings.js";
import { renderChangelogTemplate } from "./clean-code-baseline.js";
import { stripObsoleteConfigKeys, updateConfig } from "./config-file.js";
import { readGeneratedVersion } from "./drift.js";
import { ensureGitignore } from "./gitignore.js";
import {
  adapterServerKeys,
  changeMcp,
  entryBase,
  entryMatchesRoot,
  entryPlatform,
  entryRole,
  inspectMcp,
  McpConfigError,
  type McpServerEntry,
  pinnedRole,
  pruneRetiredServers,
  scopedEntry,
  selectedAdapters,
  WINDSURF_UNSUPPORTED,
} from "./mcp-config.js";
import { applyRepoEdits, type FileEdit, readRepoFile } from "./repo-files.js";

export type { FileEdit } from "./repo-files.js";
export {
  type AntigravityGlobalManagedStatus,
  type AntigravityGlobalSyncPlan,
  applyAntigravityGlobalEdits,
  detectManagedAntigravityGlobal,
  planAntigravityGlobalClean,
  planAntigravityGlobalSync,
  summarizeAntigravityGlobalEdits,
};

export const CHANGELOG_MD = "CHANGELOG.md";

/** Concise Indonesian next-step hint when context/docs changed (keeps CLI locale-id output English-free). */
export const SCRIBE_DOC_TIDY_HINT =
  "Delegasikan audit singkat dokumen (`sync-board`, `blueprint`, `docs_index`, `CHANGELOG.md`) ke `@scribe` lalu terapkan perubahan lewat `save_document`.";

const CONTEXT_OR_DOC_PATHS = new Set([CONFIG_PATH, AGENTS_MD, MASTER_PROMPT_FILE, CHANGELOG_MD]);

/** Return true when planned or applied paths touch project context or managed docs. */
export function hasContextOrDocsChanges(paths: readonly string[]): boolean {
  return paths.some(
    (path) => CONTEXT_OR_DOC_PATHS.has(path) || (path.endsWith(".md") && path.includes("CATENEXT")),
  );
}

const normalizeChangelogKey = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Pure helper to insert a single concise bullet under `## [Unreleased]` without duplicates.
 * Creates `## [Unreleased]` only when missing and preserves existing history and line endings.
 */
export function insertChangelogUnreleasedEntry(content: string, entry: string): string {
  const normalized = entry
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return content;

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  if (content.trim().length === 0) {
    return `# Changelog${eol}${eol}## [Unreleased]${eol}${eol}- ${normalized}${eol}`;
  }

  const hadTrailingNewline = content.endsWith("\n");
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline) lines.pop();

  const bullet = `- ${normalized}`;
  const key = normalizeChangelogKey(normalized);
  const unreleasedIdx = lines.findIndex((line) => /^##\s+\[Unreleased\]\s*$/i.test(line));

  if (unreleasedIdx !== -1) {
    const nextIdx = lines.findIndex((line, idx) => idx > unreleasedIdx && /^##\s+/.test(line));
    const sectionEnd = nextIdx === -1 ? lines.length : nextIdx;
    for (let i = unreleasedIdx + 1; i < sectionEnd; i++) {
      const match = /^\s*[-*]\s+(.+?)\s*$/.exec(lines[i] ?? "");
      if (match?.[1] && normalizeChangelogKey(match[1]) === key) return content;
    }

    let i = unreleasedIdx + 1;
    while (i < sectionEnd && (lines[i] ?? "").trim() === "") i++;

    if (i < sectionEnd && /^###\s+/.test(lines[i] ?? "")) {
      const insert = i === unreleasedIdx + 1 ? ["", bullet, ""] : [bullet, ""];
      lines.splice(i, 0, ...insert);
    } else if (i === sectionEnd) {
      if (i === unreleasedIdx + 1) {
        const needsAfter = i < lines.length && (lines[i] ?? "").trim() !== "";
        lines.splice(i, 0, "", bullet, ...(needsAfter ? [""] : []));
      } else {
        const needsAfter = sectionEnd < lines.length && (lines[sectionEnd] ?? "").trim() !== "";
        lines.splice(unreleasedIdx + 2, 0, bullet, ...(needsAfter ? [""] : []));
      }
    } else {
      let insertAt = i;
      while (insertAt < sectionEnd && /^\s*[-*]\s+/.test(lines[insertAt] ?? "")) insertAt++;
      lines.splice(insertAt, 0, bullet);
    }
  } else {
    const firstH2 = lines.findIndex((line) => /^##\s+/.test(line));
    if (firstH2 !== -1) {
      const block = ["## [Unreleased]", "", bullet, ""];
      if (firstH2 > 0 && (lines[firstH2 - 1] ?? "").trim() !== "") block.unshift("");
      lines.splice(firstH2, 0, ...block);
    } else {
      if (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() !== "") lines.push("");
      lines.push("## [Unreleased]", "", bullet);
    }
  }

  return `${lines.join(eol)}${hadTrailingNewline ? eol : ""}`;
}

export interface VersionChangeInfo {
  changed: boolean;
  previousVersions: string[];
  currentVersion: string;
}

/**
 * Inspect existing managed AGENTS.md block and subagent stubs for `catenext:version` headers.
 * Returns `changed: true` when at least one recorded version differs from `currentVersion`.
 */
export async function detectVersionChange(
  root: string,
  currentVersion: string | undefined,
  platforms?: readonly PlatformId[],
): Promise<VersionChangeInfo> {
  const version = currentVersion ?? "";
  if (!version) return { changed: false, previousVersions: [], currentVersion: "" };
  const found = new Set<string>();
  const agents = await readRepoFile(root, AGENTS_MD).catch(() => null);
  const block = agents ? extractAgentsBlock(agents) : undefined;
  const agentsVersion = block ? readGeneratedVersion(block) : undefined;
  if (agentsVersion) found.add(agentsVersion);

  const stubPaths = await catenextSubagentFiles(root, platforms).catch(() => [] as string[]);
  for (const stubPath of stubPaths) {
    const content = await readRepoFile(root, stubPath).catch(() => null);
    const stubVersion = readGeneratedVersion(content);
    if (stubVersion) found.add(stubVersion);
  }

  const previousVersions = [...found].filter((v) => v !== version).sort();
  return {
    changed: previousVersions.length > 0,
    previousVersions,
    currentVersion: version,
  };
}

export interface Finding {
  level: "ok" | "fixable" | "warn";
  message: string;
}

/**
 * Stale only when an absolute launch path no longer exists. Paths inside an npx cache are
 * allowed while they exist: the CLI warns on generation and the file is still a valid launch.
 */
export function entryIsStale(entry: McpServerEntry): boolean {
  if (isAbsolute(entry.command) && !existsSync(entry.command)) return true;
  const script = entry.args[0];
  return !!script && isAbsolute(script) && /\.[cm]?js$/.test(script) && !existsSync(script);
}

export interface AntigravityGlobalSyncOption {
  agents?: boolean;
  skills?: boolean;
  homeDir?: string;
  personas?: readonly PersonaItem[];
  pruneObsolete?: boolean;
  /** Disable auto-refreshing existing managed global files during a version upgrade (default true). */
  autoRefresh?: boolean;
}

export interface SyncPlan {
  edits: FileEdit[];
  findings: Finding[];
  /** Opt-in Antigravity global sync plan (present when requested or auto-refreshed on version upgrade). */
  global?: AntigravityGlobalSyncPlan;
  /** True when a version-upgrade refresh of managed artifacts was triggered. */
  versionChanged?: boolean;
}

/** Plan repo-only maintenance (plus Antigravity global sync when requested or auto-refreshed); malformed files are never forcibly replaced. */
export async function planSync(opts: {
  root: string;
  platforms?: readonly PlatformId[];
  fix: boolean;
  force?: boolean;
  /** Refresh all managed artifacts without overwriting unmanaged user files (auto-detected from `version` when omitted). */
  refresh?: boolean;
  version?: string;
  defaultCommand: () => McpServerEntry;
  antigravityGlobal?: AntigravityGlobalSyncOption;
}): Promise<SyncPlan> {
  const root = resolve(opts.root);
  const configBefore = await readRepoFile(root, CONFIG_PATH);
  const config = parseConfig(configBefore ?? "");
  // folder_map owners must be registered personas; refuse before planning any write.
  const folderMap = config.project_context?.folder_map ?? [];
  if (folderMap.length) {
    const known = await readProjectPersonas(root, config);
    if (known?.length) assertFolderMapPersonas(folderMap, known, `${CONFIG_PATH} folder_map`);
  }
  const previous = configuredPlatforms(config);
  const platforms = opts.platforms ?? previous;
  const configured = new Set(previous);
  const versionInfo =
    opts.refresh === undefined && opts.version
      ? await detectVersionChange(root, opts.version, platforms)
      : undefined;
  const refresh = Boolean(opts.refresh ?? versionInfo?.changed);
  const edits: FileEdit[] = [];
  const findings: Finding[] = [];
  const add = (path: string, before: string | null, after: string | null) => {
    if (resolve(root, path) === stateFilePath(root, config)) {
      throw new McpConfigError(`${path} dipakai sebagai state_file; file tidak disentuh.`);
    }
    if (before === after) return;
    // Several steps may rewrite the same file: keep the original `before`, take the latest `after`.
    const existing = edits.find((edit) => edit.path === path);
    if (existing) existing.after = after;
    else edits.push({ path, before, after });
  };
  // Pre-1.0 keys (isolation, lease, mcp.modules.worktree) are ignored since 1.0.0; --fix removes them.
  const obsolete = configBefore ? stripObsoleteConfigKeys(configBefore) : null;
  let configSource = configBefore;
  if (obsolete && obsolete.removed.length > 0) {
    if (opts.fix || opts.force || refresh) {
      configSource = obsolete.source;
      add(CONFIG_PATH, configBefore, configSource);
      findings.push({
        level: "ok",
        message: `${CONFIG_PATH}: removed obsolete ${obsolete.removed.join(", ")} (ignored since 1.0.0).`,
      });
    } else {
      findings.push({
        level: "fixable",
        message: `${CONFIG_PATH}: obsolete ${obsolete.removed.join(", ")} (ignored since 1.0.0). Run \`catenext sync --fix\`.`,
      });
    }
  }
  if (platforms.includes("windsurf"))
    findings.push({ level: "warn", message: WINDSURF_UNSUPPORTED });
  const compat = checkConfigCompatibility(config.schema_version);
  if (!compat.ok && compat.reason === "too_old") {
    if (opts.fix || refresh) {
      add(CONFIG_PATH, configBefore, updateConfig(configSource ?? "", {}));
    } else {
      findings.push({ level: "warn", message: compat.message });
    }
  }
  const failed = new Set<PlatformId>();
  for (const adapter of await selectedAdapters(root, platforms)) {
    try {
      const before = await readRepoFile(root, adapter.path);
      let text = before;
      let primaryBase: McpServerEntry | null = null;
      let primaryExisting = false;
      let primaryExisted = false;
      let blocked = false;
      // Every key is planned on the text produced by the previous key; the file is written
      // all-or-nothing, so a fixable key leaves the whole file untouched until `--fix`.
      for (const key of adapterServerKeys(adapter)) {
        const pinned = pinnedRole(key);
        const current = inspectMcp(text, adapter, key);
        if (current.count && !current.managed) {
          if (!pinned) {
            throw new McpConfigError(
              `${adapter.path}: entri ${key} bukan peluncur yang dikelola. File tidak disentuh.`,
            );
          }
          findings.push({
            level: "warn",
            message: `${adapter.path}: entri ${key} bukan peluncur Catenext yang dikelola; tidak diambil alih.`,
          });
          continue;
        }
        if (!pinned) primaryExisted = current.count > 0;
        const stale = current.entry ? entryIsStale(current.entry) : false;
        // Legacy single-entry config: primary present, secondary never written.
        const legacy = !!pinned && current.count === 0 && primaryExisted;
        // Entries from older CLIs lack `--platform`; it is generator-owned, so repair it under --fix.
        const missingPlatform = !!current.entry && entryPlatform(current.entry) === null;
        const needsFix =
          legacy ||
          missingPlatform ||
          current.count > 1 ||
          stale ||
          (!!current.entry &&
            (!current.compatible ||
              !entryMatchesRoot(current.entry, root, adapter) ||
              (!!pinned && entryRole(current.entry) !== pinned)));
        if (needsFix && !opts.fix && !opts.force && !refresh) {
          blocked = true;
          findings.push({
            level: "fixable",
            message: legacy
              ? `${adapter.path}: entri ${key} belum ada (konfigurasi lama). Jalankan \`catenext sync --fix\`.`
              : pinned
                ? `${adapter.path}: entri ${key} ganda, basi, tanpa --platform, atau tidak sesuai repo/role. Jalankan \`catenext sync --fix\`.`
                : `${adapter.path}: entri ganda, basi, atau tidak sesuai repo. Jalankan \`catenext sync --fix\`.`,
          });
          if (!pinned) break;
          continue;
        }
        if (!current.entry || needsFix || opts.force) {
          const base = current.entry && !stale && !opts.force ? entryBase(current.entry) : null;
          const role =
            pinned ??
            (current.entry && base ? (entryRole(current.entry) ?? "orchestrator") : "orchestrator");
          const platform =
            current.entry && base
              ? (entryPlatform(current.entry) ?? adapter.ids[0])
              : adapter.ids[0];
          const launch: McpServerEntry = base ?? primaryBase ?? opts.defaultCommand();
          if (!primaryBase) primaryExisting = base !== null;
          primaryBase ??= launch;
          const keep = base !== null || (launch === primaryBase && primaryExisting);
          const after = changeMcp(
            text,
            adapter,
            scopedEntry(root, adapter, launch, role, platform, process.platform, keep),
            key,
          );
          if (text !== after || !current.entry || needsFix) {
            findings.push({
              level: "ok",
              message: `${adapter.path}: entri ${key} ${
                current.count ? (needsFix ? "diperbaiki" : "diperbarui") : "ditambahkan"
              }.`,
            });
          }
          text = after;
        } else {
          if (!primaryBase) primaryExisting = true;
          primaryBase ??= entryBase(current.entry);
        }
      }
      const pruned = pruneRetiredServers(text, adapter);
      if (pruned.removed.length > 0) {
        if (!opts.fix && !opts.force && !refresh) {
          blocked = true;
          findings.push({
            level: "fixable",
            message: `${adapter.path}: entri ${pruned.removed.join(", ")} sudah tidak dipakai (subagent tanpa MCP). Jalankan \`catenext sync --fix\`.`,
          });
        } else {
          text = pruned.text;
          findings.push({
            level: "ok",
            message: `${adapter.path}: entri ${pruned.removed.join(", ")} dihapus.`,
          });
        }
      }
      if (blocked) {
        for (const id of adapter.ids) failed.add(id);
        continue;
      }
      add(adapter.path, before, text);
      for (const id of adapter.ids) configured.add(id);
    } catch (error) {
      if (!(error instanceof McpConfigError)) throw error;
      for (const id of adapter.ids) failed.add(id);
      findings.push({ level: "warn", message: error.message });
    }
  }
  const tracked = [...configured].filter(
    (platform) => previous.includes(platform) || !failed.has(platform),
  );
  const previousSet = new Set(previous);
  const trackedSet = new Set(tracked);
  const platformsChanged =
    trackedSet.size !== previousSet.size || tracked.some((platform) => !previousSet.has(platform));
  if (platformsChanged && configBefore !== null) {
    add(
      CONFIG_PATH,
      configBefore,
      updateConfig(configSource ?? configBefore, { platforms: tracked }),
    );
  }
  if (platforms.includes("claude-code")) {
    // Additive by default; stale namespace values are pruned on --fix/--force or version-upgrade refresh.
    const settings = await planClaudeSettings(root, { prune: opts.fix || !!opts.force || refresh });
    for (const message of settings.warnings) findings.push({ level: "warn", message });
    for (const value of settings.pruned)
      findings.push({ level: "ok", message: `${value} dipangkas (basi).` });
    for (const value of settings.stale) {
      findings.push({
        level: "fixable",
        message: `${value} basi (namespace Catenext). Jalankan \`catenext sync --fix\`.`,
      });
    }
    for (const edit of settings.edits) {
      add(edit.path, edit.before, edit.after);
      findings.push({
        level: "ok",
        message: `${edit.path}: setelan Claude Code ${edit.before === null ? "dibuat" : "diperbarui"}.`,
      });
    }
    if (settings.edits.length || settings.stale.length)
      findings.push({ level: "ok", message: claudeTrustReminder(root) });
  }
  const gitignore = await readRepoFile(root, ".gitignore");
  add(
    ".gitignore",
    gitignore,
    ensureGitignore(gitignore, {
      claudeCode: platforms.includes("claude-code") || previous.includes("claude-code"),
    }),
  );
  const agents = await readRepoFile(root, AGENTS_MD);
  const brokenAgents = brokenAgentsBlock(agents);
  if (brokenAgents) findings.push({ level: "warn", message: brokenAgents });
  else if (agents?.includes(BLOCK_START) || opts.force)
    add(
      AGENTS_MD,
      agents,
      upsertAgentsBlock(
        agents,
        config.project_context,
        config.stack,
        config.project_context || opts.version ? (opts.version ?? generatorVersion()) : undefined,
      ),
    );
  const master = await readRepoFile(root, MASTER_PROMPT_FILE);
  if (master?.includes(MASTER_MARKER)) add(MASTER_PROMPT_FILE, master, renderMasterPrompt());

  const changelog = await readRepoFile(root, CHANGELOG_MD);
  if (changelog === null) add(CHANGELOG_MD, null, renderChangelogTemplate());

  let globalPlan: AntigravityGlobalSyncPlan | undefined;
  const wantGlobal = Boolean(opts.antigravityGlobal?.agents || opts.antigravityGlobal?.skills);
  const autoGlobal =
    !wantGlobal &&
    refresh &&
    opts.antigravityGlobal?.autoRefresh !== false &&
    platforms.includes("antigravity");
  if ((wantGlobal || autoGlobal) && platforms.includes("antigravity")) {
    const managedGlobal = autoGlobal
      ? await detectManagedAntigravityGlobal(opts.antigravityGlobal?.homeDir)
      : undefined;
    const syncAgents = wantGlobal
      ? Boolean(opts.antigravityGlobal?.agents)
      : Boolean(managedGlobal?.hasAgents);
    const syncSkills = wantGlobal
      ? Boolean(opts.antigravityGlobal?.skills)
      : Boolean(managedGlobal?.hasSkills);
    if (syncAgents || syncSkills) {
      globalPlan = await planAntigravityGlobalSync({
        homeDir: opts.antigravityGlobal?.homeDir,
        agents: syncAgents,
        skills: syncSkills,
        personas: opts.antigravityGlobal?.personas,
        pruneObsolete: opts.antigravityGlobal?.pruneObsolete,
        ...(autoGlobal ? { existingOnly: true } : {}),
      });
      for (const skipped of globalPlan.skipped) {
        findings.push({
          level: "warn",
          message: `${skipped.displayPath} bukan file yang dikelola Catenext; dilewati.`,
        });
      }
      if (globalPlan.edits.length > 0) {
        findings.push({
          level: "ok",
          message: autoGlobal
            ? `Antigravity global (pembaruan versi): ${globalPlan.edits.length} file direncanakan (workspace .agents/agents/ tetap dipertahankan).`
            : `Antigravity global sync (opt-in): ${globalPlan.edits.length} file direncanakan (workspace .agents/agents/ tetap dipertahankan).`,
        });
      }
    }
  }

  return {
    edits,
    findings,
    ...(globalPlan ? { global: globalPlan } : {}),
    ...(refresh ? { versionChanged: true } : {}),
  };
}

/** Remove only local adapter entries; keep project identity, state and skills by default. */
export async function planRemove(opts: {
  root: string;
  platforms?: readonly PlatformId[];
  all?: boolean;
  /** Non-fatal notices (e.g. a Claude settings file that cannot be edited). */
  onWarning?: (message: string) => void;
}): Promise<FileEdit[]> {
  const root = resolve(opts.root);
  const configBefore = await readRepoFile(root, CONFIG_PATH);
  const config = configBefore === null ? null : parseConfig(configBefore);
  const previous = config ? configuredPlatforms(config) : [];
  const selected = opts.platforms ?? (config ? previous : SUPPORTED_PLATFORMS);
  if (opts.platforms?.includes("windsurf")) throw new McpConfigError(WINDSURF_UNSUPPORTED);
  const remaining = previous.filter((platform) => !selected.includes(platform));
  const edits: FileEdit[] = [];
  const stateFile = stateFilePath(root, config ?? {});
  const add = (path: string, before: string | null, after: string | null) => {
    if (before !== after && resolve(root, path) !== stateFile) edits.push({ path, before, after });
  };
  for (const adapter of await selectedAdapters(root, selected)) {
    const before = await readRepoFile(root, adapter.path);
    if (before === null) continue;
    let text: string | null = before;
    // Each managed key is deleted on its own; an unmanaged same-name entry stays.
    for (const key of adapterServerKeys(adapter)) {
      if (text !== null && inspectMcp(text, adapter, key).managed) {
        text = changeMcp(text, adapter, null, key);
      }
    }
    text = pruneRetiredServers(text, adapter).text;
    add(adapter.path, before, text);
  }
  const warn = opts.onWarning ?? ((message: string) => console.warn(`! ${message}`));
  if (selected.includes("claude-code")) {
    const settings = await planClaudeSettingsRemoval(root);
    for (const message of settings.warnings) warn(message);
    for (const edit of settings.edits) add(edit.path, edit.before, edit.after);
  }
  if (configBefore !== null)
    add(CONFIG_PATH, configBefore, updateConfig(configBefore, { platforms: remaining }));
  if (!opts.platforms) {
    const agents = await readRepoFile(root, AGENTS_MD);
    const brokenAgents = brokenAgentsBlock(agents);
    if (brokenAgents) warn(brokenAgents);
    else if (agents?.includes(BLOCK_START)) add(AGENTS_MD, agents, removeAgentsBlock(agents));
  }
  const masterPrompt = await readRepoFile(root, MASTER_PROMPT_FILE);
  if (
    masterPrompt?.includes(MASTER_MARKER) &&
    (!opts.platforms || (previous.length > 0 && remaining.length === 0))
  ) {
    add(MASTER_PROMPT_FILE, masterPrompt, null);
  }
  const entryPlatforms = opts.platforms ? selected : SUPPORTED_PLATFORMS;
  for (const platform of entryPlatforms) {
    const path = PLATFORM_ENTRY_FILES[platform];
    if (!path) continue;
    // Deletes a generated pointer; from a user's own file only the Catenext text goes.
    const entry = await inspectEntryPointer(root, platform, path);
    if (entry.state === "broken" && entry.before?.includes("catenext:entry"))
      warn(entryPointerAdvice(path, entry));
    add(path, entry.before, entry.removed);
  }
  if (opts.platforms) {
    const remainingDirs = new Set(
      remaining.map((platform) => SUBAGENT_DIRS[platform]).filter((d): d is string => Boolean(d)),
    );
    const removable = selected.filter((platform) => {
      const dir = SUBAGENT_DIRS[platform];
      return dir && !remainingDirs.has(dir);
    });
    for (const path of await catenextSubagentFiles(root, removable)) {
      add(path, await readRepoFile(root, path), null);
    }
  } else {
    for (const path of await catenextSubagentFiles(root)) {
      add(path, await readRepoFile(root, path), null);
    }
  }
  if (opts.all) {
    const { skills, invalid } = await listSkills(root);
    for (const file of [
      ...skills.map(({ name }) => `${name}.md`),
      ...invalid.map(({ file }) => file),
    ]) {
      const path = join(SKILLS_DIR, file);
      add(path, await readRepoFile(root, path), null);
    }
  }
  return edits;
}

/** Apply edits atomically; returns the backup id of overwritten/deleted files (or null). */
export async function applyFileEdits(root: string, edits: FileEdit[]): Promise<string | null> {
  return (await applyRepoEdits(root, edits)).backup;
}

export function summarize(edits: FileEdit[]): string[] {
  return edits.map(({ path, before, after }) =>
    after === null
      ? `- dihapus  ${path}`
      : before === null
        ? `+ dibuat   ${path}`
        : `~ diubah   ${path}`,
  );
}
