import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { LocalServiceError } from "../core/errors.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import {
  assertConsistentProject,
  emptyExtendedProject,
  ensureProjectSeedDefaults,
  isConsistent,
  isTaskConsistent,
  newRootId,
} from "./consistency.js";
import {
  assertRegularFileOrMissing,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STALE_LOCK_MS,
  type LockMetadata,
  queryMigratedCopy,
  queryReadOnlyFile,
  runReadSnapshot,
  runSqlTransaction,
  withFileLock,
  withMemoryDb,
  wrapOpenError,
} from "./lock.js";
import {
  dbHasProjects,
  getSchemaVersion,
  legacyStateJsonPath,
  migrateJsonStateIfNeeded,
} from "./migrate.js";
import { ensureDatabasePermissions, openDatabaseAt } from "./open.js";
import {
  type BoardSlice,
  type BoardSliceFilters,
  type EpicSummaryRow,
  loadBoardSlice,
  loadEpicSummaries,
  loadProject,
  loadProjectState,
  loadSessionBriefSlice,
  loadTask,
  type SessionBriefSlice,
  saveProjectDiff,
  saveTask,
} from "./project-codec.js";
import { SCHEMA_VERSION } from "./schema.js";
import {
  queryTaskEvents,
  type ReadTaskEventsOptions,
  type TaskEventRecord,
} from "./task-events.js";

export interface LocalStoreOptions {
  /** Max time to wait for an active lock before throwing `state_busy`. Default: 5000 ms. */
  lockTimeoutMs?: number;
  /** Age after which a lock file is considered stale even if PID is alive. Default: 30000 ms. */
  staleLockMs?: number;
  /** Preview mode: every write (and with it every schema migration) is refused. */
  readOnly?: boolean;
}

/** Thrown when a preview (`--dry-run`) would have to write to the database. */
export const READ_ONLY_STORE_CODE = "preview_read_only";

/** SQLite-backed project store with WAL, PID+timestamp lock recovery, and partial diff writes. */
export class LocalStore {
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly readOnly: boolean;

