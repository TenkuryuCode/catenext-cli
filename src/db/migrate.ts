import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AgentAliasSchema,
  BlockerCategorySchema,
  CommitShaSchema,
  EpicSchema,
  HandoffSummarySchema,
  IdSchema,
  IsoDateTimeSchema,
  PersonaSchema,
  ProjectDocumentSchema,
  PullRequestRefSchema,
  RepoNameSchema,
  ReviewDecisionSchema,
  RoleSchema,
  TaskStatusSchema,
  TaskSummarySchema,
} from "@catenext/shared";
import { z } from "zod";
import { LocalServiceError } from "../core/errors.js";
import { renameWithRetry } from "../core/fs-retry.js";
import {
  backfillSymbolsFts,
  hasCodeSearchFts,
  hasEpicSummaryFts,
  hasSymbolsFts,
  symbolSearchTokens,
  tableExists,
  tryEnableCodeSearchFts,
  tryEnableEpicSummaryFts,
  tryEnableSymbolsFts,
} from "./fts-migrate.js";
import {
  SCHEMA_MIGRATIONS,
  type SchemaMigration,
  type SchemaMigrationResult,
} from "./migrations.js";
import { emptyExtendedProject, saveProject } from "./project-codec.js";
import { SCHEMA_SQL, SCHEMA_VERSION, V13_INDEXES_SQL, V14_INDEXES_SQL } from "./schema.js";

const LeaseTokenSchema = z.string().min(1).max(128);

const taskLease = z.strictObject({
  id: LeaseTokenSchema,
  repo: RepoNameSchema,
  alias: AgentAliasSchema.optional(),
  expiresAt: IsoDateTimeSchema,
  worktree: z
    .strictObject({
      session: IdSchema,
      worktree_path: z.string().min(1).max(1000).optional(),
      base_branch: z.string().min(1).max(255).optional(),
    })
    .optional(),
});

const review = z.strictObject({
  ref: PullRequestRefSchema,
  repo: RepoNameSchema,
  author: AgentAliasSchema.nullable(),
  updatedAt: IsoDateTimeSchema,
  lease: z
    .strictObject({
      id: LeaseTokenSchema,
      reviewer: z.string().min(1),
      expiresAt: IsoDateTimeSchema,
    })
    .optional(),
  decision: z
    .strictObject({
      value: ReviewDecisionSchema,
      reviewer: z.string().min(1),
      feedback: z.string().min(1).max(1000),
    })
    .optional(),
  approvedLocally: z.boolean(),
});

const legacyTask = z.strictObject({
  id: IdSchema,
  epicId: IdSchema,
  title: TaskSummarySchema.shape.title,
  instruction: z.string().min(1).max(8000),
  status: TaskStatusSchema,
  dependencies: z.array(IdSchema).max(10),
  target: RepoNameSchema.nullable(),
  role: RoleSchema.nullable(),
  persona: AgentAliasSchema.nullable(),
  requiresApproval: z.boolean(),
  lease: taskLease.optional(),
  branch: z
    .strictObject({
      repo: RepoNameSchema,
      name: z.string().min(1).max(255),
      worktree_path: z.string().min(1).max(1000).optional(),
      base_branch: z.string().min(1).max(255).optional(),
    })
    .optional(),
  handoff: HandoffSummarySchema.optional(),
  integrated_commit: z
    .strictObject({ branch: z.string().min(1).max(255), sha: CommitShaSchema })
    .optional(),
  review: review.optional(),
  feedback: z.string().min(1).max(2000).optional(),
  revision: z.number().int().min(0),
  stale: z.boolean(),
  blocker: z
    .strictObject({ category: BlockerCategorySchema, reason: z.string().min(10).max(1000) })
    .optional(),
});

const legacyProject = z.strictObject({
  repos: z.array(RepoNameSchema),
  epics: z.array(
    z.strictObject(EpicSchema.pick({ id: true, title: true, description: true }).shape),
  ),
  personas: z.array(z.strictObject(PersonaSchema.shape)),
  tasks: z.array(legacyTask),
  documents: z.array(z.strictObject(ProjectDocumentSchema.shape)),
});

