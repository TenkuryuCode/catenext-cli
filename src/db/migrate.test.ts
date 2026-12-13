import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalServiceError } from "../core/errors.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import {
  backfillSymbolsFts,
  getSchemaVersion,
  hasCodeSearchFts,
  hasSymbolsFts,
  legacyStateJsonPath,
  migrateJsonStateIfNeeded,
  runSchemaMigrations,
  SCHEMA_MIGRATIONS,
  setSchemaVersion,
  symbolSearchTokens,
  tryEnableCodeSearchFts,
  tryEnableSymbolsFts,
} from "./migrate.js";
import { openDatabaseAt } from "./open.js";
import { loadProject, loadTask, saveProject, saveTask } from "./project-codec.js";
import { SCHEMA_VERSION } from "./schema.js";

const V1_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE project_repos (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo TEXT NOT NULL,
  PRIMARY KEY (project_id, repo)
);

CREATE TABLE epics (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  PRIMARY KEY (project_id, id)
);

CREATE TABLE personas (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  role TEXT NOT NULL,
  rules_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (project_id, alias)
);

CREATE TABLE persona_repos (
  project_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  repo TEXT NOT NULL,
  PRIMARY KEY (project_id, alias, repo),
  FOREIGN KEY (project_id, alias) REFERENCES personas(project_id, alias) ON DELETE CASCADE
);

CREATE TABLE documents (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  size INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (project_id, slug)
);

CREATE TABLE tasks (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  epic_id TEXT NOT NULL,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL,
  target TEXT,
  role TEXT,
  persona TEXT,
  requires_approval INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 0,
  feedback TEXT,
  lease_json TEXT,
  branch_json TEXT,
  handoff_json TEXT,
  review_json TEXT,
  blocker_json TEXT,
  PRIMARY KEY (project_id, id)
);

CREATE TABLE task_deps (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, depends_on),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
);

CREATE TABLE permissions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  principal TEXT NOT NULL,
  PRIMARY KEY (project_id, action, principal)
);

CREATE TABLE workspace_roots (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  owner_persona TEXT,
  label TEXT,
  UNIQUE (project_id, path)
);

CREATE TABLE platform_setup (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  installed INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (project_id, platform)
);

CREATE TABLE session_prefs (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  locale TEXT
);
`;

function createV1Database(
  file: string,
  options: { withMetaVersion?: boolean } = {},
): {
  projectId: string;
  epicId: string;
  taskId: string;
} {
  const projectId = randomUUID();
  const epicId = randomUUID();
  const taskId = randomUUID();
  const db = new DatabaseSync(file);
  try {
    db.exec(V1_SCHEMA_SQL);
    if (options.withMetaVersion !== false) {
      db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '1')").run();
    }
    db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
      projectId,
      "2026-01-01T00:00:00.000Z",
    );
    db.prepare("INSERT INTO project_repos (project_id, repo) VALUES (?, ?)").run(
      projectId,
      "catenext",
    );
    db.prepare("INSERT INTO epics (id, project_id, title, description) VALUES (?, ?, ?, ?)").run(
      epicId,
      projectId,
      "V1 Epic",
      "Existing epic",
    );
    db.prepare(
      `INSERT INTO tasks
        (id, project_id, epic_id, title, instruction, status, target, role, persona, requires_approval, revision, stale)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      taskId,
      projectId,
      epicId,
      "Legacy task",
      "Preserve me across migration",
      "TODO",
      "catenext",
      "backend",
      null,
      1,
      0,
      0,
    );
  } finally {
    db.close();
  }
  return { projectId, epicId, taskId };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "catenext-migrate-"));
});

afterEach(async () => {
  await rmTemp(dir);
});

