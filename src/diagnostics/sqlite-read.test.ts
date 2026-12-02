import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSqliteSnapshot, withTempSnapshot } from "./sqlite-read.js";

describe("sqlite-read snapshot helpers", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "catenext-sqlite-read-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads a closed WAL database via readSqliteSnapshot without leaving sidecars", async () => {
    const dbPath = join(root, "state.db");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
    db.exec("INSERT INTO items (name) VALUES ('alpha');");
    db.close();

    const rows = await readSqliteSnapshot(dbPath, (snap) =>
      snap.prepare("SELECT name FROM items").all(),
    );
    expect(rows).toEqual([{ name: "alpha" }]);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
  });

  it("reads a WAL-normalized buffer via withTempSnapshot (Node < 24 fallback)", async () => {
    const dbPath = join(root, "state.db");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
    db.exec("INSERT INTO items (name) VALUES ('beta');");
    db.close();

    const buf = Buffer.from(await readFile(dbPath));
    if (buf[18] === 2 && buf[19] === 2) {
      buf[18] = 1;
      buf[19] = 1;
    }

    const rows = await withTempSnapshot(buf, (snap) =>
      snap.prepare("SELECT name FROM items").all(),
    );
    expect(rows).toEqual([{ name: "beta" }]);
  });
});
