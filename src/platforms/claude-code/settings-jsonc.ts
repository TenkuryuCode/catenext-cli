import { resolve } from "node:path";
import { applyEdits, type Node, type ParseError, parseTree } from "jsonc-parser";
import {
  appendMembers,
  depthOf,
  eraseMember,
  formatJsonc,
  isPlainInline,
  keyOf,
  renderProperty,
} from "../shared/jsonc-utils.js";
import {
  CLAUDE_ALLOW_RULES,
  CLAUDE_ASK_RULES,
  CLAUDE_DENY_RULES,
  CLAUDE_DENY_RULES_RETIRED,
  CLAUDE_ENABLED_SERVERS,
  CLAUDE_SHARED_ASK_RULES,
  isManagedAskRule,
  isManagedPermissionRule,
  isManagedServerName,
  isManagedSharedAskRule,
} from "./rules.js";

export const CLAUDE_LOCAL_SETTINGS = ".claude/settings.local.json";
export const CLAUDE_SHARED_SETTINGS = ".claude/settings.json";
export const CLAUDE_SETTINGS_PATHS: readonly string[] = [
  CLAUDE_LOCAL_SETTINGS,
  CLAUDE_SHARED_SETTINGS,
];

export type ClaudeSettingsFile = "local" | "shared";

export const SETTINGS_PATHS: Record<ClaudeSettingsFile, string> = {
  local: CLAUDE_LOCAL_SETTINGS,
  shared: CLAUDE_SHARED_SETTINGS,
};

/** A settings file Catenext refuses to edit; the file is left untouched (callers warn). */
export class ClaudeSettingsError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ClaudeSettingsError";
  }
}

export function isClaudeSettingsPath(path: string): boolean {
  return CLAUDE_SETTINGS_PATHS.includes(path);
}

/** Printed whenever Claude settings are written or pending (local servers need trust). */
export function claudeTrustReminder(root: string): string {
  return `Claude Code: jalankan \`claude\` sekali di ${resolve(root)} lalu terima workspace trust (enabledMcpjsonServers di ${CLAUDE_LOCAL_SETTINGS} baru berlaku setelah trust). Desktop: buka folder ini lalu terima trust.`;
}

export type ListId = "enabledMcpjsonServers" | "disabledMcpjsonServers" | "allow" | "ask" | "deny";
export const ROOT_LISTS = ["enabledMcpjsonServers", "disabledMcpjsonServers"] as const;
export const PERMISSION_LISTS = ["allow", "ask", "deny"] as const;

export interface ManagedList {
  id: ListId;
  desired: readonly string[];
  managed: (value: string) => boolean;
}

export const DENY_MANAGED = new Set([...CLAUDE_DENY_RULES, ...CLAUDE_DENY_RULES_RETIRED]);

export const MANAGED_LISTS: Record<ClaudeSettingsFile, readonly ManagedList[]> = {
  local: [
    { id: "enabledMcpjsonServers", desired: CLAUDE_ENABLED_SERVERS, managed: isManagedServerName },
    { id: "allow", desired: CLAUDE_ALLOW_RULES, managed: isManagedPermissionRule },
    { id: "ask", desired: CLAUDE_ASK_RULES, managed: isManagedAskRule },
  ],
  shared: [
    { id: "deny", desired: CLAUDE_DENY_RULES, managed: (value) => DENY_MANAGED.has(value) },
    { id: "ask", desired: CLAUDE_SHARED_ASK_RULES, managed: isManagedSharedAskRule },
  ],
};

export const listLabel = (id: ListId): string =>
  (PERMISSION_LISTS as readonly string[]).includes(id) ? `permissions.${id}` : id;

export interface ListNode {
  prop?: Node;
  value?: Node;
  values: string[];
}

export interface SettingsTree {
  doc?: Node;
  permissions?: Node;
  lists: Record<ListId, ListNode>;
}

function single(parent: Node | undefined, key: string, path: string, name: string) {
  const props = parent?.children?.filter((node) => keyOf(node) === key) ?? [];
  if (props.length > 1) {
    throw new ClaudeSettingsError(
      `${path}: kunci ${name} ganda. Perbaiki manual; file tidak disentuh.`,
    );
  }
  return props[0];
}