describe("SQLite schema migrations", () => {
  it("initializes an empty database to SCHEMA_VERSION and records both meta and user_version", () => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(getSchemaVersion(db)).toBe(0);
      const first = runSchemaMigrations(db);
      expect(first).toEqual({ fromVersion: 0, toVersion: SCHEMA_VERSION, applied: [] });
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

      const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string;
      };
      const userVersion = db.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(metaRow.value).toBe(String(SCHEMA_VERSION));
      expect(userVersion.user_version).toBe(SCHEMA_VERSION);

      const second = runSchemaMigrations(db);
      expect(second).toEqual({
        fromVersion: SCHEMA_VERSION,
        toVersion: SCHEMA_VERSION,
        applied: [],
      });
    } finally {
      db.close();
    }
  });

  it("migrates an existing v1 database to SCHEMA_VERSION idempotently while preserving rows", () => {
    const dbPath = join(dir, "v1.sqlite");
    const { projectId, epicId, taskId } = createV1Database(dbPath);

    const db = new DatabaseSync(dbPath);
    try {
      expect(getSchemaVersion(db)).toBe(1);
      const colsBefore = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      expect(colsBefore.some((c) => c.name === "integrated_commit_json")).toBe(false);

      const result1 = runSchemaMigrations(db);
      expect(result1).toEqual({
        fromVersion: 1,
        toVersion: SCHEMA_VERSION,
        applied: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
      });

      const colsAfter = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      expect(colsAfter.some((c) => c.name === "integrated_commit_json")).toBe(true);
      expect(colsAfter.some((c) => c.name === "scope_files_json")).toBe(true);
      expect(colsAfter.some((c) => c.name === "verify_command")).toBe(true);
      expect(colsAfter.some((c) => c.name === "doc_refs_json")).toBe(true);

      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((r) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          "files",
          "symbols",
          "edges",
          "task_events",
          "code_search_files",
          "epic_runs",
        ]),
      );

      const indexes = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
          name: string;
        }[]
      ).map((r) => r.name);
      expect(indexes).toContain("idx_task_events_project_task_created");

      const project = loadProject(db, projectId);
      expect(project.repos).toEqual(["catenext"]);
      expect(project.epics).toEqual([
        { id: epicId, title: "V1 Epic", description: "Existing epic" },
      ]);
      expect(project.tasks).toHaveLength(1);
      expect(project.tasks[0]?.id).toBe(taskId);
      expect(project.tasks[0]?.title).toBe("Legacy task");

      const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string;
      };
      const userVersion = db.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(metaRow.value).toBe(String(SCHEMA_VERSION));
      expect(userVersion.user_version).toBe(SCHEMA_VERSION);

      // Re-running migration on already-current DB is a no-op
      const result2 = runSchemaMigrations(db);
      expect(result2).toEqual({
        fromVersion: SCHEMA_VERSION,
        toVersion: SCHEMA_VERSION,
        applied: [],
      });
    } finally {
      db.close();
    }
  });

  it("migrates an existing v2 database without task_events to v3 idempotently", () => {
    const dbPath = join(dir, "v2.sqlite");
    const { projectId, taskId } = createV1Database(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      runSchemaMigrations(db, { targetVersion: 2 });
      db.exec("DROP TABLE IF EXISTS task_events");
      expect(getSchemaVersion(db)).toBe(2);

      const res = runSchemaMigrations(db, { targetVersion: 3 });
      expect(res).toEqual({ fromVersion: 2, toVersion: 3, applied: [3] });
      expect(getSchemaVersion(db)).toBe(3);

      const eventCols = (
        db.prepare("PRAGMA table_info(task_events)").all() as { name: string }[]
      ).map((c) => c.name);
      expect(eventCols).toEqual([
        "id",
        "project_id",
        "task_id",
        "event",
        "actor",
        "note",
        "detail_json",
        "created_at",
      ]);
      expect(db.prepare("SELECT id FROM tasks WHERE project_id = ?").get(projectId)?.id).toBe(
        taskId,
      );
      expect(runSchemaMigrations(db, { targetVersion: 3 })).toEqual({
        fromVersion: 3,
        toVersion: 3,
        applied: [],
      });
    } finally {
      db.close();
    }
  });

  it("gives existing v3 tasks project-local positions without changing row order", () => {
    const dbPath = join(dir, "positions-v3.sqlite");
    const first = createV1Database(dbPath);
    const next = [randomUUID(), randomUUID()];
    const otherProject = randomUUID();
    const db = new DatabaseSync(dbPath);
    try {
      runSchemaMigrations(db, { targetVersion: 3 });
      const insertTask = db.prepare(`INSERT INTO tasks
        (id, project_id, epic_id, title, instruction, status) VALUES (?, ?, ?, ?, ?, 'TODO')`);
      db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
        otherProject,
        new Date().toISOString(),
      );
      insertTask.run(next[0] ?? "", first.projectId, first.epicId, "Z", "Synthetic");
      insertTask.run(first.taskId, otherProject, randomUUID(), "Other", "Synthetic");
      insertTask.run(next[1] ?? "", first.projectId, first.epicId, "A", "Synthetic");
      expect(
        db
          .prepare("PRAGMA table_info(tasks)")
          .all()
          .some(({ name }) => name === "position"),
      ).toBe(false);
      expect(runSchemaMigrations(db, { targetVersion: 4 })).toEqual({
        fromVersion: 3,
        toVersion: 4,
        applied: [4],
      });
      const tasks = loadProject(db, first.projectId).tasks;
      expect(tasks.map(({ id, position }) => [id, position])).toEqual(
        [first.taskId, ...next].map((id, position) => [id, position]),
      );
      expect(loadProject(db, otherProject).tasks[0]?.position).toBe(0);
      expect(runSchemaMigrations(db, { targetVersion: 4 }).applied).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("adds documents.archived_at on v5 migration and leaves existing rows NULL", () => {
    const dbPath = join(dir, "docs-v4.sqlite");
    const { projectId } = createV1Database(dbPath);
    const db = new DatabaseSync(dbPath);
    const stamp = "2026-01-15T12:00:00.000Z";
    try {
      runSchemaMigrations(db, { targetVersion: 4 });
      db.prepare(
        `INSERT INTO documents
          (project_id, slug, title, kind, version, updated_by, updated_at, size, content)
         VALUES (?, 'blueprint', 'Blueprint', 'blueprint', 1, 'be', ?, 8, 'body')`,
      ).run(projectId, stamp);
      expect(
        db
          .prepare("PRAGMA table_info(documents)")
          .all()
          .some(({ name }) => name === "archived_at"),
      ).toBe(false);

      expect(runSchemaMigrations(db, { targetVersion: 5 })).toEqual({
        fromVersion: 4,
        toVersion: 5,
        applied: [5],
      });
      const docCols = (
        db.prepare("PRAGMA table_info(documents)").all() as { name: string; dflt_value: unknown }[]
      ).find((c) => c.name === "archived_at");
      expect(docCols?.name).toBe("archived_at");

      const row = db
        .prepare("SELECT archived_at FROM documents WHERE project_id = ? AND slug = 'blueprint'")
        .get(projectId) as { archived_at: string | null };
      expect(row.archived_at).toBeNull();
      expect(loadProject(db, projectId).documents[0]?.archived_at ?? null).toBeNull();
      expect(runSchemaMigrations(db, { targetVersion: 5 }).applied).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("migrates v5 to v6 with code_search_files + FTS5 idempotently and handles unavailable FTS5 cleanly", () => {
    const dbPath = join(dir, "v5-to-v6.sqlite");
    const { projectId, taskId } = createV1Database(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      runSchemaMigrations(db, { targetVersion: 5 });
      expect(getSchemaVersion(db)).toBe(5);

      const res = runSchemaMigrations(db, { targetVersion: 6 });
      expect(res).toEqual({ fromVersion: 5, toVersion: 6, applied: [6] });
      expect(getSchemaVersion(db)).toBe(6);

      const cols = (
        db.prepare("PRAGMA table_info(code_search_files)").all() as { name: string }[]
      ).map((c) => c.name);
      expect(cols).toEqual([
        "id",
        "project_id",
        "root_id",
        "path",
        "sha256",
        "mtime_ms",
        "content",
      ]);
      expect(hasCodeSearchFts(db)).toBe(true);
      expect(loadProject(db, projectId).tasks.map((t) => t.id)).toEqual([taskId]);
      expect(runSchemaMigrations(db, { targetVersion: 6 }).applied).toEqual([]);

      // Simulate missing FTS5 module inside an active transaction: savepoint rolls back cleanly.
      db.exec("BEGIN IMMEDIATE");
      try {
        const enabled = tryEnableCodeSearchFts(
          db,
          "CREATE VIRTUAL TABLE code_search_fts_missing USING fts5_unavailable_mod(path, content)",
        );
        expect(enabled).toBe(false);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      expect(getSchemaVersion(db)).toBe(6);
    } finally {
      db.close();
    }
  });

  it("migrates v6 to v7 adding task scoping columns idempotently while preserving rows and round-tripping values", () => {
    const dbPath = join(dir, "v6-to-v7.sqlite");
    const { projectId, taskId } = createV1Database(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      runSchemaMigrations(db, { targetVersion: 6 });
      expect(getSchemaVersion(db)).toBe(6);
      const beforeCols = (db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map(
        (c) => c.name,
      );
      expect(beforeCols).not.toContain("scope_files_json");
      expect(beforeCols).not.toContain("verify_command");
      expect(beforeCols).not.toContain("doc_refs_json");

      // Also verify pre-existing columns are tolerated idempotently by migration v7
      db.exec("ALTER TABLE tasks ADD COLUMN verify_command TEXT");

      const res = runSchemaMigrations(db);
      expect(res).toEqual({
        fromVersion: 6,
        toVersion: SCHEMA_VERSION,
        applied: [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
      });
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

      const afterCols = (db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map(
        (c) => c.name,
      );
      expect(afterCols).toEqual(
        expect.arrayContaining(["scope_files_json", "verify_command", "doc_refs_json"]),
      );

      const existing = loadTask(db, projectId, taskId);
      expect(existing).toBeDefined();
      expect(existing?.scope_files).toBeUndefined();
      expect(existing?.verify_command).toBeUndefined();
      expect(existing?.doc_refs).toBeUndefined();

      if (!existing) throw new Error("Expected existing task");
      saveTask(db, projectId, {
        ...existing,
        scope_files: ["packages/shared/src/task.ts", "apps/cli/src/db/schema.ts"],
        verify_command: "pnpm --filter catenext test",
        doc_refs: ["sync-board", "blueprint"],
      });

      const reloaded = loadTask(db, projectId, taskId);
      expect(reloaded?.scope_files).toEqual([
        "packages/shared/src/task.ts",
        "apps/cli/src/db/schema.ts",
      ]);
      expect(reloaded?.verify_command).toBe("pnpm --filter catenext test");
      expect(reloaded?.doc_refs).toEqual(["sync-board", "blueprint"]);

      expect(runSchemaMigrations(db)).toEqual({
        fromVersion: SCHEMA_VERSION,
        toVersion: SCHEMA_VERSION,
        applied: [],
      });
    } finally {
      db.close();
    }
  });

  it("infers version 1 when tables exist without meta.schema_version or user_version and migrates via openDatabaseAt", () => {
    const dbPath = join(dir, "legacy-no-meta.sqlite");
    const { projectId, taskId } = createV1Database(dbPath, { withMetaVersion: false });

    const db = openDatabaseAt(dbPath);
    try {
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(mode.journal_mode.toLowerCase()).toBe("wal");

      const project = loadProject(db, projectId);
      expect(project.tasks.map((t) => t.id)).toEqual([taskId]);
    } finally {
      db.close();
    }
  });

  it("migrates v16 to v17 with the same task run tables as a fresh database", () => {
    const { projectId, taskId } = createV1Database(join(dir, "v16.sqlite"));
    const db = new DatabaseSync(join(dir, "v16.sqlite"));
    const fresh = new DatabaseSync(":memory:");
    const definitions = (target: DatabaseSync) =>
      target
        .prepare(
          `SELECT type, name, sql FROM sqlite_master
           WHERE tbl_name IN ('task_run_plans', 'task_run_steps') ORDER BY type, name`,
        )
        .all();
    try {
      runSchemaMigrations(db, { targetVersion: 16 });
      // The v2 step replays the current SCHEMA_SQL, so drop the tables to get a real v16 layout.
      db.exec("DROP TABLE task_run_steps; DROP TABLE task_run_plans;");
      expect(definitions(db)).toEqual([]);
      const before = loadProject(db, projectId);

      expect(runSchemaMigrations(db)).toEqual({ fromVersion: 16, toVersion: 17, applied: [17] });
      runSchemaMigrations(fresh);
      expect(definitions(db).length).toBeGreaterThan(2);
      expect(definitions(db)).toEqual(definitions(fresh));

      expect(loadProject(db, projectId)).toEqual(before);
      expect(before.tasks.map((t) => t.id)).toEqual([taskId]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      // Replaying the step is harmless.
      SCHEMA_MIGRATIONS.find((m) => m.version === 17)?.up(db);
      expect(definitions(db)).toEqual(definitions(fresh));
      expect(runSchemaMigrations(db).applied).toEqual([]);
    } finally {
      db.close();
      fresh.close();
    }
  });

  it("syncs lagging meta or user_version when already at targetVersion", () => {
    const db = new DatabaseSync(":memory:");
    try {
      runSchemaMigrations(db);
      db.exec("PRAGMA user_version = 0");
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

      const res = runSchemaMigrations(db);
      expect(res).toEqual({ fromVersion: SCHEMA_VERSION, toVersion: SCHEMA_VERSION, applied: [] });
      const userVersion = db.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(userVersion.user_version).toBe(SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it("rejects databases with a newer schema version than supported", () => {
    const db = new DatabaseSync(":memory:");
    try {
      runSchemaMigrations(db);
      setSchemaVersion(db, 99);
      expect(() => runSchemaMigrations(db)).toThrowError(LocalServiceError);
      try {
        runSchemaMigrations(db);
      } catch (err) {
        expect(err).toBeInstanceOf(LocalServiceError);
        expect((err as LocalServiceError).code).toBe("unsupported_schema");
      }
    } finally {
      db.close();
    }
  });

  it("rolls back failed migrations atomically (standalone and nested savepoint)", () => {
    const db = new DatabaseSync(":memory:");
    try {
      runSchemaMigrations(db, { targetVersion: SCHEMA_VERSION });
      const nextVersion = SCHEMA_VERSION + 1;
      const failingMigrations = [
        ...SCHEMA_MIGRATIONS,
        {
          version: nextVersion,
          description: `Failing v${nextVersion} step`,
          up(targetDb: DatabaseSync) {
            targetDb.exec("CREATE TABLE should_rollback (id INTEGER PRIMARY KEY)");
            throw new Error("boom");
          },
        },
      ];

      expect(() =>
        runSchemaMigrations(db, { targetVersion: nextVersion, migrations: failingMigrations }),
      ).toThrow("boom");
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
      const rolledBack = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'should_rollback'")
        .get();
      expect(rolledBack).toBeUndefined();

      db.exec("BEGIN IMMEDIATE");
      try {
        expect(() =>
          runSchemaMigrations(db, { targetVersion: nextVersion, migrations: failingMigrations }),
        ).toThrow("boom");
        expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
      } finally {
        db.exec("ROLLBACK");
      }
    } finally {
      db.close();
    }
  });

  it("migrates legacy state.json once and renames it to state.json.bak", async () => {
    const dbPath = join(dir, "state.sqlite");
    const jsonPath = legacyStateJsonPath(dbPath);
    const projectId = randomUUID();
    const epicId = randomUUID();
    const taskId = randomUUID();

    await writeFile(
      jsonPath,
      JSON.stringify({
        version: 1,
        projects: {
          [projectId]: {
            repos: ["catenext"],
            epics: [{ id: epicId, title: "JSON Epic", description: null }],
            personas: [],
            tasks: [
              {
                id: taskId,
                epicId,
                title: "From JSON",
                instruction: "Migrate me",
                status: "TODO",
                dependencies: [],
                target: "catenext",
                role: "backend",
                persona: null,
                requiresApproval: true,
                revision: 0,
                stale: false,
              },
            ],
            documents: [],
          },
        },
      }),
    );

    const db = openDatabaseAt(dbPath);
    try {
      const migrated = await migrateJsonStateIfNeeded(db, dbPath);
      expect(migrated).toBe(true);
      expect(existsSync(jsonPath)).toBe(false);
      expect(existsSync(`${jsonPath}.bak`)).toBe(true);

      const project = loadProject(db, projectId);
      expect(project.tasks.map((t) => t.title)).toEqual(["From JSON"]);

      const meta = db.prepare("SELECT value FROM meta WHERE key = 'migrated_from_json'").get() as
        | { value: string }
        | undefined;
      expect(meta?.value).toBeTruthy();

      const bak = JSON.parse(await readFile(`${jsonPath}.bak`, "utf8")) as { version: number };
      expect(bak.version).toBe(1);

      expect(await migrateJsonStateIfNeeded(db, dbPath)).toBe(false);
    } finally {
      db.close();
    }
  });
});

it("upgrades partial retention columns from sibling v8 without losing epic data", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE epics(id TEXT,archived_at TEXT); INSERT INTO epics VALUES ('keep',NULL); CREATE TABLE tasks(id TEXT); CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); PRAGMA user_version=8",
    );
    runSchemaMigrations(db);
    runSchemaMigrations(db);
    expect(db.prepare("SELECT id,summary_json FROM epics").get()).toEqual({
      id: "keep",
      summary_json: null,
    });
    expect(db.prepare("SELECT archived_at FROM tasks").all()).toEqual([]);
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toContain("epic_runs");
  } finally {
    db.close();
  }
});

it("migrates v7 -> v8 -> v9 sequentially and upgrades an existing v8 epic_runs DB to v9 with retention columns", () => {
  const db = new DatabaseSync(":memory:");
  try {
    runSchemaMigrations(db, { targetVersion: 7 });
    // Simulate a true v7 schema before v8/v9 additions
    db.exec("DROP TABLE IF EXISTS epic_runs");
    setSchemaVersion(db, 7);

    const toV8 = runSchemaMigrations(db, { targetVersion: 8 });
    expect(toV8).toEqual({ fromVersion: 7, toVersion: 8, applied: [8] });
    expect(getSchemaVersion(db)).toBe(8);
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'epic_runs'")
        .get(),
    ).toEqual({ name: "epic_runs" });

    const toV9 = runSchemaMigrations(db, { targetVersion: 9 });
    expect(toV9).toEqual({ fromVersion: 8, toVersion: 9, applied: [9] });
    expect(getSchemaVersion(db)).toBe(9);

    const toLatest = runSchemaMigrations(db);
    expect(toLatest).toEqual({
      fromVersion: 9,
      toVersion: SCHEMA_VERSION,
      applied: [10, 11, 12, 13, 14, 15, 16, 17],
    });
    expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

    const embeddingCols = (
      db.prepare("PRAGMA table_info(embedding_chunks)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(embeddingCols).toEqual([
      "id",
      "project_id",
      "source_kind",
      "source_key",
      "sha256",
      "model",
      "dims",
      "vector",
      "updated_at",
    ]);

    const epicCols = (db.prepare("PRAGMA table_info(epics)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(epicCols).toEqual(expect.arrayContaining(["summary_json", "archived_at"]));
    const taskCols = (db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(taskCols).toContain("archived_at");
    const personaCols = (db.prepare("PRAGMA table_info(personas)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(personaCols).toContain("platform_models_json");
  } finally {
    db.close();
  }
});

it(
  "migrates v10 to v11 idempotently and roundtrips personas.platform_models",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-v11-"));
    const dbPath = join(dir, "state.sqlite");
    const { projectId } = createV1Database(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      runSchemaMigrations(db, { targetVersion: 10 });
      expect(getSchemaVersion(db)).toBe(10);
      const beforeCols = (
        db.prepare("PRAGMA table_info(personas)").all() as { name: string }[]
      ).map((c) => c.name);
      expect(beforeCols).not.toContain("platform_models_json");

      const res = runSchemaMigrations(db);
      expect(res).toEqual({
        fromVersion: 10,
        toVersion: SCHEMA_VERSION,
        applied: [11, 12, 13, 14, 15, 16, 17],
      });
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

      const afterCols = (db.prepare("PRAGMA table_info(personas)").all() as { name: string }[]).map(
        (c) => c.name,
      );
      expect(afterCols).toContain("platform_models_json");

      const project = loadProject(db, projectId);
      project.personas.push({
        alias: "be",
        role: "backend",
        rules: ["Write tests"],
        repos: [],
        platform_models: { cursor: "claude-sonnet-4", codex: "gpt-5" },
      });
      saveProject(db, projectId, project);

      const reloaded = loadProject(db, projectId);
      expect(reloaded.personas.find((p) => p.alias === "be")?.platform_models).toEqual({
        cursor: "claude-sonnet-4",
        codex: "gpt-5",
      });

      expect(runSchemaMigrations(db)).toEqual({
        fromVersion: SCHEMA_VERSION,
        toVersion: SCHEMA_VERSION,
        applied: [],
      });
    } finally {
      db.close();
      await rmTemp(dir);
    }
  },
  slow(30_000),
);

it("migrates v11 DB missing retention columns to v12 idempotently", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE epics(id TEXT); INSERT INTO epics VALUES ('e1'); CREATE TABLE tasks(id TEXT); INSERT INTO tasks VALUES ('t1'); CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); PRAGMA user_version=11",
    );
    const res = runSchemaMigrations(db);
    expect(res).toEqual({
      fromVersion: 11,
      toVersion: SCHEMA_VERSION,
      applied: [12, 13, 14, 15, 16, 17],
    });
    expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT id, summary_json, archived_at FROM epics").all()).toEqual([
      { id: "e1", summary_json: null, archived_at: null },
    ]);
    expect(db.prepare("SELECT id, archived_at FROM tasks").all()).toEqual([
      { id: "t1", archived_at: null },
    ]);
    expect(runSchemaMigrations(db)).toEqual({
      fromVersion: SCHEMA_VERSION,
      toVersion: SCHEMA_VERSION,
      applied: [],
    });
  } finally {
    db.close();
  }
});

it("migrates v12 to v13 idempotently, creates composite indexes, and backfills epic_summary_fts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catenext-v13-"));
  const dbPath = join(dir, "state.sqlite");
  const { projectId, epicId } = createV1Database(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    runSchemaMigrations(db, { targetVersion: 12 });
    expect(getSchemaVersion(db)).toBe(12);

    const summary = {
      version: 1,
      updated_at: "2026-11-29T00:00:00.000Z",
      source_task_count: 2,
      done_task_count: 2,
      overview: "Adopted Schema v13 composite indexes and FTS5 backfill",
      key_decisions: ["Use FTS5 unicode61 for epic_summary_fts"],
      task_refs: [
        {
          task_id: "00000000-0000-4000-8000-000000000001",
          title: "Implement v13 migration",
          status: "DONE",
          commit_sha: "abc1234",
          branch: "feat/v13",
        },
      ],
      outcomes: ["Reduced query latency"],
      unresolved_risks: ["Fallback when FTS5 is absent"],
      byte_length: 320,
    };
    db.prepare("UPDATE epics SET summary_json = ? WHERE project_id = ? AND id = ?").run(
      JSON.stringify(summary),
      projectId,
      epicId,
    );

    const res = runSchemaMigrations(db);
    expect(res).toEqual({
      fromVersion: 12,
      toVersion: SCHEMA_VERSION,
      applied: [13, 14, 15, 16, 17],
    });
    expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "idx_epics_project_archived",
        "idx_tasks_project_epic_archived",
        "idx_tasks_project_archived_status",
        "idx_embedding_chunks_project_model",
      ]),
    );

    const ftsHits = db
      .prepare("SELECT epic_id, overview FROM epic_summary_fts WHERE epic_summary_fts MATCH ?")
      .all("unicode61") as Array<{ epic_id: string; overview: string }>;
    expect(ftsHits).toEqual([
      {
        epic_id: epicId,
        overview: "Adopted Schema v13 composite indexes and FTS5 backfill",
      },
    ]);

    expect(runSchemaMigrations(db)).toEqual({
      fromVersion: SCHEMA_VERSION,
      toVersion: SCHEMA_VERSION,
      applied: [],
    });
  } finally {
    db.close();
    await rmTemp(dir);
  }
});

