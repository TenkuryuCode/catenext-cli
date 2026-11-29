import type { DatabaseSync } from "node:sqlite";
import {
  GraphImpactInput,
  type GraphImpactInputType,
  type GraphImpactOutputType,
} from "@catenext/shared";
import { toPosix } from "../core/paths.js";
import { withDatabase } from "./db-helpers.js";
import { freshnessFields, type GraphRootDir, isTestFilePath } from "./summary-shared.js";

export function analyzeGraphImpact(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  opts: Partial<GraphImpactInputType> & { path: string },
  rootDirs?: GraphRootDir[],
): GraphImpactOutputType {
  const parsed = GraphImpactInput.parse(opts);
  const rawPath = toPosix(parsed.path).trim();
  const strippedPath = rawPath.replace(/^\.\//, "");

  return withDatabase(dbOrPath, (db) => {
    const freshness = freshnessFields(db, projectId, rootDirs);
    const fileRows = db
      .prepare("SELECT id, path FROM files WHERE project_id = ?")
      .all(projectId) as Array<{ id: number; path: string }>;

    if (fileRows.length === 0) {
      return {
        target: strippedPath || rawPath,
        indexed: false,
        ...freshness,
        total_affected: 0,
        truncated: false,
        impacted: [],
      };
    }

    const fileById = new Map<number, { id: number; path: string }>();
    const fileByPath = new Map<string, { id: number; path: string }>();
    for (const row of fileRows) {
      fileById.set(row.id, row);
      fileByPath.set(row.path, row);
    }

    const targetFile =
      fileByPath.get(rawPath) ??
      (strippedPath !== rawPath ? fileByPath.get(strippedPath) : undefined);

    if (!targetFile) {
      return {
        target: strippedPath || rawPath,
        indexed: true,
        ...freshness,
        total_affected: 0,
        truncated: false,
        impacted: [],
      };
    }

    const symbolCountRows = db
      .prepare("SELECT file_id, COUNT(*) AS c FROM symbols WHERE project_id = ? GROUP BY file_id")
      .all(projectId) as Array<{ file_id: number; c: number }>;
    const symbolCountByFileId = new Map<number, number>(
      symbolCountRows.map((row) => [row.file_id, row.c]),
    );

    const edgeRows = db
      .prepare("SELECT from_file_id, to_file_id FROM edges WHERE project_id = ?")
      .all(projectId) as Array<{ from_file_id: number | null; to_file_id: number | null }>;

    const isExcluded = (filePath: string): boolean =>
      !parsed.include_tests && isTestFilePath(filePath);

    const inEdgesCount = new Map<number, number>();
    const reverseAdj = new Map<number, Set<number>>();
    for (const edge of edgeRows) {
      if (edge.from_file_id === null || edge.to_file_id === null) continue;
      if (edge.from_file_id === edge.to_file_id) continue;
      const fromFile = fileById.get(edge.from_file_id);
      const toFile = fileById.get(edge.to_file_id);
      if (!fromFile || !toFile) continue;
      if (isExcluded(fromFile.path)) continue;

      let dependents = reverseAdj.get(edge.to_file_id);
      if (!dependents) {
        dependents = new Set<number>();
        reverseAdj.set(edge.to_file_id, dependents);
      }
      if (!dependents.has(edge.from_file_id)) {
        dependents.add(edge.from_file_id);
        if (!isExcluded(toFile.path)) {
          inEdgesCount.set(edge.to_file_id, (inEdgesCount.get(edge.to_file_id) ?? 0) + 1);
        }
      }
    }

    const compareFileIds = (aId: number, bId: number): number => {
      const inDiff = (inEdgesCount.get(bId) ?? 0) - (inEdgesCount.get(aId) ?? 0);
      if (inDiff !== 0) return inDiff;
      const aPath = fileById.get(aId)?.path ?? "";
      const bPath = fileById.get(bId)?.path ?? "";
      return aPath.localeCompare(bPath);
    };

    const visited = new Set<number>([targetFile.id]);
    let frontier: number[] = [targetFile.id];
    const allHits: Array<{
      path: string;
      distance: number;
      kind: "direct" | "transitive";
      via?: string;
      symbols_count: number;
      in_edges: number;
    }> = [];

    for (let distance = 1; distance <= parsed.depth && frontier.length > 0; distance++) {
      const orderedFrontier = [...frontier].sort(compareFileIds);
      const nextFrontier: number[] = [];
      for (const nodeId of orderedFrontier) {
        const parentPath = fileById.get(nodeId)?.path;
        if (!parentPath) continue;
        const dependents = [...(reverseAdj.get(nodeId) ?? [])].sort(compareFileIds);
        for (const depId of dependents) {
          if (visited.has(depId)) continue;
          visited.add(depId);
          const depFile = fileById.get(depId);
          if (!depFile || isExcluded(depFile.path)) continue;
          nextFrontier.push(depId);
          allHits.push({
            path: depFile.path,
            distance,
            kind: distance === 1 ? "direct" : "transitive",
            ...(distance > 1 ? { via: parentPath } : {}),
            symbols_count: symbolCountByFileId.get(depId) ?? 0,
            in_edges: inEdgesCount.get(depId) ?? 0,
          });
        }
      }
      frontier = nextFrontier;
    }

    allHits.sort(
      (a, b) => a.distance - b.distance || b.in_edges - a.in_edges || a.path.localeCompare(b.path),
    );

    const total_affected = allHits.length;
    const impacted = allHits.slice(0, parsed.limit).map(({ in_edges: _inEdges, ...hit }) => hit);

    return {
      target: targetFile.path,
      indexed: true,
      ...freshness,
      total_affected,
      truncated: total_affected > impacted.length,
      impacted,
    };
  });
}
