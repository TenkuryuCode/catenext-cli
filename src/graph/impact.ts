import type { DatabaseSync } from "node:sqlite";
import {
  GraphImpactInput,
  type GraphImpactInputType,
  type GraphImpactOutputType,
} from "@catenext/shared";
import { toPosix } from "../core/paths.js";
import { FILE_EDGE_KINDS_SQL, withDatabase } from "./db-helpers.js";
import { freshnessFields, type GraphRootDir, isTestFilePath } from "./summary-shared.js";

const registeredTestFnDbs = new WeakSet<DatabaseSync>();

function ensureTestFileSqlFunction(db: DatabaseSync): void {
  if (registeredTestFnDbs.has(db)) return;
  db.function("is_test_file_path", { deterministic: true }, (filePath) =>
    typeof filePath === "string" && isTestFilePath(filePath) ? 1 : 0,
  );
  registeredTestFnDbs.add(db);
}

export function analyzeGraphImpact(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  opts: Partial<GraphImpactInputType>,
  rootDirs?: GraphRootDir[],
): GraphImpactOutputType {
  const parsed = GraphImpactInput.parse(opts);
  const rawTargets =
    parsed.paths && parsed.paths.length > 0 ? parsed.paths : parsed.path ? [parsed.path] : [];
  const normalizedInputs: string[] = [];
  const candidateLookup = new Set<string>();
  for (const raw of rawTargets) {
    const posix = toPosix(raw).trim();
    const stripped = posix.replace(/^\.\//, "");
    const display = stripped || posix;
    if (!normalizedInputs.includes(display)) normalizedInputs.push(display);
    if (posix) candidateLookup.add(posix);
    if (stripped) candidateLookup.add(stripped);
  }
  const fallbackTarget = normalizedInputs.join(", ");

  return withDatabase(dbOrPath, (db) => {
    const freshness = freshnessFields(db, projectId, rootDirs);
    const totalFiles = (
      db.prepare("SELECT COUNT(*) AS c FROM files WHERE project_id = ?").get(projectId) as {
        c: number;
      }
    ).c;

    if (totalFiles === 0) {
      return {
        target: fallbackTarget,
        indexed: false,
        ...freshness,
        total_affected: 0,
        truncated: false,
        impacted: [],
      };
    }

    const lookupList = [...candidateLookup];
    if (lookupList.length === 0) {
      return {
        target: fallbackTarget,
        indexed: true,
        ...freshness,
        total_affected: 0,
        truncated: false,
        impacted: [],
      };
    }

    const placeholders = lookupList.map(() => "?").join(", ");
    const targetFiles = db
      .prepare(`SELECT id, path FROM files WHERE project_id = ? AND path IN (${placeholders})`)
      .all(projectId, ...lookupList) as Array<{ id: number; path: string }>;

    if (targetFiles.length === 0) {
      return {
        target: fallbackTarget,
        indexed: true,
        ...freshness,
        total_affected: 0,
        truncated: false,
        impacted: [],
      };
    }

    ensureTestFileSqlFunction(db);

    const targetIds = targetFiles.map((f) => f.id);
    const seedPlaceholders = targetIds.map(() => "?").join(", ");
    const includeTestsFlag = parsed.include_tests ? 1 : 0;
    const allSeedTrail = `,${targetIds.join(",")},`;

    const rows = db
      .prepare(
        `WITH RECURSIVE
         seeds(id) AS (
           SELECT id FROM files WHERE project_id = ? AND id IN (${seedPlaceholders})
         ),
         in_counts(file_id, cnt) AS (
           SELECT e.to_file_id, COUNT(DISTINCT e.from_file_id)
           FROM edges e
           JOIN files ff ON ff.id = e.from_file_id
           WHERE e.project_id = ?
             AND e.kind IN ${FILE_EDGE_KINDS_SQL}
             AND e.to_file_id IS NOT NULL
             AND e.from_file_id IS NOT NULL
             AND e.from_file_id != e.to_file_id
             AND (? = 1 OR is_test_file_path(ff.path) = 0)
           GROUP BY e.to_file_id
         ),
         reach(file_id, distance, via_id, trail) AS (
           SELECT s.id, 0, CAST(NULL AS INTEGER), ?
           FROM seeds s
           UNION ALL
           SELECT
             e.from_file_id,
             r.distance + 1,
             r.file_id,
             r.trail || e.from_file_id || ','
           FROM reach r
           JOIN edges e ON e.project_id = ? AND e.to_file_id = r.file_id AND e.kind IN ${FILE_EDGE_KINDS_SQL}
           JOIN files f ON f.id = e.from_file_id
           WHERE r.distance < ?
             AND e.from_file_id IS NOT NULL
             AND e.from_file_id != r.file_id
             AND instr(r.trail, ',' || e.from_file_id || ',') = 0
             AND (? = 1 OR is_test_file_path(f.path) = 0)
         ),
         ranked AS (
           SELECT
             r.file_id,
             r.distance,
             vf.path AS via_path,
             ROW_NUMBER() OVER (
               PARTITION BY r.file_id
               ORDER BY r.distance ASC, COALESCE(vic.cnt, 0) DESC, vf.path ASC
             ) AS rn
           FROM reach r
           JOIN files vf ON vf.id = r.via_id
           LEFT JOIN in_counts vic ON vic.file_id = r.via_id
           WHERE r.distance >= 1
             AND r.file_id NOT IN (SELECT id FROM seeds)
         ),
         sym_counts(file_id, cnt) AS (
           SELECT file_id, COUNT(*)
           FROM symbols
           WHERE project_id = ?
           GROUP BY file_id
         )
         SELECT
           f.path AS path,
           rk.distance AS distance,
           CASE WHEN rk.distance = 1 THEN 'direct' ELSE 'transitive' END AS kind,
           rk.via_path AS via_path,
           COALESCE(sc.cnt, 0) AS symbols_count,
           COALESCE(ic.cnt, 0) AS in_edges,
           COUNT(*) OVER () AS total_affected
         FROM ranked rk
         JOIN files f ON f.id = rk.file_id
         LEFT JOIN sym_counts sc ON sc.file_id = rk.file_id
         LEFT JOIN in_counts ic ON ic.file_id = rk.file_id
         WHERE rk.rn = 1
         ORDER BY rk.distance ASC, in_edges DESC, f.path ASC
         LIMIT ?`,
      )
      .all(
        projectId,
        ...targetIds,
        projectId,
        includeTestsFlag,
        allSeedTrail,
        projectId,
        parsed.depth,
        includeTestsFlag,
        projectId,
        parsed.limit,
      ) as Array<{
      path: string;
      distance: number;
      kind: "direct" | "transitive";
      via_path: string | null;
      symbols_count: number;
      in_edges: number;
      total_affected: number;
    }>;

    const total_affected = rows[0]?.total_affected ?? 0;
    const impacted = rows.map((row) => ({
      path: row.path,
      distance: row.distance,
      kind: row.kind,
      ...(row.distance > 1 && row.via_path ? { via: row.via_path } : {}),
      symbols_count: row.symbols_count,
    }));

    const resolvedTarget =
      targetFiles.length === 1 && targetFiles[0]
        ? targetFiles[0].path
        : targetFiles
            .map((f) => f.path)
            .sort()
            .join(", ");

    return {
      target: resolvedTarget,
      indexed: true,
      ...freshness,
      total_affected,
      truncated: total_affected > impacted.length,
      impacted,
    };
  });
}