describe("schema v15 personas.platform_display_names_json", () => {
  const personaCols = (db: DatabaseSync): string[] =>
    (db.prepare("PRAGMA table_info(personas)").all() as { name: string }[]).map((c) => c.name);

  it("fresh schema and v14 -> v15 upgrade yield the same personas columns, idempotently", () => {
    const fresh = new DatabaseSync(":memory:");
    runSchemaMigrations(fresh);
    const upgraded = new DatabaseSync(":memory:");
    runSchemaMigrations(upgraded, { targetVersion: 14 });
    // Fresh-schema DDL already creates the column; simulate a real v14 database without it.
    upgraded.exec("ALTER TABLE personas DROP COLUMN platform_display_names_json");
    expect(personaCols(upgraded)).not.toContain("platform_display_names_json");
    expect(runSchemaMigrations(upgraded)).toEqual({
      fromVersion: 14,
      toVersion: SCHEMA_VERSION,
      applied: [15, 16, 17],
    });
    expect(personaCols(upgraded)).toEqual(personaCols(fresh));
    expect(personaCols(fresh)).toContain("platform_display_names_json");
    expect(runSchemaMigrations(upgraded).applied).toEqual([]);
    fresh.close();
    upgraded.close();
  });

  it("roundtrips platform_display_names through saveProject/loadProject", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-v15-"));
    const dbPath = join(dir, "state.sqlite");
    const { projectId } = createV1Database(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      runSchemaMigrations(db);
      const project = loadProject(db, projectId);
      project.personas.push({
        alias: "be",
        role: "backend",
        rules: [],
        repos: [],
        platform_display_names: { "claude-code": "Backend Ace" },
      });
      saveProject(db, projectId, project);
      expect(
        loadProject(db, projectId).personas.find((p) => p.alias === "be")?.platform_display_names,
      ).toEqual({ "claude-code": "Backend Ace" });
    } finally {
      db.close();
      await rmTemp(dir);
    }
  });
});

