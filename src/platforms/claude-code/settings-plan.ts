import { getNodeValue, type Node } from "jsonc-parser";
import { keyOf } from "../shared/jsonc-utils.js";
import { CLAUDE_ALLOW_RULES, CLAUDE_ENABLED_SERVERS, isManagedPermissionRule } from "./rules.js";
import {
  CLAUDE_LOCAL_SETTINGS,
  type ClaudeSettingsFile,
  DENY_MANAGED,
  eraseProperty,
  type ListId,
  listLabel,
  MANAGED_LISTS,
  type ManagedList,
  PERMISSION_LISTS,
  readTree,
  rewriteList,
  SETTINGS_PATHS,
  type SettingsTree,
} from "./settings-jsonc.js";

export interface SettingsEditResult {
  /** New text (unchanged source when nothing to do). */
  after: string | null;
  /** `<key> <value>` descriptions. */
  added: string[];
  /** Namespace values removed because `prune` was set. */
  pruned: string[];
  /** Namespace values left in place because `prune` was not set (fixable). */
  stale: string[];
}

export const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
export const describeListEntry = (id: ListId, value: string) => `${listLabel(id)} ${value}`;

export function listStatus(spec: ManagedList, present: readonly string[]) {
  const desired = new Set(spec.desired);
  return {
    missing: spec.desired.filter((value) => !present.includes(value)),
    stale: unique(present.filter((value) => spec.managed(value) && !desired.has(value))),
    complete: spec.desired.every((value) => present.filter((item) => item === value).length === 1),
  };
}

/**
 * Plan the managed lists of one settings file. Idempotent set compare: a list is rewritten only
 * when a desired value is missing/duplicated, or stale values exist and `prune` is set.
 * Rewrites remove managed values and append the canonical list; user values keep position.
 */
export function editClaudeSettings(
  source: string | null,
  file: ClaudeSettingsFile,
  opts: { prune: boolean },
): SettingsEditResult {
  const path = SETTINGS_PATHS[file];
  const specs = MANAGED_LISTS[file];
  const result: SettingsEditResult = { after: source, added: [], pruned: [], stale: [] };
  let text = source ?? "";
  if (!readTree(text, path).doc) {
    const value: Record<string, unknown> = {};
    const permissions: Record<string, readonly string[]> = {};
    for (const spec of specs) {
      if (!spec.desired.length) continue;
      if ((PERMISSION_LISTS as readonly string[]).includes(spec.id))
        permissions[spec.id] = spec.desired;
      else value[spec.id] = spec.desired;
      result.added.push(...spec.desired.map((item) => describeListEntry(spec.id, item)));
    }
    if (Object.keys(permissions).length) value.permissions = permissions;
    result.after = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${JSON.stringify(value, null, 2)}\n`;
    return result;
  }
  for (const spec of specs) {
    const present = readTree(text, path).lists[spec.id].values;
    const status = listStatus(spec, present);
    (opts.prune ? result.pruned : result.stale).push(
      ...status.stale.map((value) => describeListEntry(spec.id, value)),
    );
    if (status.complete && (!opts.prune || status.stale.length === 0)) continue;
    result.added.push(...status.missing.map((value) => describeListEntry(spec.id, value)));
    const desired = new Set(spec.desired);
    const keep = opts.prune
      ? (value: string) => !spec.managed(value)
      : (value: string) => !desired.has(value);
    text = rewriteList(text, path, spec.id, keep, spec.desired);
  }
  result.after = text;
  return result;
}

/** Drop managed values; emptied lists/`permissions` go too; the file only if `{}` remains. */
export function removeClaudeSettings(
  source: string | null,
  file: ClaudeSettingsFile,
): string | null {
  if (source === null) return null;
  const path = SETTINGS_PATHS[file];
  let text = source;
  const before = readTree(text, path);
  if (!before.doc) return source;
  for (const spec of MANAGED_LISTS[file]) {
    if (!readTree(text, path).lists[spec.id].values.some(spec.managed)) continue;
    text = rewriteList(text, path, spec.id, (value) => !spec.managed(value), []);
    if (!readTree(text, path).lists[spec.id].value?.children?.length) {
      text = eraseProperty(text, path, (tree) => tree.lists[spec.id].prop);
    }
  }
  if (text === source) return source;
  const after = readTree(text, path);
  if (before.permissions?.children?.length && !after.permissions?.children?.length) {
    text = eraseProperty(text, path, (tree) =>
      tree.doc?.children?.find((node) => keyOf(node) === "permissions"),
    );
  }
  const value = getNodeValue(readTree(text, path).doc as Node) as Record<string, unknown>;
  return Object.keys(value).length === 0 ? null : text;
}

/** Deny rule `deny` blocks tool rule `rule` (exact, `prefix*`, or server-wide `mcp__<server>`). */
export function denyBlocks(deny: string, rule: string): boolean {
  if (deny === rule) return true;
  if (deny.endsWith("*")) return rule.startsWith(deny.slice(0, -1));
  return /^mcp__[a-z0-9-]+$/.test(deny) && rule.startsWith(`${deny}__`);
}

/** Warn-only conflicts across both files (user values Catenext never rewrites). */
export function claudeSettingsConflicts(
  trees: Partial<Record<ClaudeSettingsFile, SettingsTree>>,
): string[] {
  const warnings: string[] = [];
  for (const file of ["local", "shared"] as const) {
    const tree = trees[file];
    if (!tree) continue;
    const path = SETTINGS_PATHS[file];
    for (const deny of unique(tree.lists.deny.values)) {
      if (file === "shared" && DENY_MANAGED.has(deny)) continue;
      const blocked = CLAUDE_ALLOW_RULES.filter((rule) => denyBlocks(deny, rule));
      if (blocked.length) {
        warnings.push(
          `${path}: permissions.deny "${deny}" memblokir ${blocked.length} izin allow Catenext (mis. ${blocked[0]}). Tidak diubah; hapus manual bila tidak disengaja.`,
        );
      }
    }
    for (const server of unique(tree.lists.disabledMcpjsonServers.values)) {
      if (CLAUDE_ENABLED_SERVERS.includes(server)) {
        warnings.push(
          `${path}: disabledMcpjsonServers berisi "${server}"; server Catenext itu tetap nonaktif. Tidak diubah; hapus manual bila tidak disengaja.`,
        );
      }
    }
    if (file === "shared") {
      const shared = unique(tree.lists.allow.values.filter(isManagedPermissionRule));
      if (shared.length) {
        warnings.push(
          `${path}: permissions.allow berisi ${shared.length} aturan mcp__catenext* (mis. ${shared[0]}); Catenext mengelolanya di ${CLAUDE_LOCAL_SETTINGS}. Tidak diubah.`,
        );
      }
    }
  }
  return warnings;
}
