import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type CatenextConfig,
  type InitAnswers,
  InitAnswersSchema,
  PROJECT_CONTEXT_SECRET,
  type ProjectContext,
  ProjectContextSchema,
} from "@catenext/shared";
import { parseDocument, stringify } from "yaml";
import { z } from "zod";
import { ConfigError, stateFilePath } from "../core/config.js";
import { scrubText, scrubUrlCredentials } from "../core/scrubber.js";
import { openDatabaseAt } from "../db/open.js";
import { readSqliteSnapshot } from "../diagnostics/sqlite-read.js";
import { inspectContextInputs } from "./detect-project.js";
import { DEFAULT_PERSONAS, personasForSeed } from "./seed.js";

export const RECONFIGURE_SLICES = [
  "commands",
  "folder_map",
  "isolation",
  "platforms",
  "personas",
  "conventions",
  "locale",
  "work_style",
] as const;
export type ReconfigureSlice = (typeof RECONFIGURE_SLICES)[number];
const MAX_ANSWERS_BYTES = 96 * 1024;
const CREDENTIAL_PATH_RE =
  /(?:^|[/\\])(?:\.env[^/\\]*|credentials[^/\\]*|secrets[^/\\]*|id_[^/\\]*)(?:[/\\]|$)/i;

export const PROJECT_REQUIREMENTS_SCHEMA_VERSION = 1;
export const PROJECT_REQUIREMENTS_PATH = ".catenext/project-requirements.yaml";

export const ProjectTargetSchema = z.enum(["web", "api", "extension", "apk"]);
export type ProjectTarget = z.infer<typeof ProjectTargetSchema>;
export const ProjectExperienceSchema = z.enum(["beginner", "intermediate", "experienced"]);
export type ProjectExperience = z.infer<typeof ProjectExperienceSchema>;
export const ProjectTeamSizeSchema = z.enum(["solo", "small", "medium", "large"]);
export type ProjectTeamSize = z.infer<typeof ProjectTeamSizeSchema>;
export const ProjectDeployTargetSchema = z.enum([
  "undecided",
  "vercel",
  "cloudflare",
  "docker",
  "vps",
  "store",
]);
export type ProjectDeployTarget = z.infer<typeof ProjectDeployTargetSchema>;

export const ProjectRequirementsSchema = z.strictObject({
  schema_version: z.literal(PROJECT_REQUIREMENTS_SCHEMA_VERSION),
  targets: z
    .array(ProjectTargetSchema)
    .min(1)
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length, { message: "targets must be unique" }),
  experience: ProjectExperienceSchema,
  team_size: ProjectTeamSizeSchema,
  needs: z.strictObject({
    seo: z.boolean(),
    offline: z.boolean(),
  }),
  deploy: ProjectDeployTargetSchema,
  confirmed: z.boolean(),
});
export type ProjectRequirements = z.infer<typeof ProjectRequirementsSchema>;

export const DEFAULT_PROJECT_REQUIREMENTS: ProjectRequirements = {
  schema_version: PROJECT_REQUIREMENTS_SCHEMA_VERSION,
  targets: ["web"],
  experience: "intermediate",
  team_size: "solo",
  needs: { seo: false, offline: false },
  deploy: "undecided",
  confirmed: true,
};

async function readStrictYamlFile(file: string, invalidMessage: string): Promise<unknown> {
  try {
    const path = resolve(file);
    if (!/\.ya?ml$/i.test(path) || CREDENTIAL_PATH_RE.test(path)) {
      throw new Error();
    }
    const parentCanonical = await realpath(dirname(path));
    const canonical = await realpath(path);
    if (canonical !== resolve(parentCanonical, basename(path))) throw new Error();
    if (CREDENTIAL_PATH_RE.test(canonical)) throw new Error();
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_ANSWERS_BYTES)
      throw new Error();
    const handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev)
        throw new Error();
      const bytes = Buffer.alloc(MAX_ANSWERS_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const result = await handle.read(bytes, size, bytes.length - size, size);
        if (!result.bytesRead) break;
        size += result.bytesRead;
      }
      if (size > MAX_ANSWERS_BYTES) throw new Error();
      const doc = parseDocument(bytes.toString("utf8", 0, size), {
        schema: "core",
        strict: true,
        uniqueKeys: true,
      });
      if (doc.errors.length || doc.warnings.length) throw new Error();
      return doc.toJS({ maxAliasCount: 0 });
    } finally {
      await handle.close();
    }
  } catch {
    throw new ConfigError(invalidMessage);
  }
}

function assertScrubbedData(data: unknown): void {
  const serialized = JSON.stringify(data);
  if (scrubText(serialized) !== serialized || scrubUrlCredentials(serialized) !== serialized) {
    throw new ConfigError(PROJECT_CONTEXT_SECRET);
  }
}

