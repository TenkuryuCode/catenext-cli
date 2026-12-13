import { type CatenextConfig, CONFIG_SCHEMA_VERSION, type ProjectLayout } from "@catenext/shared";
import { isMap, isNode, parseDocument } from "yaml";
import { parseConfig } from "../core/config.js";

type ConfigFields = Pick<
  CatenextConfig,
  "project_id" | "project_name" | "repo_name" | "stack" | "platforms" | "project_context" | "verify"
> &
  Partial<Pick<CatenextConfig, "layout" | "mcp">>;

const OPTIONAL_CONFIG_SECTIONS: ReadonlyArray<{
  key: string;
  block: string;
}> = [
  {
    key: "layout",
    block: "# layout: polyrepo          # polyrepo | monorepo",
  },
  {
    key: "state_file",
    block: "# state_file: .catenext/catenext.sqlite  # optional: shared SQLite path (multi-repo)",
  },
  {
    key: "embeddings",
    block:
      "# embeddings:               # optional: hybrid semantic search (set GEMINI_API_KEY / OPENAI_API_KEY in env for cloud)\n" +
      "#   provider: ollama        # ollama | gemini | openai\n" +
      "#   model: nomic-embed-text # optional\n" +
      "#   dimensions: 768         # optional\n" +
      "#   endpoint: http://127.0.0.1:11434",
  },
  {
    key: "mcp",
    block:
      "# mcp:                      # optional: MCP tool profile, root strategy, and modules\n" +
      "#   profile: standard       # minimal | standard | full | code-intel\n" +
      "#   root_strategy: auto     # fixed | client_roots | auto\n" +
      "#   compact: auto           # auto | always | off\n" +
      "#   modules:                # optional: turn tool groups on or off\n" +
      "#     graph: true\n" +
      "#     docs: true\n" +
      "#     review: true\n" +
      "#     personas: true\n" +
      "#     skills: true",
  },
  {
    key: "overrides",
    block:
      "# overrides:                # optional: default alias, role, and extra rules\n" +
      "#   default_agent_alias: be\n" +
      "#   default_role: backend\n" +
      "#   extra_rules:\n" +
      '#     - "Always run tests before handoff."',
  },
];

/** Render `.catenext/config.yaml` baru. Isolasi dikelola host, jadi tidak ada blok `isolation`. */
export function renderNewConfig(fields: ConfigFields): string {
  const rendered = updateConfig(
    "# Catenext identity for this repo. Human-owned file: agents must not edit it.\n" +
      `schema_version: ${CONFIG_SCHEMA_VERSION}\n`,
    fields,
  );
  return ensureOptionalConfigComments(rendered);
}

/**
 * Tambahkan komentar opsi opsional yang belum aktif di `.catenext/config.yaml`.
 * Opsi yang sudah aktif atau sudah dikomentari tidak disentuh (idempoten).
 */
export function ensureOptionalConfigComments(source: string): string {
  const doc = parseDocument(source);
  const missing: string[] = [];
  for (const section of OPTIONAL_CONFIG_SECTIONS) {
    if (doc.has(section.key)) continue;
    const commentedPattern = new RegExp(`^\\s*#\\s*${section.key}:`, "m");
    if (commentedPattern.test(source)) continue;
    missing.push(section.block);
  }
  if (missing.length === 0) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const base = source.replace(/\r?\n$/, "");
  const appended = missing.join(eol).replace(/\n/g, eol);
  const out = `${base}${eol}${eol}# Advanced options (remove the leading # to enable):${eol}${appended}${eol}`;
  parseConfig(out);
  return out;
}

/** Perbarui hanya field yang diminta, sambil mempertahankan komentar YAML. */
export function updateConfig(source: string, changes: Partial<ConfigFields>): string {
  const doc = parseDocument(source);
  let changed = false;
  const update = (path: string[], value: unknown) => {
    const current: unknown = doc.getIn(path, true);
    if (JSON.stringify(isNode(current) ? current.toJSON() : current) === JSON.stringify(value))
      return;
    if (value === undefined) {
      if (doc.deleteIn(path)) changed = true;
      return;
    }
    if (isMap(current) && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const fields: Record<string, unknown> = { ...value };
      for (const key of new Set([...Object.keys(current.toJSON()), ...Object.keys(fields)])) {
        update([...path, key], Object.hasOwn(fields, key) ? fields[key] : undefined);
      }
      return;
    }
    const node = doc.createNode(value, { flow: Array.isArray(value) });
    if (isNode(current)) {
      node.comment = current.comment;
      node.commentBefore = current.commentBefore;
      node.spaceBefore = current.spaceBefore;
    }
    doc.setIn(path, node);
    changed = true;
  };
  for (const [key, value] of Object.entries(changes)) {
    if (value !== undefined) update([key], value);
  }
  if (doc.get("schema_version") !== CONFIG_SCHEMA_VERSION) {
    update(["schema_version"], CONFIG_SCHEMA_VERSION);
  }
  if (!changed) return source;
  const out = doc.toString();
  parseConfig(out);
  return source.includes("\r\n") ? out.replace(/\n/g, "\r\n") : out;
}

/** Config keys from pre-1.0 releases that 1.0.0 ignores (isolation and leases are host-managed). */
export const OBSOLETE_CONFIG_PATHS: ReadonlyArray<readonly string[]> = [
  ["isolation"],
  ["lease"],
  ["project_context", "isolation"],
  ["mcp", "modules", "worktree"],
];

/**
 * Remove obsolete pre-1.0 keys while keeping comments and every other value.
 * Returns the source unchanged (same string) when nothing is obsolete.
 */
export function stripObsoleteConfigKeys(source: string): { source: string; removed: string[] } {
  const doc = parseDocument(source);
  const removed: string[] = [];
  for (const path of OBSOLETE_CONFIG_PATHS) {
    if (doc.hasIn(path) && doc.deleteIn(path)) removed.push(path.join("."));
  }
  if (removed.length === 0) return { source, removed };
  const out = doc.toString();
  parseConfig(out);
  return { source: source.includes("\r\n") ? out.replace(/\n/g, "\r\n") : out, removed };
}

/**
 * Terapkan pilihan layout (`monorepo` | `polyrepo`) dan `folder_map` (jika `project_context`
 * sudah ada) ke isi `.catenext/config.yaml` sambil menjaga komentar dan opsi lain.
 */
export function applyLayoutToConfig(
  source: string,
  layout: ProjectLayout,
  folderMap?: Array<{ glob: string; persona: string }>,
): string {
  const parsed = parseConfig(source);
  const changes: Partial<ConfigFields> = { layout };
  if (folderMap !== undefined && parsed.project_context) {
    changes.project_context = {
      ...parsed.project_context,
      folder_map: folderMap,
    };
  }
  return ensureOptionalConfigComments(updateConfig(source, changes));
}
