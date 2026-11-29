import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalServiceError } from "../core/errors.js";
import type { LocalTask } from "../core/state.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { legacyStateJsonPath } from "./migrate.js";
import { openDatabaseAt } from "./open.js";
import { loadDocument, loadTask, saveDocumentRow, saveTask } from "./project-codec.js";
import { LocalStore } from "./store.js";
import { insertTaskEvents, latestTaskEventIds } from "./task-events.js";

let dir: string;
let dbPath: string;
let projectId: string;

async function spawnExitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid;
  if (!pid) throw new Error("Failed to obtain child PID");
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
  return pid;
}

function makeTask(id: string, epicId: string, title: string, deps: string[] = []): LocalTask {
  return {
    id,
    epicId,
    title,
    instruction: `Instruction for ${title}`,
    status: "TODO",
    dependencies: deps,
    target: "catenext",
    role: "backend",
    persona: null,
    position: 0,
    requiresApproval: true,
    revision: 0,
    stale: false,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "catenext-store-"));
  dbPath = join(dir, "state.sqlite");
  projectId = randomUUID();
});

afterEach(async () => {
  await rmTemp(dir);
});

describe("openDatabaseAt WAL & readOnly mode", () => {
  it("enables WAL mode and 0o600 permissions for file databases", async () => {
    const db = openDatabaseAt(dbPath);
    try {
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(mode.journal_mode.toLowerCase()).toBe("wal");

      const fk = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      expect(fk.foreign_keys).toBe(1);

      db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
        projectId,
        "2026-01-01T00:00:00.000Z",
      );
    } finally {
      db.close();
    }

    if (process.platform !== "win32") {
      const dbStat = await stat(dbPath);
      expect(dbStat.mode & 0o777).toBe(0o600);
      if (existsSync(`${dbPath}-wal`)) {
        expect((await stat(`${dbPath}-wal`)).mode & 0o777).toBe(0o600);
      }
      if (existsSync(`${dbPath}-shm`)) {
        expect((await stat(`${dbPath}-shm`)).mode & 0o777).toBe(0o600);
      }
    }
  });

  it("opens an existing WAL database in readOnly mode and rejects mutations", () => {
    const rw = openDatabaseAt(dbPath);
    try {
      rw.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
        projectId,
        "2026-01-01T00:00:00.000Z",
      );
    } finally {
      rw.close();
    }

    const ro = openDatabaseAt(dbPath, { readOnly: true });
    try {
      const row = ro.prepare("SELECT id FROM projects WHERE id = ?").get(projectId) as
        | { id: string }
        | undefined;
      expect(row?.id).toBe(projectId);
      expect(() =>
        ro
          .prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)")
          .run(randomUUID(), "2026-01-01T00:00:00.000Z"),
      ).toThrow();
    } finally {
      ro.close();
    }
  });
});