const legacyState = z.strictObject({
  version: z.literal(1),
  projects: z.record(IdSchema, legacyProject),
});

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function readMetaSchemaVersion(db: DatabaseSync): number {
  if (!tableExists(db, "meta")) return 0;
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  if (!row) return 0;
  const parsed = Number.parseInt(row.value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  const value = Number(row?.user_version ?? 0);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

/** Detect current SQLite schema version from `meta.schema_version` and `PRAGMA user_version`. */
export function getSchemaVersion(db: DatabaseSync): number {
  const metaVersion = readMetaSchemaVersion(db);
  const userVersion = readUserVersion(db);
  const combined = Math.max(metaVersion, userVersion);
  if (combined > 0) return combined;
  if (tableExists(db, "projects") || tableExists(db, "tasks")) return 1;
  return 0;
}

/** Record schema version in both `meta` and `PRAGMA user_version`. */
export function setSchemaVersion(db: DatabaseSync, version: number): void {
  if (!Number.isInteger(version) || version < 0) {
    throw new LocalServiceError("corrupt_state", `Invalid schema version: ${String(version)}`);
  }
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(version));
  db.exec(`PRAGMA user_version = ${version}`);
}

function runInTransaction(db: DatabaseSync, name: string, fn: () => void): void {
  const useSavepoint = db.isTransaction;
  db.exec(useSavepoint ? `SAVEPOINT ${name}` : "BEGIN IMMEDIATE");
  try {
    fn();
    db.exec(useSavepoint ? `RELEASE SAVEPOINT ${name}` : "COMMIT");
  } catch (error) {
    try {
      if (db.isTransaction) {
        db.exec(
          useSavepoint ? `ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}` : "ROLLBACK",
        );
      }
    } catch {
      /* ignore rollback failure so the original error propagates */
    }
    throw error;
  }
}

/**
 * Run idempotent, ordered schema migrations up to `targetVersion` (default `SCHEMA_VERSION`).
 */
export function runSchemaMigrations(
  db: DatabaseSync,
  options: {
    targetVersion?: number;
    migrations?: readonly SchemaMigration[];
  } = {},
): SchemaMigrationResult {
  const targetVersion = options.targetVersion ?? SCHEMA_VERSION;
  const migrations = options.migrations ?? SCHEMA_MIGRATIONS;
  const fromVersion = getSchemaVersion(db);

  if (fromVersion > targetVersion) {
    throw new LocalServiceError(
      "unsupported_schema",
      `Catenext SQLite schema version ${fromVersion} is newer than supported version ${targetVersion}. Upgrade Catenext CLI.`,
    );
  }

  if (fromVersion === 0) {
    runInTransaction(db, "schema_init", () => {
      db.exec(SCHEMA_SQL);
      if (targetVersion >= 6) {
        tryEnableCodeSearchFts(db);
      }
      if (targetVersion >= 13) {
        db.exec(V13_INDEXES_SQL);
        tryEnableEpicSummaryFts(db);
      }
      if (targetVersion >= 14) {
        db.exec(V14_INDEXES_SQL);
      }
      if (targetVersion >= 16) {
        tryEnableSymbolsFts(db);
      }
      setSchemaVersion(db, targetVersion);
    });
    return { fromVersion: 0, toVersion: targetVersion, applied: [] };
  }

  if (fromVersion === targetVersion) {
    // Sync meta/user_version only when one of them lagged behind.
    if (readMetaSchemaVersion(db) !== targetVersion || readUserVersion(db) !== targetVersion) {
      runInTransaction(db, "schema_sync_ver", () => {
        setSchemaVersion(db, targetVersion);
      });
    }
    return { fromVersion, toVersion: targetVersion, applied: [] };
  }

  const pending = [...migrations]
    .filter((m) => m.version > fromVersion && m.version <= targetVersion)
    .sort((a, b) => a.version - b.version);

  const applied: number[] = [];
  for (const migration of pending) {
    runInTransaction(db, `schema_v${migration.version}`, () => {
      migration.up(db);
      setSchemaVersion(db, migration.version);
    });
    applied.push(migration.version);
  }

  const afterVersion = getSchemaVersion(db);
  if (afterVersion < targetVersion) {
    runInTransaction(db, "schema_finalize_ver", () => {
      setSchemaVersion(db, targetVersion);
    });
  }

  return { fromVersion, toVersion: targetVersion, applied };
}

/** Classic JSON state path beside a SQLite DB. */
export function legacyStateJsonPath(dbPath: string): string {
  return join(dirname(dbPath), "state.json");
}

export function dbHasProjects(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number };
  return row.n > 0;
}

/**
 * Import `.catenext/state.json` into an empty SQLite DB once, then rename JSON to `*.bak`.
 */
export async function migrateJsonStateIfNeeded(db: DatabaseSync, dbPath: string): Promise<boolean> {
  if (dbHasProjects(db)) return false;
  const jsonPath = legacyStateJsonPath(dbPath);
  let source: string;
  try {
    source = await readFile(jsonPath, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new LocalServiceError(
      "corrupt_state",
      "Legacy state.json is corrupt; fix or remove it before opening SQLite state.",
    );
  }
  const parsed = legacyState.safeParse(raw);
  if (!parsed.success) {
    throw new LocalServiceError(
      "corrupt_state",
      "Legacy state.json schema is unsupported; restore a backup or remove the file.",
    );
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [projectId, data] of Object.entries(parsed.data.projects)) {
      const project = emptyExtendedProject();
      project.repos = [...data.repos];
      project.epics = data.epics.map((epic) => ({ ...epic }));
      project.personas = data.personas.map((persona) => ({
        ...persona,
        repos: [...persona.repos],
        rules: [...persona.rules],
        ...(persona.platform_models ? { platform_models: { ...persona.platform_models } } : {}),
        ...(persona.platform_display_names
          ? { platform_display_names: { ...persona.platform_display_names } }
          : {}),
      }));
      project.tasks = data.tasks.map((task, position) => ({
        ...task,
        position,
        dependencies: [...task.dependencies],
      }));
      project.documents = data.documents.map((doc) => ({ ...doc }));
      saveProject(db, projectId, project);
    }
    setSchemaVersion(db, SCHEMA_VERSION);
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('migrated_from_json', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {
      /* ignore rollback failure so the original error propagates */
    }
    throw error;
  }

  const bak = `${jsonPath}.bak`;
  try {
    await renameWithRetry(jsonPath, bak);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  return true;
}

export {
  backfillSymbolsFts,
  hasCodeSearchFts,
  hasEpicSummaryFts,
  hasSymbolsFts,
  SCHEMA_MIGRATIONS,
  type SchemaMigration,
  type SchemaMigrationResult,
  symbolSearchTokens,
  tryEnableCodeSearchFts,
  tryEnableEpicSummaryFts,
  tryEnableSymbolsFts,
};