export async function readInitAnswers(file: string): Promise<InitAnswers> {
  const raw = await readStrictYamlFile(
    file,
    "Jawaban init tidak valid: perlu file YAML yang terbaca, berukuran wajar, dan tanpa alias.",
  );
  const result = InitAnswersSchema.safeParse(raw);
  if (!result.success) {
    const secret = result.error.issues.some((issue) => issue.message === PROJECT_CONTEXT_SECRET);
    throw new ConfigError(
      secret ? PROJECT_CONTEXT_SECRET : "Jawaban init tidak valid: perlu format InitAnswers v1.",
    );
  }
  assertScrubbedData(result.data);
  return result.data;
}

export async function readProjectRequirements(file: string): Promise<ProjectRequirements> {
  const raw = await readStrictYamlFile(
    file,
    "Jawaban kebutuhan proyek tidak valid: perlu file YAML yang terbaca, berukuran wajar, dan tanpa alias.",
  );
  const result = ProjectRequirementsSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      "Jawaban kebutuhan proyek tidak valid: perlu format ProjectRequirements v1.",
    );
  }
  assertScrubbedData(result.data);
  return result.data;
}

export function serializeProjectRequirements(answers: ProjectRequirements): string {
  const parsed = ProjectRequirementsSchema.parse(answers);
  assertScrubbedData(parsed);
  return stringify(parsed, { aliasDuplicateObjects: false });
}

export async function writeProjectRequirements(
  root: string,
  answers: ProjectRequirements,
  relativePath = PROJECT_REQUIREMENTS_PATH,
): Promise<string> {
  const rootCanonical = await realpath(resolve(root));
  const target = resolve(rootCanonical, relativePath);
  const rel = relative(rootCanonical, target);
  if (
    !rel ||
    rel.startsWith("..") ||
    isAbsolute(rel) ||
    !/\.ya?ml$/i.test(target) ||
    CREDENTIAL_PATH_RE.test(target)
  ) {
    throw new ConfigError("Path penyimpanan kebutuhan proyek tidak valid.");
  }
  const existing = await lstat(target).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new ConfigError("Path penyimpanan kebutuhan proyek tidak boleh berupa symlink.");
  }
  const yaml = serializeProjectRequirements(answers);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, yaml, "utf8");
  return target;
}

export async function buildProjectContext(
  root: string,
  answers: InitAnswers,
  previous?: ProjectContext,
): Promise<ProjectContext> {
  const { locale: _locale, ...facts } = answers;
  const { fingerprint } = await inspectContextInputs(root);
  const next = ProjectContextSchema.parse({
    ...facts,
    fingerprint,
    detected_at: previous?.detected_at ?? new Date().toISOString(),
  });
  if (previous && JSON.stringify(previous) !== JSON.stringify(next))
    next.detected_at = new Date().toISOString();
  return next;
}

export function selectContextSlice(
  previous: ProjectContext,
  answers: InitAnswers,
  slice: ReconfigureSlice,
): ProjectContext {
  if (slice === "locale") return previous;
  const key = slice === "personas" ? "persona_seed" : slice;
  return ProjectContextSchema.parse({ ...previous, [key]: answers[key] });
}

// ---------------------------------------------------------------------------
// folder_map owner validation: every `folder_map[].persona` must be a real persona.

export interface KnownPersona {
  alias: string;
  role?: string;
}

export interface UnknownFolderOwner {
  persona: string;
  globs: string[];
  /** Closest registered alias (same catalog role or similar spelling), when one exists. */
  suggestion?: string;
}

type FolderMap = ReadonlyArray<{ glob: string; persona: string }>;

/** Role keywords: a catalog alias such as `be` maps onto a custom `backend-dev` persona. */
const ROLE_HINTS: Record<string, string[]> = {
  backend: ["backend", "api", "server", "be"],
  frontend: ["frontend", "web", "ui", "fe"],
  testing: ["test", "qa"],
  docs: ["doc", "scribe", "writer"],
  reviewer: ["review"],
  security: ["sec"],
  android: ["android", "mobile"],
};

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

/** Suggest a registered persona for an unknown alias; undefined when nothing is close. */
export function suggestPersona(alias: string, known: readonly KnownPersona[]): string | undefined {
  if (!known.length) return undefined;
  const role = DEFAULT_PERSONAS.find((p) => p.alias === alias)?.role;
  const hints = role ? (ROLE_HINTS[role] ?? [role]) : [];
  const byRole =
    (role && known.find((p) => p.role === role)) ||
    known.find((p) =>
      hints.some(
        (hint) => p.alias.toLowerCase().includes(hint) || p.role?.toLowerCase().includes(hint),
      ),
    );
  if (byRole) return byRole.alias;
  const lower = alias.toLowerCase();
  // Short aliases (`db`, `qa`) are too close to everything; only allow one edit there.
  const limit = lower.length <= 3 ? 1 : 2;
  let best: { alias: string; distance: number } | undefined;
  for (const p of known) {
    const distance = editDistance(lower, p.alias.toLowerCase());
    if (distance <= limit && (!best || distance < best.distance))
      best = { alias: p.alias, distance };
  }
  return best?.alias;
}