function readList(parent: Node | undefined, id: ListId, path: string): ListNode {
  const prop = single(parent, id, path, listLabel(id));
  const value = prop?.children?.[1];
  if (!prop || !value) return { values: [] };
  if (value.type !== "array" || value.children?.some((item) => item.type !== "string")) {
    throw new ClaudeSettingsError(
      `${path}: ${listLabel(id)} harus array string. Perbaiki manual; file tidak disentuh.`,
    );
  }
  return { prop, value, values: (value.children ?? []).map((item) => item.value as string) };
}

/** Validate a settings source; throws ClaudeSettingsError on anything Catenext must not edit. */
export function readTree(source: string, path: string): SettingsTree {
  const errors: ParseError[] = [];
  const doc = parseTree(source, errors, { allowTrailingComma: true, allowEmptyContent: true });
  if (errors.length || (doc && doc.type !== "object")) {
    throw new ClaudeSettingsError(
      `${path} bukan objek JSON/JSONC yang valid. Perbaiki manual; file tidak disentuh.`,
    );
  }
  const permissionsProp = single(doc, "permissions", path, "permissions");
  const permissions = permissionsProp?.children?.[1];
  if (permissions && permissions.type !== "object") {
    throw new ClaudeSettingsError(
      `${path}: permissions harus objek. Perbaiki manual; file tidak disentuh.`,
    );
  }
  const lists = {} as Record<ListId, ListNode>;
  for (const id of ROOT_LISTS) lists[id] = readList(doc, id, path);
  for (const id of PERMISSION_LISTS) lists[id] = readList(permissions, id, path);
  return { doc, permissions, lists };
}

import { collapseTail } from "../shared/jsonc-utils.js";

/**
 * Remove every value failing `keep`, then append `append` (canonical order). Missing containers
 * are created; nothing is created for an empty `append`.
 */
export function rewriteList(
  source: string,
  path: string,
  id: ListId,
  keep: (value: string) => boolean,
  append: readonly string[],
): string {
  let text = source;
  let tree = readTree(text, path);
  let erased = false;
  for (;;) {
    const list = tree.lists[id].value;
    const victim = list?.children?.find((item) => !keep(item.value as string));
    if (!list || !victim) break;
    text = eraseMember(text, list, victim);
    tree = readTree(text, path);
    erased = true;
  }
  const list = tree.lists[id].value;
  if (append.length === 0) {
    if (!erased || !list) return text;
    if ((list.children?.length ?? 0) === 0) {
      // Everything in the list was Catenext-managed: drop the now-empty property too.
      const prop = tree.lists[id].prop;
      const parent = prop?.parent;
      if (prop && parent) return eraseMember(text, parent, prop);
    }
    return collapseTail(text, list);
  }
  if (list && isPlainInline(text, list)) {
    // `["a"]` + append -> one value per line (no comments inside to lose).
    const { eol, indent } = formatJsonc(text);
    const values = [...tree.lists[id].values, ...append];
    const rendered = JSON.stringify(values, null, indent).replace(
      /\n/g,
      `${eol}${indent.repeat(depthOf(list))}`,
    );
    return applyEdits(text, [{ offset: list.offset, length: list.length, content: rendered }]);
  }
  if (list)
    return appendMembers(
      text,
      list,
      append.map((value) => JSON.stringify(value)),
    );
  const isPermission = (PERMISSION_LISTS as readonly string[]).includes(id);
  if (isPermission && tree.permissions) {
    return appendMembers(text, tree.permissions, [renderProperty(text, id, append)]);
  }
  if (!tree.doc) throw new ClaudeSettingsError(`${path}: objek root hilang.`);
  const property = isPermission
    ? renderProperty(text, "permissions", { [id]: append })
    : renderProperty(text, id, append);
  return appendMembers(text, tree.doc, [property]);
}

export function eraseProperty(
  source: string,
  path: string,
  pick: (tree: SettingsTree) => Node | undefined,
) {
  const tree = readTree(source, path);
  const prop = pick(tree);
  const parent = prop?.parent;
  return prop && parent ? eraseMember(source, parent, prop) : source;
}
