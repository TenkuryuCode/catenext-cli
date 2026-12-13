import type { DatabaseSync } from "node:sqlite";
import { VersionedEpicSummarySchema } from "../core/state.js";
import {
  backfillSymbolsFts,
  tableExists,
  tryEnableCodeSearchFts,
  tryEnableEpicSummaryFts,
  tryEnableSymbolsFts,
} from "./fts-migrate.js";
import { syncEpicSummaryFts } from "./project-codec.js";
import {
  CODE_SEARCH_FILES_SQL,
  EMBEDDING_CHUNKS_SQL,
  EPIC_RUNS_SQL,
  SCHEMA_SQL,
  TASK_RUNS_SQL,
} from "./schema.js";

export interface SchemaMigration {
  version: number;
  description: string;
  up: (db: DatabaseSync) => void;
}

export interface SchemaMigrationResult {
  fromVersion: number;
  toVersion: number;
  applied: number[];
}

export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 2,
    description: "Ensure tasks.integrated_commit_json column and v2 schema indexes",
    up(db) {
      db.exec(SCHEMA_SQL);
      const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      if (
        taskColumns.length > 0 &&
        !taskColumns.some((col) => col.name === "integrated_commit_json")
      ) {
        db.exec("ALTER TABLE tasks ADD COLUMN integrated_commit_json TEXT");
      }
    },
  },
  {
    version: 3,
    description: "Add task_events audit log table and index",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          event TEXT NOT NULL,
          actor TEXT NOT NULL,
          note TEXT,
          detail_json TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_task_events_project_task_created
          ON task_events(project_id, task_id, created_at);
      `);
    },
  },
  {
    version: 4,
    description: "Preserve existing task order in explicit task positions",
    up(db) {
      const columns = db.prepare("PRAGMA table_info(tasks)").all();
      if (!columns.some(({ name }) => name === "position")) {
        db.exec("ALTER TABLE tasks ADD COLUMN position REAL NOT NULL DEFAULT 0");
      }
      db.exec(`
        WITH task_order AS MATERIALIZED (
          SELECT rowid AS task_row, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY rowid) - 1 AS initial_position
          FROM tasks
        )
        UPDATE tasks SET position = task_order.initial_position
        FROM task_order WHERE tasks.rowid = task_order.task_row;
      `);
    },
  },
  {
    version: 5,
    description: "Add documents.archived_at for soft-archive metadata",
    up(db) {
      const columns = db.prepare("PRAGMA table_info(documents)").all() as { name: string }[];
      if (!columns.some(({ name }) => name === "archived_at")) {
        db.exec("ALTER TABLE documents ADD COLUMN archived_at TEXT");
      }
    },
  },
  {
    version: 6,
    description: "Add SQLite FTS5 code search tables (code_search_files and code_search_fts)",
    up(db) {
      db.exec(CODE_SEARCH_FILES_SQL);
      tryEnableCodeSearchFts(db);
    },
  },
  {
    version: 7,
    description:
      "Add tasks.scope_files_json, tasks.verify_command, and tasks.doc_refs_json columns",
    up(db) {
      const columns = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
      const names = new Set(columns.map((col) => col.name));
      if (!names.has("scope_files_json")) {
        db.exec("ALTER TABLE tasks ADD COLUMN scope_files_json TEXT");
      }
      if (!names.has("verify_command")) {
        db.exec("ALTER TABLE tasks ADD COLUMN verify_command TEXT");
      }
      if (!names.has("doc_refs_json")) {
        db.exec("ALTER TABLE tasks ADD COLUMN doc_refs_json TEXT");
      }
    },
  },
  {
    version: 8,
    description: "Add opt-in local epic runs",
    up(db) {
      db.exec(EPIC_RUNS_SQL);
    },
  },
  {
    version: 9,
    description: "Add epic summary_json and epic/task archived_at retention metadata",
    up(db) {
      db.exec(EPIC_RUNS_SQL);
      applyRetentionColumns(db);
    },
  },
  {
    version: 10,
    description: "Add embedding_chunks table for opt-in semantic embeddings",
    up(db) {
      db.exec(EMBEDDING_CHUNKS_SQL);
    },
  },
  {
    version: 11,
    description: "Add personas.platform_models_json for per-platform model overrides",
    up(db) {
      const columns = db.prepare("PRAGMA table_info(personas)").all() as { name: string }[];
      if (columns.length > 0 && !columns.some(({ name }) => name === "platform_models_json")) {
        db.exec("ALTER TABLE personas ADD COLUMN platform_models_json TEXT");
      }
    },
  },
  {
    version: 12,
    description: "Ensure epic summary_json and epic/task archived_at retention columns",
    up(db) {
      applyRetentionColumns(db);
    },
  },
  {
    version: 13,
    description: "Add composite indexes and epic_summary_fts FTS5 virtual table with backfill",
    up(db) {
      createIndexIfTableHasColumns(
        db,
        "CREATE INDEX IF NOT EXISTS idx_epics_project_archived ON epics(project_id, archived_at)",
        "epics",
        ["project_id", "archived_at"],
      );
      createIndexIfTableHasColumns(
        db,
        "CREATE INDEX IF NOT EXISTS idx_tasks_project_epic_archived ON tasks(project_id, epic_id, archived_at)",
        "tasks",
        ["project_id", "epic_id", "archived_at"],
      );
      createIndexIfTableHasColumns(
        db,
        "CREATE INDEX IF NOT EXISTS idx_tasks_project_archived_status ON tasks(project_id, archived_at, status)",
        "tasks",
        ["project_id", "archived_at", "status"],
      );
      createIndexIfTableHasColumns(
        db,
        "CREATE INDEX IF NOT EXISTS idx_task_deps_project_task ON task_deps(project_id, task_id)",
        "task_deps",
        ["project_id", "task_id"],
      );
      createIndexIfTableHasColumns(
        db,
        "CREATE INDEX IF NOT EXISTS idx_embedding_chunks_project_model ON embedding_chunks(project_id, model)",
        "embedding_chunks",
        ["project_id", "model"],
      );

      if (tryEnableEpicSummaryFts(db)) {
        const epicCols = tableColumnsSet(db, "epics");
        if (epicCols.has("project_id") && epicCols.has("summary_json")) {
          const rows = db
            .prepare(
              "SELECT project_id, id, title, summary_json FROM epics WHERE summary_json IS NOT NULL AND summary_json != ''",
            )
            .all() as Array<{
            project_id: string;
            id: string;
            title: string;
            summary_json: string;
          }>;
          for (const row of rows) {
            try {
              const raw = JSON.parse(row.summary_json) as unknown;
              const parsed = VersionedEpicSummarySchema.safeParse(raw);
              if (parsed.success) {
                syncEpicSummaryFts(db, row.project_id, {
                  id: row.id,
                  title: row.title,
                  summary: parsed.data,
                });
              }
            } catch {
              /* ignore malformed legacy summary_json */
            }
          }
        }
      }
    },
  },
  {
    version: 14,
    description:
      "Index graph FK columns (symbols/edges) and drop redundant task_deps/files indexes",
    up(db) {
      const specs: Array<[string, string, string[]]> = [
        ["idx_symbols_file", "symbols(project_id, file_id)", ["project_id", "file_id"]],
        ["idx_edges_from_file", "edges(project_id, from_file_id)", ["project_id", "from_file_id"]],
        ["idx_edges_to_file", "edges(project_id, to_file_id)", ["project_id", "to_file_id"]],
        ["idx_edges_from_symbol", "edges(from_symbol_id)", ["from_symbol_id"]],
        ["idx_edges_to_symbol", "edges(to_symbol_id)", ["to_symbol_id"]],
      ];
      for (const [name, target, cols] of specs) {
        createIndexIfTableHasColumns(
          db,
          `CREATE INDEX IF NOT EXISTS ${name} ON ${target}`,
          target.slice(0, target.indexOf("(")),
          cols,
        );
      }
      // Redundant: task_deps PK prefix (project_id, task_id) and files UNIQUE (project_id, path).
      db.exec("DROP INDEX IF EXISTS idx_task_deps_project_task");
      db.exec("DROP INDEX IF EXISTS idx_files_path");
    },
  },
  {
    version: 15,
    description: "Add personas.platform_display_names_json for per-platform display names",
    up(db) {
      const columns = db.prepare("PRAGMA table_info(personas)").all() as { name: string }[];
      if (
        columns.length > 0 &&
        !columns.some(({ name }) => name === "platform_display_names_json")
      ) {
        db.exec("ALTER TABLE personas ADD COLUMN platform_display_names_json TEXT");
      }
    },
  },
  {
    version: 16,
    description: "Add symbols_fts FTS5 virtual table with camelCase/snake_case tokens and backfill",
    up(db) {
      if (tryEnableSymbolsFts(db)) {
        backfillSymbolsFts(db);
      }
    },
  },
  {
    version: 17,
    description: "Add task_run_plans and task_run_steps for deterministic task runs",
    up(db) {
      db.exec(TASK_RUNS_SQL);
    },
  },
];

function tableColumnsSet(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((col) => col.name),
  );
}

function createIndexIfTableHasColumns(
  db: DatabaseSync,
  indexSql: string,
  table: string,
  requiredColumns: readonly string[],
): void {
  if (!tableExists(db, table)) return;
  const cols = tableColumnsSet(db, table);
  if (requiredColumns.every((col) => cols.has(col))) {
    db.exec(indexSql);
  }
}

function applyRetentionColumns(db: DatabaseSync): void {
  const epicColumns = new Set(
    (db.prepare("PRAGMA table_info(epics)").all() as { name: string }[]).map((col) => col.name),
  );
  if (epicColumns.size > 0) {
    if (!epicColumns.has("summary_json")) {
      db.exec("ALTER TABLE epics ADD COLUMN summary_json TEXT");
    }
    if (!epicColumns.has("archived_at")) {
      db.exec("ALTER TABLE epics ADD COLUMN archived_at TEXT");
    }
  }
  const taskColumns = new Set(
    (db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map((col) => col.name),
  );
  if (taskColumns.size > 0 && !taskColumns.has("archived_at")) {
    db.exec("ALTER TABLE tasks ADD COLUMN archived_at TEXT");
  }
}
