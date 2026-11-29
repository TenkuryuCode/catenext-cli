import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabaseAt } from "../db/open.js";

export function ensureProject(db: DatabaseSync, id: string): void {
  db.prepare("INSERT OR IGNORE INTO projects (id, created_at) VALUES (?, ?)").run(
    id,
    "2026-01-01T00:00:00.000Z",
  );
}

export function createGraphContext(prefix = "catenext-graph-") {
  let root = "";
  let dbPath = "";
  let projectId = "";

  return {
    get root() {
      return root;
    },
    get dbPath() {
      return dbPath;
    },
    get projectId() {
      return projectId;
    },
    async setup() {
      root = await mkdtemp(join(tmpdir(), prefix));
      dbPath = join(root, "state.sqlite");
      projectId = randomUUID();
      const db = openDatabaseAt(dbPath);
      try {
        ensureProject(db, projectId);
      } finally {
        db.close();
      }
    },
    async teardown() {
      if (root) await rm(root, { recursive: true, force: true });
    },
  };
}
