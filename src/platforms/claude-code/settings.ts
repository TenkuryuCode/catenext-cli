import type { Stats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isMissingFile } from "../../core/config.js";
import type { FileEdit } from "../../init/repo-files.js";
import {
  ClaudeSettingsError,
  type ClaudeSettingsFile,
  MANAGED_LISTS,
  readTree,
  SETTINGS_PATHS,
  type SettingsTree,
} from "./settings-jsonc.js";
import {
  claudeSettingsConflicts,
  describeListEntry,
  editClaudeSettings,
  listStatus,
  removeClaudeSettings,
} from "./settings-plan.js";

/** Read a settings file; symlinks (lstat, any segment) and non-regular files abort. */
async function readSettingsSource(root: string, path: string): Promise<string | null> {
  let current = resolve(root);
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    let stat: Stats;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
    const last = index === segments.length - 1;
    if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) {
      throw new ClaudeSettingsError(
        `${path}: symlink atau bukan file biasa (tidak diikuti). File tidak disentuh.`,
      );
    }
  }
  return readFile(current, "utf8");
}

interface LoadedFile {
  file: ClaudeSettingsFile;
  path: string;
  source: string | null;
  tree: SettingsTree;
}

async function loadAll(root: string) {
  const loaded: LoadedFile[] = [];
  const warnings: string[] = [];
  for (const file of ["local", "shared"] as const) {
    const path = SETTINGS_PATHS[file];
    try {
      const source = await readSettingsSource(root, path);
      loaded.push({ file, path, source, tree: readTree(source ?? "", path) });
    } catch (error) {
      if (!(error instanceof ClaudeSettingsError)) throw error;
      warnings.push(error.message);
    }
  }
  const trees = Object.fromEntries(loaded.map(({ file, tree }) => [file, tree]));
  warnings.push(...claudeSettingsConflicts(trees));
  return { loaded, warnings };
}

export interface ClaudeSettingsEdit extends FileEdit {
  after: string;
}

export interface ClaudeSettingsPlan {
  edits: ClaudeSettingsEdit[];
  added: string[];
  /** `<path>: <key> <value>` pruned (prune mode). */
  pruned: string[];
  /** `<path>: <key> <value>` left in place; `init` / `sync --fix` prunes them. */
  stale: string[];
  /** Aborted files and conflicts (warn only). */
  warnings: string[];
}

/** Plan both settings files for Claude Code; `prune` on `init` and `sync --fix` only. */
export async function planClaudeSettings(
  root: string,
  opts: { prune: boolean },
): Promise<ClaudeSettingsPlan> {
  const { loaded, warnings } = await loadAll(root);
  const plan: ClaudeSettingsPlan = { edits: [], added: [], pruned: [], stale: [], warnings };
  for (const { file, path, source } of loaded) {
    const result = editClaudeSettings(source, file, opts);
    const prefix = (items: string[]) => items.map((item) => `${path}: ${item}`);
    plan.added.push(...prefix(result.added));
    plan.pruned.push(...prefix(result.pruned));
    plan.stale.push(...prefix(result.stale));
    if (result.after !== null && result.after !== source) {
      plan.edits.push({ path, before: source, after: result.after });
    }
  }
  return plan;
}

/** Plan removal of managed values from both files (`catenext remove`). */
export async function planClaudeSettingsRemoval(
  root: string,
): Promise<{ edits: FileEdit[]; warnings: string[] }> {
  const edits: FileEdit[] = [];
  const warnings: string[] = [];
  for (const file of ["local", "shared"] as const) {
    const path = SETTINGS_PATHS[file];
    try {
      const source = await readSettingsSource(root, path);
      const after = removeClaudeSettings(source, file);
      if (after !== source) edits.push({ path, before: source, after });
    } catch (error) {
      if (!(error instanceof ClaudeSettingsError)) throw error;
      warnings.push(error.message);
    }
  }
  return { edits, warnings };
}

export interface ClaudeSettingsFileStatus {
  path: string;
  exists: boolean;
  /** Set when the file is unusable (symlink, malformed, wrong types); nothing else is checked. */
  error?: string;
  /** `<key> <value>` desired but absent. */
  missing: string[];
  /** `<key> <value>` in the managed namespace but not desired (fixKey `sync-fix`). */
  stale: string[];
}

/** Read-only status for verify/doctor; never writes and never reads home config. */
export async function inspectClaudeSettings(
  root: string,
): Promise<{ files: ClaudeSettingsFileStatus[]; conflicts: string[] }> {
  const files: ClaudeSettingsFileStatus[] = [];
  const trees: Partial<Record<ClaudeSettingsFile, SettingsTree>> = {};
  for (const file of ["local", "shared"] as const) {
    const path = SETTINGS_PATHS[file];
    try {
      const source = await readSettingsSource(root, path);
      const tree = readTree(source ?? "", path);
      trees[file] = tree;
      const status: ClaudeSettingsFileStatus = {
        path,
        exists: source !== null,
        missing: [],
        stale: [],
      };
      for (const spec of MANAGED_LISTS[file]) {
        const { missing, stale } = listStatus(spec, tree.lists[spec.id].values);
        status.missing.push(...missing.map((value) => describeListEntry(spec.id, value)));
        status.stale.push(...stale.map((value) => describeListEntry(spec.id, value)));
      }
      files.push(status);
    } catch (error) {
      if (!(error instanceof ClaudeSettingsError)) throw error;
      files.push({ path, exists: true, error: error.message, missing: [], stale: [] });
    }
  }
  return { files, conflicts: claudeSettingsConflicts(trees) };
}
