import {
  type CatenextConfig,
  CONFIG_SCHEMA_VERSION,
  DEFAULT_ISOLATION_MAX_PARALLEL,
  DEFAULT_ISOLATION_MAX_WORKTREES,
  type IsolationMode,
  type ProjectLayout,
} from "@catenext/shared";
import { isMap, isNode, parseDocument } from "yaml";
import { parseConfig } from "../core/config.js";

export const FRESH_INIT_ISOLATION_MODE = "inplace" satisfies IsolationMode;

type ConfigFields = Pick<
  CatenextConfig,
  "project_id" | "project_name" | "repo_name" | "stack" | "platforms" | "project_context" | "verify"
> &
  Partial<Pick<CatenextConfig, "layout" | "mcp">>;

type IsolationConfigInput = {
  mode: IsolationMode;
  max_worktrees?: number;
  max_parallel?: number;
  epic_branch?: boolean;
};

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
    key: "mcp",
    block:
      "# mcp:                      # opsional: profil tool MCP, root strategy, modul, dan filter\n" +
      "#   profile: standard       # minimal | standard | full | code-intel\n" +
      "#   root_strategy: auto     # fixed | client_roots | auto\n" +
      "#   compact: auto           # auto | always | off\n" +
      "#   modules:                # opsional: matikan/nyalakan grup tool tertentu\n" +
      "#     graph: true\n" +
      "#     docs: true\n" +
      "#     review: true\n" +
      "#     worktree: true\n" +
      "#     personas: true\n" +
      "#     skills: true",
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

function readRawIsolation(source: string): Partial<IsolationConfigInput> | undefined {
  const doc = parseDocument(source);
  const raw = doc.get("isolation", true);
  if (!isMap(raw)) return undefined;
  const obj = raw.toJSON();
  return obj && typeof obj === "object" ? (obj as Partial<IsolationConfigInput>) : undefined;
}

function normalizeIsolationForConfig(input: IsolationConfigInput): IsolationConfigInput {
  if (input.mode === "inplace") {
    return {
      mode: "inplace",
      ...(input.max_worktrees !== undefined &&
      input.max_worktrees !== DEFAULT_ISOLATION_MAX_WORKTREES
        ? { max_worktrees: input.max_worktrees }
        : {}),
      max_parallel: input.max_parallel ?? DEFAULT_ISOLATION_MAX_PARALLEL,
      epic_branch: input.epic_branch ?? true,
    };
  }
  return {
    mode: input.mode,
    max_worktrees: input.max_worktrees ?? DEFAULT_ISOLATION_MAX_WORKTREES,
  };
}

/**
 * Resolve `isolation` for `init --reconfigure isolation` without clobbering existing
 * `max_parallel`, `epic_branch`, or `max_worktrees` with schema defaults when omitted in
 * `init-answers.yaml`, and only writing `max_parallel`/`epic_branch` for `inplace` mode.
 */
export function resolveReconfigureIsolation(
  configBefore: string,
  incoming: IsolationConfigInput,
): IsolationConfigInput {
  const existing = readRawIsolation(configBefore);
  const maxWorktrees =
    existing?.max_worktrees !== undefined &&
    incoming.max_worktrees === DEFAULT_ISOLATION_MAX_WORKTREES
      ? existing.max_worktrees
      : incoming.max_worktrees;
  if (incoming.mode === "inplace") {
    const maxParallel =
      existing?.max_parallel !== undefined &&
      incoming.max_parallel === DEFAULT_ISOLATION_MAX_PARALLEL
        ? existing.max_parallel
        : (incoming.max_parallel ?? DEFAULT_ISOLATION_MAX_PARALLEL);
    const epicBranch =
      existing?.epic_branch !== undefined && incoming.epic_branch === true
        ? existing.epic_branch
        : (incoming.epic_branch ?? true);
    return {
      mode: "inplace",
      ...(existing?.max_worktrees !== undefined
        ? { max_worktrees: maxWorktrees }
        : incoming.max_worktrees !== undefined &&
            incoming.max_worktrees !== DEFAULT_ISOLATION_MAX_WORKTREES
          ? { max_worktrees: incoming.max_worktrees }
          : {}),
      max_parallel: maxParallel,
      epic_branch: epicBranch,
    };
  }
  return {
    mode: incoming.mode,
    max_worktrees: maxWorktrees ?? DEFAULT_ISOLATION_MAX_WORKTREES,
  };
}

/** Render `.catenext/config.yaml` baru; mendukung mode isolasi `epic`, `task`, dan `inplace`. */
export function renderNewConfig(
  fields: ConfigFields,
  isolationMode: IsolationMode = FRESH_INIT_ISOLATION_MODE,
  isolation?: CatenextConfig["isolation"],
): string {
  const rendered = updateConfig(
    "# Identitas repo ini di Catenext. File milik manusia: agen tidak boleh mengubahnya.\n" +
      `schema_version: ${CONFIG_SCHEMA_VERSION}\n`,
    {
      ...fields,
      isolation: isolation
        ? normalizeIsolationForConfig(isolation)
        : isolationMode === "inplace"
          ? {
              mode: "inplace",
              max_parallel: DEFAULT_ISOLATION_MAX_PARALLEL,
              epic_branch: true,
            }
          : {
              mode: isolationMode,
              max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES,
            },
    },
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
export function updateConfig(
  source: string,
  changes: Partial<ConfigFields> & { isolation?: IsolationConfigInput },
): string {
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
  const changes: Partial<ConfigFields> & { isolation?: IsolationConfigInput } = { layout };
  if (folderMap !== undefined && parsed.project_context) {
    changes.project_context = {
      ...parsed.project_context,
      folder_map: folderMap,
    };
  }
  return ensureOptionalConfigComments(updateConfig(source, changes));
}
