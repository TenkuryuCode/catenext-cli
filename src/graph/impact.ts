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
    const includeTestsFlag = parsed.include_tests ? 1 : 0;
    // Level-by-level reverse BFS. Every node gets its minimum distance from the
    // seed set; all predecessors at exactly (distance - 1) are kept as via
    // candidates so the tie-break (largest in_edges, then via path ASC) matches
    // the previous all-simple-paths enumeration without its combinatorial cost.
    const levelStmt = db.prepare(
      `SELECT DISTINCT e.from_file_id AS from_id, e.to_file_id AS to_id
       FROM json_each(?) fr
       JOIN edges e ON e.project_id = ? AND e.to_file_id = fr.value AND e.kind IN ${FILE_EDGE_KINDS_SQL}
       JOIN files f ON f.id = e.from_file_id
       WHERE e.from_file_id IS NOT NULL
         AND e.from_file_id != e.to_file_id
         AND (? = 1 OR is_test_file_path(f.path) = 0)`,
    );
    const distance = new Map<number, number>();
    const vias = new Map<number, Set<number>>();
    for (const id of targetIds) distance.set(id, 0);
    let frontier = [...targetIds];
    for (let level = 1; level <= parsed.depth && frontier.length > 0; level++) {
      const edgeRows = levelStmt.all(
        JSON.stringify(frontier),
        projectId,
        includeTestsFlag,
      ) as Array<{
        from_id: number;
        to_id: number;
      }>;
      const next: number[] = [];
      for (const { from_id, to_id } of edgeRows) {
        const known = distance.get(from_id);
        if (known === undefined) {
          distance.set(from_id, level);
          vias.set(from_id, new Set([to_id]));
          next.push(from_id);
        } else if (known === level) {
          vias.get(from_id)?.add(to_id);
        }
      }
      frontier = next;
    }

    const candidates: Array<[number, number, number]> = [];
    for (const [fileId, viaSet] of vias) {
      const d = distance.get(fileId) ?? 0;
      for (const viaId of viaSet) candidates.push([fileId, d, viaId]);
    }

    const rows = (
      candidates.length === 0
        ? []
        : db
            .prepare(
              `WITH
               cand(file_id, distance, via_id) AS MATERIALIZED (
                 SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
                 FROM json_each(?)
               ),
               needed(id) AS MATERIALIZED (
                 SELECT file_id FROM cand UNION SELECT via_id FROM cand
               ),
               in_counts(file_id, cnt) AS MATERIALIZED (
                 SELECT e.to_file_id, COUNT(DISTINCT e.from_file_id)
                 FROM needed n
                 JOIN edges e ON e.project_id = ? AND e.to_file_id = n.id AND e.kind IN ${FILE_EDGE_KINDS_SQL}
                 JOIN files ff ON ff.id = e.from_file_id
                 WHERE e.from_file_id IS NOT NULL
                   AND e.from_file_id != e.to_file_id
                   AND (? = 1 OR is_test_file_path(ff.path) = 0)
                 GROUP BY e.to_file_id
               ),
               ranked AS (
                 SELECT
                   c.file_id,
                   c.distance,
                   vf.path AS via_path,
                   ROW_NUMBER() OVER (
                     PARTITION BY c.file_id
                     ORDER BY COALESCE(vic.cnt, 0) DESC, vf.path ASC
                   ) AS rn
                 FROM cand c
                 JOIN files vf ON vf.id = c.via_id
                 LEFT JOIN in_counts vic ON vic.file_id = c.via_id
               )
               SELECT
                 f.path AS path,
                 rk.distance AS distance,
                 CASE WHEN rk.distance = 1 THEN 'direct' ELSE 'transitive' END AS kind,
                 rk.via_path AS via_path,
                 (SELECT COUNT(*) FROM symbols s WHERE s.project_id = ? AND s.file_id = rk.file_id) AS symbols_count,
                 COALESCE(ic.cnt, 0) AS in_edges,
                 COUNT(*) OVER () AS total_affected
               FROM ranked rk
               JOIN files f ON f.id = rk.file_id
               LEFT JOIN in_counts ic ON ic.file_id = rk.file_id
               WHERE rk.rn = 1
               ORDER BY rk.distance ASC, in_edges DESC, f.path ASC
               LIMIT ?`,
            )
            .all(JSON.stringify(candidates), projectId, includeTestsFlag, projectId, parsed.limit)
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