  constructor(
    private readonly file: string,
    options: LocalStoreOptions = {},
  ) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.readOnly = Boolean(options.readOnly);
  }

  /**
   * Execute a read-only query against SQLite without acquiring `.lock` or rewriting tables.
   * An older schema is read from a migrated copy, so reading never migrates the live file; the
   * first real write does. Only a legacy `state.json` import still needs the locked write path.
   */
  async query<T>(run: (db: DatabaseSync) => Promise<T> | T): Promise<T> {
    const dir = dirname(this.file);
    if (!existsSync(dir)) return await withMemoryDb(run);
    const file = join(await realpath(dir), basename(this.file));
    const exists = await assertRegularFileOrMissing(file);
    if (!exists) {
      if (existsSync(legacyStateJsonPath(file))) {
        return await this.withWriteLock(file, async (db) => await run(db));
      }
      return await withMemoryDb(run);
    }

    const res = await queryReadOnlyFile(file, run);
    if (res.ok) return res.value;
    if (await this.needsLegacyImport(file)) {
      return await this.withWriteLock(file, async (rwDb) => await run(rwDb));
    }
    return await queryMigratedCopy(file, run);
  }

  /** True when the database is still empty and a legacy `state.json` waits to be imported. */
  private async needsLegacyImport(file: string): Promise<boolean> {
    if (!existsSync(legacyStateJsonPath(file))) return false;
    let db: DatabaseSync | undefined;
    try {
      db = openDatabaseAt(file, { readOnly: true });
      return !dbHasProjects(db);
    } catch {
      return true;
    } finally {
      db?.close();
    }
  }

  /** Inspect an existing, current SQLite DB without creating it or running migrations.
   * With `lock`, serialize a filesystem action with lease writers using the same DB lock.
   */
  async inspect<T>(
    run: (db: DatabaseSync) => Promise<T> | T,
    { lock = false }: { lock?: boolean } = {},
  ): Promise<T | null> {
    const dir = dirname(this.file);
    if (!existsSync(dir)) return null;
    const file = join(await realpath(dir), basename(this.file));
    if (!(await assertRegularFileOrMissing(file))) return null;
    const execInspect = async () => {
      let db: DatabaseSync | undefined;
      try {
        if (!(await assertRegularFileOrMissing(file))) return null;
        db = openDatabaseAt(file, { readOnly: true });
        const version = getSchemaVersion(db);
        if (version > SCHEMA_VERSION) {
          throw new LocalServiceError(
            "unsupported_schema",
            `Catenext SQLite schema version ${version} is newer than supported version ${SCHEMA_VERSION}. Upgrade Catenext CLI.`,
          );
        }
        if (!dbHasProjects(db) && existsSync(legacyStateJsonPath(file))) {
          throw new LocalServiceError(
            "unsupported_schema",
            "The legacy state.json has not been imported yet. Run any normal command, such as `catenext brief`, once.",
          );
        }
        if (version < SCHEMA_VERSION) {
          db.close();
          db = undefined;
          // Read an older schema from a migrated copy instead of refusing or migrating the file.
          return await queryMigratedCopy(file, run);
        }
        return await runReadSnapshot(db, run);
      } finally {
        db?.close();
      }
    };
    return lock
      ? await withFileLock(`${file}.lock`, this.lockTimeoutMs, this.staleLockMs, execInspect)
      : await execInspect();
  }

  /**
   * Read a project's state without acquiring `.lock` or performing any writes.
   */
  async read<T>(
    projectId: string,
    run: (project: LocalProject, db: DatabaseSync) => Promise<T> | T,
  ): Promise<T> {
    return await this.query(async (db) => {
      const project = loadProject(db, projectId);
      assertConsistentProject(project);
      ensureProjectSeedDefaults(project);
      return await run(project, db);
    });
  }

  /**
   * Read task audit log entries without acquiring `.lock` or modifying state.
   */
  async readTaskEvents(
    projectId: string,
    options: ReadTaskEventsOptions = {},
  ): Promise<TaskEventRecord[]> {
    return await this.query((db) => queryTaskEvents(db, projectId, options));
  }

  /** Narrow SQL read of epic summaries without loading documents or task blobs. */
  async readEpicSummaries(projectId: string, includeArchived = false): Promise<EpicSummaryRow[]> {
    return await this.query((db) => loadEpicSummaries(db, projectId, includeArchived));
  }

  /** Narrow SQL read of filtered board slice without loading documents or task handoffs/instructions. */
  async readBoardSlice(projectId: string, filters: BoardSliceFilters = {}): Promise<BoardSlice> {
    return await this.query((db) => loadBoardSlice(db, projectId, filters));
  }

  /** Narrow SQL read of session brief slice without loading documents or archived rows. */
  async readSessionBriefSlice(projectId: string): Promise<SessionBriefSlice> {
    return await this.query((db) => loadSessionBriefSlice(db, projectId));
  }

  private async withWriteLock<T>(
    file: string,
    run: (db: DatabaseSync) => Promise<T> | T,
  ): Promise<T> {
    if (this.readOnly) {
      throw new LocalServiceError(
        READ_ONLY_STORE_CODE,
        "This preview does not change the Catenext database. Run the command without --dry-run to apply it.",
      );
    }
    return await withFileLock(`${file}.lock`, this.lockTimeoutMs, this.staleLockMs, async () => {
      let db: DatabaseSync | undefined;
      try {
        try {
          db = openDatabaseAt(file);
        } catch (error) {
          wrapOpenError(error);
        }
        await migrateJsonStateIfNeeded(db, file);
        const result = await run(db);
        ensureDatabasePermissions(file);
        return result;
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore close errors */
        }
      }
    });
  }

  private async withPreparedWriteLock<T>(
    run: (db: DatabaseSync, file: string) => Promise<T> | T,
  ): Promise<T> {
    const dir = dirname(this.file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(await realpath(dir), basename(this.file));
    await assertRegularFileOrMissing(file);
    return await this.withWriteLock(file, async (db) => await run(db, file));
  }

  async transaction<T>(
    projectId: string,
    repo: string,
    run: (
      project: LocalProject,
      dirty: () => void,
      db: DatabaseSync,
      afterSave: (hook: (db: DatabaseSync) => void) => void,
    ) => Promise<T> | T,
  ): Promise<T> {
    return await this.withPreparedWriteLock(async (db, file) => {
      const { exists, project: data } = loadProjectState(db, projectId);
      assertConsistentProject(data);
      ensureProjectSeedDefaults(data);
      const before = structuredClone(data);

      let changed = false;
      if (!data.repos.includes(repo)) {
        data.repos.push(repo);
        changed = true;
      }
      const hooks: Array<(db: DatabaseSync) => void> = [];
      const result = await run(
        data,
        () => {
          changed = true;
        },
        db,
        (hook) => {
          hooks.push(hook);
        },
      );
      if (changed || hooks.length > 0) {
        if (changed && !isConsistent(data)) {
          throw new LocalServiceError(
            "corrupt_state",
            "Refusing to write inconsistent project state.",
          );
        }
        runSqlTransaction(db, () => {
          if (changed) {
            saveProjectDiff(db, projectId, before, data, exists);
          } else if (!exists) {
            db.prepare(
              "INSERT INTO projects (id, created_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING",
            ).run(projectId, new Date().toISOString());
          }
          for (const hook of hooks) hook(db);
        });
        ensureDatabasePermissions(file);
      }
      return result;
    });
  }

  /**
   * Acquire the file write lock and run a raw SQLite operation outside any automatic transaction,
   * suitable for maintenance operations such as `VACUUM` and `PRAGMA wal_checkpoint(TRUNCATE)`.
   */
  async writeRaw<T>(run: (db: DatabaseSync, file: string) => Promise<T> | T): Promise<T> {
    return await this.withPreparedWriteLock(run);
  }

  /**
   * Targeted single-task transaction using `loadTask` + `saveTask` instead of hydrating all tables.
   * Safe for mutations that only affect one existing task and append-only audit/run records.
   */
  async taskTransaction<T>(
    projectId: string,
    repo: string,
    taskId: string,
    run: (
      task: LocalTask,
      dirty: () => void,
      db: DatabaseSync,
      afterSave: (hook: (db: DatabaseSync) => void) => void,
    ) => Promise<T> | T,
  ): Promise<T> {
    return await this.withPreparedWriteLock(async (db, file) => {
      const task = loadTask(db, projectId, taskId);
      if (!task) {
        throw new LocalServiceError("not_found", "Task tidak ditemukan di proyek ini.");
      }
      if (!isTaskConsistent(task)) {
        throw new LocalServiceError(
          "corrupt_state",
          "Catenext SQLite state failed consistency checks. Restore from backup.",
        );
      }

      let changed = false;
      const hooks: Array<(db: DatabaseSync) => void> = [];
      const result = await run(
        task,
        () => {
          changed = true;
        },
        db,
        (hook) => {
          hooks.push(hook);
        },
      );
      if (changed || hooks.length > 0) {
        if (changed && !isTaskConsistent(task)) {
          throw new LocalServiceError(
            "corrupt_state",
            "Refusing to write inconsistent project state.",
          );
        }
        runSqlTransaction(db, () => {
          if (changed) {
            db.prepare(
              "INSERT INTO project_repos (project_id, repo) VALUES (?, ?) ON CONFLICT(project_id, repo) DO NOTHING",
            ).run(projectId, repo);
            saveTask(db, projectId, task);
          }
          for (const hook of hooks) hook(db);
        });
        ensureDatabasePermissions(file);
      }
      return result;
    });
  }
}

export {
  emptyExtendedProject,
  ensureProjectSeedDefaults,
  isConsistent,
  isTaskConsistent,
  type LockMetadata,
  newRootId,
};
