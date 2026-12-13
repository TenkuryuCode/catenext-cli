import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { getSchemaVersion, runSchemaMigrations } from "./migrate.js";
import { openDatabaseAt, setSchemaUpgradeNotice } from "./open.js";
import { emptyExtendedProject, loadProject, saveProject } from "./project-codec.js";
import { SCHEMA_VERSION } from "./schema.js";
import { LocalStore, READ_ONLY_STORE_CODE } from "./store.js";

const OLD_SCHEMA = SCHEMA_VERSION - 1;

describe("reading an older database never migrates it", () => {
  let dir: string;
  let file: string;
  const projectId = randomUUID();

  /** Main file and WAL, as bytes: a read or a preview must leave both as they were. */
  const fingerprint = () =>
    ["", "-wal"].map((suffix) =>
      existsSync(file + suffix)
        ? createHash("sha256")
            .update(readFileSync(file + suffix))
            .digest("hex")
        : "-",
    );
  const versionOnDisk = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return getSchemaVersion(db);
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-readonly-"));
    file = join(dir, "catenext.sqlite");
    // A database as the previous release left it: one project, one schema version behind.
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    runSchemaMigrations(db, { targetVersion: OLD_SCHEMA });
    const project = emptyExtendedProject();
    project.epics.push({ id: randomUUID(), title: "Old epic", description: null });
    saveProject(db, projectId, project);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    expect(versionOnDisk()).toBe(OLD_SCHEMA);
  });

  afterEach(async () => {
    setSchemaUpgradeNotice(null);
    await rmTemp(dir);
  });

  it("answers queries from a migrated copy and leaves the file byte-identical", async () => {
    const notice = vi.fn();
    setSchemaUpgradeNotice(notice);
    const before = fingerprint();
    const store = new LocalStore(file);

    const titles = await store.query((db) => {
      expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
      return loadProject(db, projectId).epics.map((epic) => epic.title);
    });

    expect(titles).toEqual(["Old epic"]);
    expect(fingerprint()).toEqual(before);
    expect(versionOnDisk()).toBe(OLD_SCHEMA);
    expect(notice).not.toHaveBeenCalled();
  });

  it("lets inspect read an older schema instead of refusing it", async () => {
    const before = fingerprint();
    const count = await new LocalStore(file).inspect(
      (db) => loadProject(db, projectId).epics.length,
    );
    expect(count).toBe(1);
    expect(fingerprint()).toEqual(before);
    expect(versionOnDisk()).toBe(OLD_SCHEMA);
  });

  it("refuses every write in preview mode, so nothing is migrated", async () => {
    const before = fingerprint();
    const store = new LocalStore(file, { readOnly: true });

    await expect(store.writeRaw(() => undefined)).rejects.toMatchObject({
      code: READ_ONLY_STORE_CODE,
    });
    await expect(store.transaction(projectId, "repo", () => undefined)).rejects.toMatchObject({
      code: READ_ONLY_STORE_CODE,
    });
    expect(await store.query((db) => loadProject(db, projectId).epics.length)).toBe(1);
    expect(fingerprint()).toEqual(before);
    expect(versionOnDisk()).toBe(OLD_SCHEMA);
  });

  it("migrates on the first real write and reports it once", async () => {
    const notice = vi.fn();
    setSchemaUpgradeNotice(notice);
    const store = new LocalStore(file);

    await store.writeRaw(() => undefined);
    await store.writeRaw(() => undefined);

    expect(versionOnDisk()).toBe(SCHEMA_VERSION);
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith(OLD_SCHEMA, SCHEMA_VERSION);
  });

  it("does not report a new database as an upgrade", () => {
    const notice = vi.fn();
    setSchemaUpgradeNotice(notice);
    openDatabaseAt(join(dir, "new.sqlite")).close();
    expect(notice).not.toHaveBeenCalled();
  });

  it("still refuses a database from a newer release", async () => {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    await expect(new LocalStore(file).inspect(() => 1)).rejects.toMatchObject({
      code: "unsupported_schema",
    });
    await expect(new LocalStore(file).query(() => 1)).rejects.toMatchObject({
      code: "unsupported_schema",
    });
  });
});