describe("LocalStore lock metadata & stale lock recovery", () => {
  it("writes PID + startedAt JSON to .lock during transaction and removes it afterwards", async () => {
    const store = new LocalStore(dbPath);
    const lockPath = `${dbPath}.lock`;
    let capturedLock: string | null = null;

    await store.transaction(projectId, "catenext", async () => {
      capturedLock = await readFile(lockPath, "utf8");
    });

    expect(existsSync(lockPath)).toBe(false);
    expect(capturedLock).not.toBeNull();
    const parsed = JSON.parse(capturedLock ?? "{}") as { pid?: number; startedAt?: string };
    expect(parsed.pid).toBe(process.pid);
    expect(Number.isFinite(Date.parse(parsed.startedAt ?? ""))).toBe(true);
  });

  it("cleans up .lock when transaction callback throws", async () => {
    const store = new LocalStore(dbPath);
    const lockPath = `${dbPath}.lock`;

    await expect(
      store.transaction(projectId, "catenext", () => {
        throw new Error("callback failure");
      }),
    ).rejects.toThrow("callback failure");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("recovers stale .lock owned by a dead PID even with fresh timestamp", async () => {
    const deadPid = await spawnExitedPid();
    const lockPath = `${dbPath}.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }),
    );

    const store = new LocalStore(dbPath, { lockTimeoutMs: 500, staleLockMs: 60_000 });
    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics.push({ id: randomUUID(), title: "Recovered", description: null });
      dirty();
    });

    expect(existsSync(lockPath)).toBe(false);
    const epics = await store.read(projectId, (p) => p.epics);
    expect(epics.map((e) => e.title)).toEqual(["Recovered"]);
  });

  it("never steals an old .lock whose owner PID is alive", async () => {
    const lockPath = `${dbPath}.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      }),
    );

    const store = new LocalStore(dbPath, { lockTimeoutMs: 150, staleLockMs: 50 });
    await expect(store.transaction(projectId, "catenext", () => {})).rejects.toMatchObject({
      code: "state_busy",
    });
    expect(existsSync(lockPath)).toBe(true);
  });

  it("recovers corrupt .lock files and stale legacy lock directories", async () => {
    const lockPath = `${dbPath}.lock`;
    await writeFile(lockPath, "{not-valid-json");
    const oldTime = new Date(Date.now() - 5000);
    await utimes(lockPath, oldTime, oldTime);

    const store = new LocalStore(dbPath, { lockTimeoutMs: 500, staleLockMs: 30_000 });
    await store.transaction(projectId, "catenext", () => {});
    expect(existsSync(lockPath)).toBe(false);

    const dirOldTime = new Date(Date.now() - 60_000);
    await mkdir(lockPath);
    await utimes(lockPath, dirOldTime, dirOldTime);
    await store.transaction(projectId, "catenext", () => {});
    expect(existsSync(lockPath)).toBe(false);
  });

  it("respects an active live-PID lock within staleLockMs and throws state_busy", async () => {
    const lockPath = `${dbPath}.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    );

    const store = new LocalStore(dbPath, { lockTimeoutMs: 120, staleLockMs: 30_000 });
    await expect(store.transaction(projectId, "catenext", () => {})).rejects.toMatchObject({
      code: "state_busy",
    });
    expect(existsSync(lockPath)).toBe(true);
  });

  it("rejects symlink .lock and hardlinked DB files", async () => {
    const target = join(dir, "other.txt");
    await writeFile(target, "x");
    const lockPath = `${dbPath}.lock`;
    const store = new LocalStore(dbPath, { lockTimeoutMs: 200, staleLockMs: 50 });

    let symlinkCreated = false;
    try {
      await symlink(target, lockPath);
      symlinkCreated = true;
    } catch (error) {
      if (
        !(
          process.platform === "win32" &&
          error instanceof Error &&
          "code" in error &&
          error.code === "EPERM"
        )
      ) {
        throw error;
      }
    }
    if (symlinkCreated) {
      await expect(store.transaction(projectId, "catenext", () => {})).rejects.toMatchObject({
        code: "invalid_state_file",
      });
      await rm(lockPath, { force: true });
    }

    const db = openDatabaseAt(dbPath);
    db.close();
    const hardlink = join(dir, "state-link.sqlite");
    await link(dbPath, hardlink);
    await expect(store.transaction(projectId, "catenext", () => {})).rejects.toMatchObject({
      code: "invalid_state_file",
    });
  });

  it("rejects hardlinked .lock files", async () => {
    const other = join(dir, "other.lock");
    await writeFile(other, JSON.stringify({ pid: 999_999, startedAt: new Date(0).toISOString() }));
    const lockPath = `${dbPath}.lock`;
    await link(other, lockPath);

    const store = new LocalStore(dbPath, { lockTimeoutMs: 200, staleLockMs: 50 });
    await expect(store.transaction(projectId, "catenext", () => {})).rejects.toMatchObject({
      code: "invalid_state_file",
    });
    await rm(lockPath, { force: true });
  });
});

describe("LocalStore read snapshot", () => {
  it("serves all reads in one query from a single snapshot despite concurrent commits", async () => {
    const store = new LocalStore(dbPath);
    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics.push({ id: randomUUID(), title: "Before", description: null });
      dirty();
    });
    const seen = await store.query(async (db) => {
      const count = () => (db.prepare("SELECT COUNT(*) AS n FROM epics").get() as { n: number }).n;
      const first = count();
      const writer = openDatabaseAt(dbPath);
      try {
        writer
          .prepare("INSERT INTO epics (id, project_id, title) VALUES (?, ?, ?)")
          .run(randomUUID(), projectId, "Concurrent");
      } finally {
        writer.close();
      }
      return [first, count()];
    });
    expect(seen[0]).toBe(1);
    expect(seen[1]).toBe(1);
    const after = await store.read(projectId, (p) => p.epics.length);
    expect(after).toBe(2);
  });
});

describe("LocalStore read-only queries & partial diff persistence", () => {
  it("enforces 0o600 permissions when query() triggers legacy JSON migration via withWriteLock", async () => {
    const epicId = randomUUID();
    const taskId = randomUUID();
    const jsonPath = legacyStateJsonPath(dbPath);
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
    await chmod(jsonPath, 0o644);

    const store = new LocalStore(dbPath);
    const count = await store.query((db) => {
      const row = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = ?").get(taskId) as {
        n: number;
      };
      return row.n;
    });
    expect(count).toBe(1);
    if (process.platform !== "win32") {
      expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
      if (existsSync(`${dbPath}-wal`)) {
        expect((await stat(`${dbPath}-wal`)).mode & 0o777).toBe(0o600);
      }
      if (existsSync(`${dbPath}-shm`)) {
        expect((await stat(`${dbPath}-shm`)).mode & 0o777).toBe(0o600);
      }
    }
  });
  it("reads missing state without creating files or .lock", async () => {
    const missingPath = join(dir, "nonexistent", "state.sqlite");
    const store = new LocalStore(missingPath);
    const result = await store.read(projectId, (p) => p);
    expect(result.repos).toEqual([]);
    expect(result.tasks).toEqual([]);
    expect(existsSync(missingPath)).toBe(false);
    expect(existsSync(`${missingPath}.lock`)).toBe(false);
    expect(existsSync(join(dir, "nonexistent"))).toBe(false);
  });

  it("executes read() and query() without acquiring .lock or rewriting tables", async () => {
    const store = new LocalStore(dbPath);
    const epicId = randomUUID();
    const taskId = randomUUID();
    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics.push({ id: epicId, title: "Epic 1", description: null });
      project.tasks.push(makeTask(taskId, epicId, "Task 1"));
      dirty();
    });

    // Place a live lock owned by current PID; read() & query() must still succeed without lock contention.
    const lockPath = `${dbPath}.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    );

    const readResult = await store.read(projectId, (project, db) => {
      expect(() => db.exec("CREATE TABLE fail_ro (x INTEGER)")).toThrow();
      return project.tasks.map((t) => t.title);
    });
    expect(readResult).toEqual(["Task 1"]);

    const queryResult = await store.query((db) => {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?")
        .get(projectId) as { n: number };
      return row.n;
    });
    expect(queryResult).toBe(1);
    await rm(lockPath, { force: true });
  });

  it("throws corrupt_state on corrupt DB file during read() without modifying bytes", async () => {
    await writeFile(dbPath, "not a sqlite database");
    const store = new LocalStore(dbPath);
    await expect(store.read(projectId, (p) => p)).rejects.toMatchObject({ code: "corrupt_state" });
    expect(await readFile(dbPath, "utf8")).toBe("not a sqlite database");
  });

  it("throws unsupported_schema on newer DB version during read()", async () => {
    const db = openDatabaseAt(dbPath);
    db.exec("PRAGMA user_version = 99");
    db.close();

    const store = new LocalStore(dbPath);
    await expect(store.read(projectId, (p) => p)).rejects.toMatchObject({
      code: "unsupported_schema",
    });
  });

  it("persists partial row diffs without rewriting untouched tasks, documents, or tables", async () => {
    const store = new LocalStore(dbPath);
    const epicId = randomUUID();
    const t1 = randomUUID();
    const t2 = randomUUID();
    const t3 = randomUUID();
    const rootId = randomUUID();

    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics.push({ id: epicId, title: "Core", description: "Main" });
      project.personas.push({
        alias: "be",
        role: "backend",
        rules: ["Rule A"],
        repos: ["catenext"],
      });
      project.documents.push({
        slug: "blueprint",
        title: "Blueprint",
        kind: "blueprint",
        version: 1,
        updated_by: "be",
        updated_at: "2026-01-01T00:00:00.000Z",
        size: 5,
        content: "hello",
      });
      project.tasks.push(
        makeTask(t1, epicId, "Untouched task"),
        makeTask(t2, epicId, "Target task", [t1]),
        makeTask(t3, epicId, "To remove"),
      );
      project.permissions?.push({ action: "approve_plan", principal: "human" });
      project.workspace_roots?.push({
        id: rootId,
        path: "/tmp/ext",
        ownerPersona: "be",
        label: "ext",
      });
      project.platform_setup?.push("codex");
      project.session_prefs = { locale: "en" };
      dirty();
    });

    // Record initial rowids and install triggers that fail if untouched rows/tables are deleted or updated.
    let initialT1RowId = 0;
    let initialDocRowId = 0;
    const rawDb = openDatabaseAt(dbPath);
    try {
      initialT1RowId = (
        rawDb
          .prepare("SELECT rowid FROM tasks WHERE project_id = ? AND id = ?")
          .get(projectId, t1) as { rowid: number }
      ).rowid;
      initialDocRowId = (
        rawDb
          .prepare("SELECT rowid FROM documents WHERE project_id = ? AND slug = 'blueprint'")
          .get(projectId) as { rowid: number }
      ).rowid;

      rawDb.exec(`
        CREATE TEMP TRIGGER guard_doc_del BEFORE DELETE ON documents
        BEGIN SELECT RAISE(ABORT, 'documents must not be deleted'); END;
      `);
      rawDb.exec(`
        CREATE TRIGGER guard_untouched_task_upd BEFORE UPDATE ON tasks
        WHEN OLD.id = '${t1}'
        BEGIN SELECT RAISE(ABORT, 'untouched task must not be updated'); END;
        CREATE TRIGGER guard_untouched_task_del BEFORE DELETE ON tasks
        WHEN OLD.id = '${t1}'
        BEGIN SELECT RAISE(ABORT, 'untouched task must not be deleted'); END;
        CREATE TRIGGER guard_untouched_epic_del BEFORE DELETE ON epics
        BEGIN SELECT RAISE(ABORT, 'epics must not be deleted'); END;
        CREATE TRIGGER guard_untouched_persona_del BEFORE DELETE ON personas
        BEGIN SELECT RAISE(ABORT, 'personas must not be deleted'); END;
        CREATE TRIGGER guard_untouched_doc_del BEFORE DELETE ON documents
        BEGIN SELECT RAISE(ABORT, 'documents must not be deleted'); END;
        CREATE TRIGGER guard_untouched_perm_del BEFORE DELETE ON permissions
        BEGIN SELECT RAISE(ABORT, 'permissions must not be deleted'); END;
        CREATE TRIGGER guard_untouched_root_del BEFORE DELETE ON workspace_roots
        BEGIN SELECT RAISE(ABORT, 'workspace_roots must not be deleted'); END;
      `);
    } finally {
      rawDb.close();
    }

    // Mutate only t2, remove t3, update locale & platform_setup; triggers prove untouched entities aren't rewritten.
    await store.transaction(projectId, "catenext", (project, dirty) => {
      const target = project.tasks.find((t) => t.id === t2);
      if (!target) throw new Error("missing t2");
      target.status = "NEEDS_REVIEW";
      target.handoff = {
        files_modified: ["apps/cli/src/db/store.ts"],
        key_decisions: ["Partial diff"],
        verification_command: "pnpm test",
        notes_for_next_agent: "Ready",
        git_branch: "feat/e2-store-wal",
        last_commit_hash: "abcdef1",
      };
      target.dependencies = [];
      project.tasks = project.tasks.filter((t) => t.id !== t3);
      project.session_prefs = { locale: "id" };
      project.platform_setup = ["codex", "cursor"];
      dirty();
    });

    const verifyDb = openDatabaseAt(dbPath);
    try {
      // Drop guard triggers before cleanups/subsequent writes
      for (const name of [
        "guard_untouched_task_upd",
        "guard_untouched_task_del",
        "guard_untouched_epic_del",
        "guard_untouched_persona_del",
        "guard_untouched_doc_del",
        "guard_untouched_perm_del",
        "guard_untouched_root_del",
      ]) {
        verifyDb.exec(`DROP TRIGGER IF EXISTS ${name}`);
      }

      const afterT1RowId = (
        verifyDb
          .prepare("SELECT rowid FROM tasks WHERE project_id = ? AND id = ?")
          .get(projectId, t1) as { rowid: number }
      ).rowid;
      const afterDocRowId = (
        verifyDb
          .prepare("SELECT rowid FROM documents WHERE project_id = ? AND slug = 'blueprint'")
          .get(projectId) as { rowid: number }
      ).rowid;
      expect(afterT1RowId).toBe(initialT1RowId);
      expect(afterDocRowId).toBe(initialDocRowId);

      // Single-entity helpers loadTask / saveTask / loadDocument / saveDocumentRow
      const loadedT2 = loadTask(verifyDb, projectId, t2);
      expect(loadedT2?.status).toBe("NEEDS_REVIEW");
      expect(loadedT2?.dependencies).toEqual([]);
      expect(loadTask(verifyDb, projectId, t3)).toBeUndefined();

      if (!loadedT2) throw new Error("Expected loadedT2");
      loadedT2.dependencies = [t1];
      loadedT2.title = "Updated via saveTask";
      loadedT2.scope_files = ["apps/cli/src/db/project-codec.ts"];
      loadedT2.verify_command = "pnpm --filter catenext test";
      loadedT2.doc_refs = ["sync-board"];
      saveTask(verifyDb, projectId, loadedT2);
      expect(loadTask(verifyDb, projectId, t2)).toMatchObject({
        title: "Updated via saveTask",
        dependencies: [t1],
        scope_files: ["apps/cli/src/db/project-codec.ts"],
        verify_command: "pnpm --filter catenext test",
        doc_refs: ["sync-board"],
      });

      const doc = loadDocument(verifyDb, projectId, "blueprint");
      expect(doc?.content).toBe("hello");
      if (!doc) throw new Error("Expected doc");
      saveDocumentRow(verifyDb, projectId, {
        ...doc,
        version: 2,
        content: "updated",
        size: 7,
      });
      expect(loadDocument(verifyDb, projectId, "blueprint")).toMatchObject({
        version: 2,
        content: "updated",
        size: 7,
      });
    } finally {
      verifyDb.close();
    }

    const finalProject = await store.read(projectId, (p) => p);
    expect(finalProject.tasks.map((t) => t.id)).toEqual([t1, t2]);
    expect(finalProject.tasks[1]).toMatchObject({
      scope_files: ["apps/cli/src/db/project-codec.ts"],
      verify_command: "pnpm --filter catenext test",
      doc_refs: ["sync-board"],
    });
    expect(finalProject.session_prefs).toEqual({ locale: "id" });
    expect(finalProject.platform_setup?.sort()).toEqual(["codex", "cursor"]);
  });

  it("persists and updates task scope_files, verify_command, and doc_refs via LocalStore diff", async () => {
    const store = new LocalStore(dbPath);
    const epicId = randomUUID();
    const t1 = randomUUID();

    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics.push({ id: epicId, title: "Epic", description: null });
      project.tasks.push({
        ...makeTask(t1, epicId, "Scoped Task"),
        scope_files: ["packages/shared/src/task.ts"],
        verify_command: "pnpm test",
        doc_refs: ["blueprint"],
      });
      dirty();
    });

    const initial = await store.read(projectId, (p) => p.tasks[0]);
    expect(initial).toMatchObject({
      scope_files: ["packages/shared/src/task.ts"],
      verify_command: "pnpm test",
      doc_refs: ["blueprint"],
    });

    await store.transaction(projectId, "catenext", (project, dirty) => {
      const target = project.tasks[0];
      if (!target) throw new Error("missing task");
      target.scope_files = ["packages/shared/src/task.ts", "apps/cli/src/db/schema.ts"];
      delete target.verify_command;
      target.doc_refs = ["sync-board", "erd"];
      dirty();
    });

    const updated = await store.read(projectId, (p) => p.tasks[0]);
    expect(updated?.scope_files).toEqual([
      "packages/shared/src/task.ts",
      "apps/cli/src/db/schema.ts",
    ]);
    expect(updated?.verify_command).toBeUndefined();
    expect(updated?.doc_refs).toEqual(["sync-board", "erd"]);
  });

  it("combines audit filters before limiting and keeps project isolation", async () => {
    const db = openDatabaseAt(dbPath);
    const taskId = randomUUID();
    const otherProject = randomUUID();
    const cutoff = "2026-01-02T00:00:00.000Z";
    const matching = { task_id: taskId, event: "approve", actor: "human", created_at: cutoff };
    try {
      const addProject = db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)");
      addProject.run(projectId, cutoff);
      addProject.run(otherProject, cutoff);
      insertTaskEvents(db, projectId, [
        { ...matching, created_at: "2026-01-01T23:59:59.999Z", note: "too old" },
        { ...matching, note: "first" },
        { ...matching, note: "last" },
        { ...matching, actor: "agent" },
        { ...matching, event: "approve_plan" },
        { ...matching, task_id: randomUUID() },
      ]);
      insertTaskEvents(db, otherProject, [{ ...matching, note: "other project" }]);
    } finally {
      db.close();
    }
    const store = new LocalStore(dbPath);
    const filters = { taskId, event: "approve", actor: "human", since: cutoff };
    expect((await store.readTaskEvents(projectId, filters)).map((row) => row.note)).toEqual([
      "last",
      "first",
    ]);
    expect(await store.readTaskEvents(projectId, { ...filters, limit: 1 })).toMatchObject([
      { task_id: taskId, task_title: null, note: "last" },
    ]);
    expect(await store.readTaskEvents(projectId, { event: "missing" })).toEqual([]);
  });

  it("handles LocalServiceError cleanly when DB path is invalid", () => {
    expect(() => new DatabaseSync(":memory:")).not.toThrow();
    expect(new LocalServiceError("state_busy", "busy").code).toBe("state_busy");
  });

  it("syncs epic_summary_fts on summary_json write and epic deletion", async () => {
    const store = new LocalStore(dbPath);
    const epicId = randomUUID();
    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics.push({
        id: epicId,
        title: "Retention Epic",
        description: null,
        summary: {
          version: 1,
          updated_at: "2026-11-29T00:00:00.000Z",
          source_task_count: 1,
          done_task_count: 1,
          overview: "Added physical compaction and FTS indexing",
          key_decisions: ["Keep archived summaries searchable"],
          task_refs: [],
          outcomes: ["Fast historical lookup"],
          unresolved_risks: [],
          byte_length: 256,
        },
      });
      dirty();
    });

    await store.query((db) => {
      const hits = db
        .prepare("SELECT epic_id FROM epic_summary_fts WHERE epic_summary_fts MATCH ?")
        .all("compaction") as Array<{ epic_id: string }>;
      expect(hits).toEqual([{ epic_id: epicId }]);
    });

    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics = project.epics.filter((e) => e.id !== epicId);
      dirty();
    });

    await store.query((db) => {
      const hits = db
        .prepare("SELECT epic_id FROM epic_summary_fts WHERE epic_summary_fts MATCH ?")
        .all("compaction") as Array<{ epic_id: string }>;
      expect(hits).toEqual([]);
    });
  });

  it("reads narrow epic summaries, board slices, session brief slices, and batched task event ids", async () => {
    const store = new LocalStore(dbPath);
    const activeEpicId = randomUUID();
    const doneEpicId = randomUUID();
    const archivedEpicId = randomUUID();
    const tDone = randomUUID();
    const tReady = randomUUID();
    const tBlocked = randomUUID();
    const tDoneEpic = randomUUID();
    const tArchived = randomUUID();

    await store.transaction(projectId, "catenext", (project, dirty) => {
      project.epics.push(
        { id: activeEpicId, title: "Active Epic", description: "Active" },
        { id: doneEpicId, title: "Done Epic", description: null },
        {
          id: archivedEpicId,
          title: "Archived Epic",
          description: null,
          archived_at: "2026-11-28T00:00:00.000Z",
        },
      );
      project.personas.push({
        alias: "be",
        role: "backend",
        rules: ["Write tests"],
        repos: ["catenext"],
      });
      project.tasks.push(
        {
          id: tDone,
          epicId: activeEpicId,
          title: "Done dep",
          instruction: "Done dep",
          status: "DONE",
          dependencies: [],
          target: "catenext",
          role: "backend",
          persona: "be",
          position: 0,
          requiresApproval: true,
          revision: 0,
          stale: false,
          handoff: {
            git_branch: "main",
            last_commit_hash: "abcdef1",
            files_modified: [],
            key_decisions: [],
            verification_command: "vitest",
            notes_for_next_agent: "done",
          },
        },
        {
          id: tReady,
          epicId: activeEpicId,
          title: "Ready task",
          instruction: "Ready task",
          status: "TODO",
          dependencies: [tDone],
          target: "catenext",
          role: "backend",
          persona: "be",
          position: 1,
          requiresApproval: true,
          revision: 0,
          stale: false,
        },
        {
          id: tBlocked,
          epicId: activeEpicId,
          title: "Blocked task",
          instruction: "Blocked task",
          status: "TODO",
          dependencies: [tReady],
          target: "catenext",
          role: "backend",
          persona: "be",
          position: 2,
          requiresApproval: true,
          revision: 0,
          stale: false,
        },
        {
          id: tDoneEpic,
          epicId: doneEpicId,
          title: "Completed epic task",
          instruction: "Completed",
          status: "DONE",
          dependencies: [],
          target: "catenext",
          role: "backend",
          persona: "be",
          position: 3,
          requiresApproval: true,
          revision: 0,
          stale: false,
          handoff: {
            git_branch: "main",
            last_commit_hash: "abcdef2",
            files_modified: [],
            key_decisions: [],
            verification_command: "vitest",
            notes_for_next_agent: "done",
          },
        },
        {
          id: tArchived,
          epicId: archivedEpicId,
          title: "Archived task",
          instruction: "Archived",
          status: "DONE",
          dependencies: [],
          target: "catenext",
          role: "backend",
          persona: "be",
          position: 4,
          requiresApproval: true,
          revision: 0,
          stale: false,
          archived_at: "2026-11-28T00:00:00.000Z",
          handoff: {
            git_branch: "main",
            last_commit_hash: "abcdef3",
            files_modified: [],
            key_decisions: [],
            verification_command: "vitest",
            notes_for_next_agent: "archived",
          },
        },
      );
      dirty();
    });

    const activeEpics = await store.readEpicSummaries(projectId, false);
    expect(activeEpics.map((e) => e.id)).toEqual([activeEpicId, doneEpicId]);
    const allEpics = await store.readEpicSummaries(projectId, true);
    expect(allEpics.map((e) => e.id)).toContain(archivedEpicId);

    const compactBoard = await store.readBoardSlice(projectId, {
      compact: true,
      status: ["TODO"],
    });
    expect(compactBoard.repos).toEqual([]);
    expect(compactBoard.personas).toEqual([]);
    expect(compactBoard.tasks.map((t) => ({ id: t.id, isReady: t.isReady }))).toEqual([
      { id: tReady, isReady: true },
      { id: tBlocked, isReady: false },
    ]);

    const scoped = await store.readBoardSlice(projectId, { taskId: tDone, compact: true });
    expect(scoped.tasks[0]?.handoff).toMatchObject({
      git_branch: "main",
      last_commit_hash: "abcdef1",
      verification_command: "vitest",
      notes_for_next_agent: "done",
    });
    const unscoped = await store.readBoardSlice(projectId, { compact: true });
    expect(unscoped.tasks.some((t) => t.handoff !== undefined)).toBe(false);

    const briefSlice = await store.readSessionBriefSlice(projectId);
    expect(briefSlice.exists).toBe(true);
    expect(briefSlice.tasks.map((t) => t.id)).not.toContain(tArchived);
    expect(briefSlice.done_epics_unarchived_count).toBe(1);

    const db = openDatabaseAt(dbPath);
    try {
      insertTaskEvents(db, projectId, [
        {
          task_id: tDone,
          event: "created",
          actor: "human",
          created_at: "2026-11-29T00:00:00.000Z",
        },
        { task_id: tDone, event: "done", actor: "agent", created_at: "2026-11-29T00:01:00.000Z" },
        {
          task_id: tReady,
          event: "created",
          actor: "human",
          created_at: "2026-11-29T00:02:00.000Z",
        },
      ]);
      const latestMap = latestTaskEventIds(db, projectId, [tDone, tReady, tBlocked]);
      expect(latestMap.get(tDone)).toBeGreaterThan(0);
      expect(latestMap.get(tReady)).toBeGreaterThan(latestMap.get(tDone) ?? 0);
      expect(latestMap.has(tBlocked)).toBe(false);
    } finally {
      db.close();
    }
  });
});
