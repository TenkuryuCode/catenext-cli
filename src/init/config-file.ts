import { type CatenextConfig, CONFIG_SCHEMA_VERSION } from "@catenext/shared";
import { isNode, parseDocument } from "yaml";
import { parseConfig } from "../core/config.js";

type ConfigFields = Pick<
  CatenextConfig,
  "project_id" | "project_name" | "repo_name" | "stack" | "platforms"
>;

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
    block: "# state_file: .catenext/catenext.sqlite  # opsional: path SQLite bersama (multi-repo)",
  },
  {
    key: "embeddings",
    block:
      "# embeddings:               # opsional: pencarian semantik hibrida (set GEMINI_API_KEY / OPENAI_API_KEY di env bila cloud)\n" +
      "#   provider: ollama        # ollama | gemini | openai\n" +
      "#   model: nomic-embed-text # opsional\n" +
      "#   dimensions: 768         # opsional\n" +
      "#   endpoint: http://127.0.0.1:11434",
  },
  {
    key: "overrides",
    block:
      "# overrides:                # opsional: default alias, role, dan aturan tambahan\n" +
      "#   default_agent_alias: be\n" +
      "#   default_role: backend\n" +
      "#   extra_rules:\n" +
      '#     - "Always run tests before handoff."',
  },
];

export function renderNewConfig(fields: ConfigFields): string {
  const rendered = updateConfig(
    "# Identitas repo ini di Catenext. File milik manusia: agen tidak boleh mengubahnya.\n" +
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
  const out = `${base}${eol}${eol}# Opsi lanjutan (hapus tanda # untuk mengaktifkan):${eol}${appended}${eol}`;
  parseConfig(out);
  return out;
}

/** Perbarui hanya field yang diminta, sambil mempertahankan komentar YAML. */
export function updateConfig(source: string, changes: Partial<ConfigFields>): string {
  const doc = parseDocument(source);
  let changed = false;
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    const current: unknown = doc.get(key, true);
    if (JSON.stringify(isNode(current) ? current.toJSON() : current) === JSON.stringify(value)) {
      continue;
    }
    const node = doc.createNode(value, { flow: Array.isArray(value) });
    if (isNode(current)) {
      node.comment = current.comment;
      node.commentBefore = current.commentBefore;
      node.spaceBefore = current.spaceBefore;
    }
    doc.set(key, node);
    changed = true;
  }
  if (!changed) return source;
  const out = doc.toString();
  parseConfig(out);
  return source.includes("\r\n") ? out.replace(/\n/g, "\r\n") : out;
}