/** folder_map owners that are not registered personas, grouped per alias (input order). */
export function findUnknownFolderOwners(
  folderMap: FolderMap,
  known: readonly KnownPersona[],
): UnknownFolderOwner[] {
  const aliases = new Set(known.map((p) => p.alias));
  const unknown = new Map<string, UnknownFolderOwner>();
  for (const { glob, persona } of folderMap) {
    if (aliases.has(persona)) continue;
    const entry = unknown.get(persona) ?? {
      persona,
      globs: [],
      suggestion: suggestPersona(persona, known),
    };
    entry.globs.push(glob);
    unknown.set(persona, entry);
  }
  return [...unknown.values()];
}

/** One actionable message: unknown owners, registered personas, and how to fix it. */
export function formatUnknownFolderOwners(
  unknown: readonly UnknownFolderOwner[],
  known: readonly KnownPersona[],
  source = "folder_map",
): string {
  const owners = unknown
    .map(
      ({ persona, globs }) =>
        `${persona} (${globs.slice(0, 3).join(", ")}${globs.length > 3 ? ", …" : ""})`,
    )
    .join("; ");
  const registered = known.length
    ? known.map((p) => (p.role ? `${p.alias} [${p.role}]` : p.alias)).join(", ")
    : "(tidak ada)";
  const suggestions = unknown
    .filter((u) => u.suggestion)
    .map((u) => `${u.persona} -> ${u.suggestion}`);
  return [
    `${source} merujuk persona tak dikenal: ${owners}.`,
    `Persona terdaftar: ${registered}.`,
    `Perbaiki: ${suggestions.length ? `ganti owner (${suggestions.join(", ")}) ` : "ubah setiap owner ke alias terdaftar "}atau tambahkan persona dengan \`catenext persona set <alias> --role <role>\`, lalu jalankan \`catenext validate\`.`,
  ].join("\n");
}

/** Throw a ConfigError when any folder_map owner is not in `known`. */
export function assertFolderMapPersonas(
  folderMap: FolderMap,
  known: readonly KnownPersona[],
  source = "folder_map",
): void {
  const unknown = findUnknownFolderOwners(folderMap, known);
  if (unknown.length) throw new ConfigError(formatUnknownFolderOwners(unknown, known, source));
}

function personaRows(db: DatabaseSync, projectId: string): KnownPersona[] {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personas'")
    .get();
  if (!table) return [];
  return (
    db
      .prepare("SELECT alias, role FROM personas WHERE project_id = ? ORDER BY alias")
      .all(projectId) as unknown as KnownPersona[]
  ).map(({ alias, role }) => ({ alias, role }));
}

/**
 * Registered personas from the project state, read-only. `snapshotOnly` (doctor) never opens
 * the live SQLite file. Returns `[]` when no state exists yet and `null` when it is unreadable.
 */
export async function readProjectPersonas(
  root: string,
  config: Pick<CatenextConfig, "project_id" | "state_file">,
  opts: { snapshotOnly?: boolean } = {},
): Promise<KnownPersona[] | null> {
  const state = stateFilePath(root, config);
  const exists = await lstat(state).then(
    () => true,
    () => false,
  );
  if (!exists) return [];
  const snapshot = await readSqliteSnapshot(state, (db) => personaRows(db, config.project_id));
  if (snapshot || opts.snapshotOnly) return snapshot;
  try {
    const db = openDatabaseAt(state, { readOnly: true });
    try {
      return personaRows(db, config.project_id);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * Personas that will exist after applying `answers`: the registered ones, or the catalog seed
 * when the project has none yet (init seeds only an empty project).
 */
export function expectedPersonas(
  existing: readonly KnownPersona[],
  answers: Pick<InitAnswers, "persona_seed" | "stack">,
): KnownPersona[] {
  const toRef = ({ alias, role }: KnownPersona) => ({ alias, role });
  return existing.length
    ? existing.map(toRef)
    : personasForSeed(answers.persona_seed, answers.stack).map(toRef);
}

/**
 * Reject init answers whose folder_map names personas the project will not have.
 * Reconfigure slices other than `folder_map` keep the stored folder_map and are not checked here.
 * `snapshotOnly` (dry-run previews) never opens the live state, so a busy WAL skips the check.
 */
export async function validateAnswersPersonas(
  root: string,
  config: Pick<CatenextConfig, "project_id" | "state_file"> | null,
  answers: InitAnswers,
  reconfigure?: ReconfigureSlice,
  opts: { snapshotOnly?: boolean } = {},
): Promise<void> {
  if (reconfigure && reconfigure !== "folder_map") return;
  const existing = config ? await readProjectPersonas(root, config, opts) : [];
  if (existing === null) return; // unreadable state: doctor/validate report it separately
  assertFolderMapPersonas(answers.folder_map, expectedPersonas(existing, answers));
}
