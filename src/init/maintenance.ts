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
  type AntigravityGlobalSyncPlan,
  applyAntigravityGlobalEdits,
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
  removeAgentsBlock,
  upsertAgentsBlock,
} from "./agents-md.js";
import { assertFolderMapPersonas, readProjectPersonas } from "./answers.js";
import {
  claudeTrustReminder,
  planClaudeSettings,
  planClaudeSettingsRemoval,
} from "./claude-settings.js";
import { stripObsoleteConfigKeys, updateConfig } from "./config-file.js";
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
  type AntigravityGlobalSyncPlan,
  applyAntigravityGlobalEdits,
  planAntigravityGlobalClean,
  planAntigravityGlobalSync,
  summarizeAntigravityGlobalEdits,
};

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
}

export interface SyncPlan {
  edits: FileEdit[];
  findings: Finding[];
  /** Opt-in Antigravity global sync plan (present only when explicitly requested). */
  global?: AntigravityGlobalSyncPlan;
}

/** Plan repo-only maintenance (plus opt-in Antigravity global sync when explicitly requested); malformed files are never forcibly replaced. */
export async function planSync(opts: {
  root: string;
  platforms?: readonly PlatformId[];
  fix: boolean;
  force?: boolean;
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
    if (opts.fix || opts.force) {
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
    if (opts.fix) {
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
        if (needsFix && !opts.fix && !opts.force) {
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
        if (!opts.fix && !opts.force) {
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
    // Additive by default; stale namespace values are pruned only with --fix/--force.
    const settings = await planClaudeSettings(root, { prune: opts.fix || !!opts.force });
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
        config.project_context ? (opts.version ?? generatorVersion()) : undefined,
      ),
    );
  const master = await readRepoFile(root, MASTER_PROMPT_FILE);
  if (master?.includes(MASTER_MARKER)) add(MASTER_PROMPT_FILE, master, renderMasterPrompt());

  let globalPlan: AntigravityGlobalSyncPlan | undefined;
  const wantGlobal = Boolean(opts.antigravityGlobal?.agents || opts.antigravityGlobal?.skills);
  if (wantGlobal && platforms.includes("antigravity")) {
    globalPlan = await planAntigravityGlobalSync({
      homeDir: opts.antigravityGlobal?.homeDir,
      agents: Boolean(opts.antigravityGlobal?.agents),
      skills: Boolean(opts.antigravityGlobal?.skills),
      personas: opts.antigravityGlobal?.personas,
      pruneObsolete: opts.antigravityGlobal?.pruneObsolete,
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
        message: `Antigravity global sync (opt-in): ${globalPlan.edits.length} file direncanakan (workspace .agents/agents/ tetap dipertahankan).`,
      });
    }
  }

  return globalPlan ? { edits, findings, global: globalPlan } : { edits, findings };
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