describe("schema v16 symbols_fts", () => {
  const seedSymbols = (db: DatabaseSync): void => {
    db.exec(`
      INSERT INTO projects (id, created_at) VALUES ('p1', '2026-01-01T00:00:00.000Z');
      INSERT INTO projects (id, created_at) VALUES ('p2', '2026-01-01T00:00:00.000Z');
      INSERT INTO files (id, project_id, path) VALUES (1, 'p1', 'src/a.ts');
      INSERT INTO files (id, project_id, path) VALUES (2, 'p2', 'src/b.ts');
      INSERT INTO symbols (id, project_id, file_id, name, kind, line)
        VALUES (10, 'p1', 1, 'parseUserId', 'function', 3);
      INSERT INTO symbols (id, project_id, file_id, name, kind, line)
        VALUES (11, 'p1', 1, 'load_task_events', 'function', 9);
      INSERT INTO symbols (id, project_id, file_id, name, kind, line)
        VALUES (12, 'p2', 2, 'HTTPServerV2', 'class', 1);
    `);
  };
  const match = (db: DatabaseSync, projectId: string, query: string): number[] =>
    (
      db
        .prepare(
          "SELECT rowid AS id FROM symbols_fts WHERE symbols_fts MATCH ? AND project_id = ? ORDER BY rowid",
        )
        .all(query, projectId) as { id: number }[]
    ).map((r) => r.id);
  const ftsCount = (db: DatabaseSync): number =>
    (db.prepare("SELECT COUNT(*) AS n FROM symbols_fts").get() as { n: number }).n;

  it("splits camelCase, PascalCase acronyms, snake_case and digits into tokens", () => {
    expect(symbolSearchTokens("parseUserId")).toBe("parseuserid parse user id");
    expect(symbolSearchTokens("load_task_events")).toBe("load_task_events load task events");
    expect(symbolSearchTokens("HTTPServerV2")).toBe("httpserverv2 http server v 2");
    expect(symbolSearchTokens("x")).toBe("x");
    expect(symbolSearchTokens("")).toBe("");
  });

  it("fresh init at SCHEMA_VERSION creates an empty symbols_fts", () => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(runSchemaMigrations(db)).toEqual({
        fromVersion: 0,
        toVersion: SCHEMA_VERSION,
        applied: [],
      });
      expect(SCHEMA_VERSION).toBe(17);
      expect(hasSymbolsFts(db)).toBe(true);
      expect(ftsCount(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("v15 -> v16 upgrade creates symbols_fts and backfills existing symbols", () => {
    const db = new DatabaseSync(":memory:");
    try {
      runSchemaMigrations(db, { targetVersion: 15 });
      expect(hasSymbolsFts(db)).toBe(false);
      seedSymbols(db);

      expect(runSchemaMigrations(db)).toEqual({
        fromVersion: 15,
        toVersion: SCHEMA_VERSION,
        applied: [16, 17],
      });
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(hasSymbolsFts(db)).toBe(true);
      expect(ftsCount(db)).toBe(3);

      const row = db
        .prepare("SELECT project_id, name, kind, tokens FROM symbols_fts WHERE rowid = 10")
        .get() as { project_id: string; name: string; kind: string; tokens: string };
      expect(row).toEqual({
        project_id: "p1",
        name: "parseUserId",
        kind: "function",
        tokens: "parseuserid parse user id",
      });

      expect(match(db, "p1", "user")).toEqual([10]);
      expect(match(db, "p1", "tokens:task AND tokens:events")).toEqual([11]);
      expect(match(db, "p1", "parse*")).toEqual([10]);
      expect(match(db, "p2", "server")).toEqual([12]);
      // Project scoping: p2 symbol never leaks into p1.
      expect(match(db, "p1", "server")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("repeated migration and backfill are idempotent", () => {
    const db = new DatabaseSync(":memory:");
    try {
      runSchemaMigrations(db, { targetVersion: 15 });
      seedSymbols(db);
      runSchemaMigrations(db);
      expect(runSchemaMigrations(db)).toEqual({
        fromVersion: SCHEMA_VERSION,
        toVersion: SCHEMA_VERSION,
        applied: [],
      });
      expect(ftsCount(db)).toBe(3);

      const v16 = SCHEMA_MIGRATIONS.find((m) => m.version === 16);
      expect(v16).toBeDefined();
      v16?.up(db);
      v16?.up(db);
      expect(ftsCount(db)).toBe(3);
      expect(tryEnableSymbolsFts(db)).toBe(true);
      expect(backfillSymbolsFts(db)).toBe(3);
      expect(ftsCount(db)).toBe(3);
      expect(match(db, "p1", "id")).toEqual([10]);
    } finally {
      db.close();
    }
  });

  it("backfill returns 0 without touching state when symbols_fts is absent", () => {
    const db = new DatabaseSync(":memory:");
    try {
      runSchemaMigrations(db, { targetVersion: 15 });
      seedSymbols(db);
      expect(backfillSymbolsFts(db)).toBe(0);
      expect(hasSymbolsFts(db)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("schema v14 graph FK indexes", () => {
  const GRAPH_INDEXES = [
    "idx_symbols_file",
    "idx_edges_from_file",
    "idx_edges_to_file",
    "idx_edges_from_symbol",
    "idx_edges_to_symbol",
  ];
  const indexSet = (db: DatabaseSync): Set<string> =>
    new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
          name: string;
        }[]
      ).map((r) => r.name),
    );

  it("fresh schema and v13 -> v14 upgrade yield the same graph index set", () => {
    const fresh = new DatabaseSync(":memory:");
    runSchemaMigrations(fresh);
    const upgraded = new DatabaseSync(":memory:");
    runSchemaMigrations(upgraded, { targetVersion: 13 });
    upgraded.exec(
      "CREATE INDEX IF NOT EXISTS idx_files_path ON files(project_id, path); CREATE INDEX IF NOT EXISTS idx_task_deps_project_task ON task_deps(project_id, task_id);",
    );
    const res = runSchemaMigrations(upgraded);
    expect(res).toEqual({ fromVersion: 13, toVersion: SCHEMA_VERSION, applied: [14, 15, 16, 17] });
    for (const db of [fresh, upgraded]) {
      const idx = indexSet(db);
      for (const name of GRAPH_INDEXES) {
        expect(idx.has(name)).toBe(true);
      }
      expect(idx.has("idx_files_path")).toBe(false);
      expect(idx.has("idx_task_deps_project_task")).toBe(false);
    }
    fresh.close();
    upgraded.close();
  });

  it("uses indexes for per-file symbol/edge deletes", () => {
    const db = new DatabaseSync(":memory:");
    runSchemaMigrations(db);
    const plan = (sql: string): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
        .map((r) => r.detail)
        .join("\n");
    expect(plan("DELETE FROM edges WHERE project_id = 'p' AND from_file_id = 1")).toContain(
      "idx_edges_from_file",
    );
    expect(plan("DELETE FROM edges WHERE project_id = 'p' AND to_file_id = 1")).toContain(
      "idx_edges_to_file",
    );
    expect(plan("DELETE FROM symbols WHERE project_id = 'p' AND file_id = 1")).toContain(
      "idx_symbols_file",
    );
    expect(plan("DELETE FROM edges WHERE from_symbol_id = 1")).toContain("idx_edges_from_symbol");
    expect(plan("UPDATE edges SET to_symbol_id = NULL WHERE to_symbol_id = 1")).toContain(
      "idx_edges_to_symbol",
    );
    db.close();
  });
});
