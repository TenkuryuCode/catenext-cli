import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type ClaimGraphFile,
  GraphNeighborsInput,
  type GraphNeighborsOutput,
  MAX_CLAIM_SYMBOL_LOCATIONS,
} from "@catenext/shared";
import type { z } from "zod";
import { isWithinRoot } from "../workspace/index.js";
import { type ExistingFileRow, type GraphRootDirs, withDatabase } from "./db-helpers.js";
import { checkGraphFreshness } from "./freshness.js";
import { MAX_INDEXED_FILE_SYMBOLS } from "./parser-constants.js";
import { toRelInsideRoot } from "./resolvers/shared.js";

const MAX_NEIGHBOR_FILE_SYMBOLS = 12;

type NeighborSymbolRow = { name: string; kind?: string; line?: number | null };
type ClaimTargetRow = Pick<ExistingFileRow, "root_id" | "mtime_ms"> & {
  registered_dir: string | null;
};

export function graphNeighbors(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  path: string,
  limit: number,
  depth = 1,
): Array<{ kind: string; from: string; to: string; label?: string }> {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) return [];
  const maxDepth = Math.min(2, Math.max(1, Math.floor(depth)));

  return withDatabase(dbOrPath, (db) => {
    const file = db
      .prepare("SELECT id, path FROM files WHERE project_id = ? AND path = ?")
      .get(projectId, path) as { id: number; path: string } | undefined;
    if (!file) return [];

    const seenEdgeIds = new Set<number>();
    const visitedFileIds = new Set<number>([file.id]);
    let frontier = [file.id];
    const results: Array<{ kind: string; from: string; to: string; label?: string }> = [];

    for (let hop = 0; hop < maxDepth && frontier.length > 0 && results.length < safeLimit; hop++) {
      const nodePlaceholders = frontier.map(() => "?").join(", ");
      const remaining = safeLimit - results.length;
      const excludedIds = [...seenEdgeIds];
      const excludeClause =
        excludedIds.length > 0 ? `AND e.id NOT IN (${excludedIds.map(() => "?").join(", ")})` : "";
      const rows = db
        .prepare(
          `SELECT e.id, e.kind, e.from_file_id, e.to_file_id,
                  f1.path AS from_path, COALESCE(f2.path, e.label) AS to_path, e.label
           FROM edges e
           JOIN files f1 ON f1.id = e.from_file_id
           LEFT JOIN files f2 ON f2.id = e.to_file_id
           WHERE e.project_id = ?
             AND (e.from_file_id IN (${nodePlaceholders}) OR e.to_file_id IN (${nodePlaceholders}))
             ${excludeClause}
           ORDER BY e.id
           LIMIT ?`,
        )
        .all(projectId, ...frontier, ...frontier, ...excludedIds, remaining) as Array<{
        id: number;
        kind: string;
        from_file_id: number;
        to_file_id: number | null;
        from_path: string;
        to_path: string;
        label: string | null;
      }>;

      const nextFrontier: number[] = [];
      for (const row of rows) {
        seenEdgeIds.add(row.id);
        results.push({
          kind: row.kind,
          from: row.from_path,
          to: row.to_path,
          ...(row.label ? { label: row.label } : {}),
        });
        if (!visitedFileIds.has(row.from_file_id)) {
          visitedFileIds.add(row.from_file_id);
          nextFrontier.push(row.from_file_id);
        }
        if (row.to_file_id !== null && !visitedFileIds.has(row.to_file_id)) {
          visitedFileIds.add(row.to_file_id);
          nextFrontier.push(row.to_file_id);
        }
      }
      frontier = nextFrontier;
    }

    return results;
  });
}

function isCurrentClaimTarget(path: string, row: ClaimTargetRow, rootDirs: GraphRootDirs): boolean {
  if (row.mtime_ms === null) return false;
  const root = rootDirs.find(({ rootId }) => rootId === row.root_id);
  if (!root) return false;

  try {
    const absRoot = resolve(root.dir);
    let relativePath = path;
    if (row.root_id !== null) {
      if (row.registered_dir === null || resolve(row.registered_dir) !== absRoot) return false;
      const slash = path.indexOf("/");
      if (!path.startsWith("@") || slash < 2) return false;
      relativePath = path.slice(slash + 1);
    }

    const candidate = resolve(absRoot, relativePath);
    if (toRelInsideRoot(absRoot, candidate) !== relativePath) return false;
    if (!lstatSync(absRoot).isDirectory()) return false;
    const realRoot = realpathSync(absRoot);
    const stat = lstatSync(candidate);
    if (!stat.isFile() || Math.floor(stat.mtimeMs) !== row.mtime_ms) return false;
    const realCandidate = realpathSync(candidate);
    if (!isWithinRoot(realRoot, realCandidate)) return false;
    accessSync(realCandidate, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function prioritizeSymbolLocations(rows: NeighborSymbolRow[]): ClaimGraphFile["symbol_locations"] {
  const functions: Array<{ name: string; line: number }> = [];
  const others: Array<{ name: string; line: number }> = [];
  for (const { name, kind, line } of rows) {
    if (line == null || !Number.isSafeInteger(line) || line < 1) continue;
    if (kind === "function" || kind === "method") {
      functions.push({ name, line });
      if (functions.length === MAX_CLAIM_SYMBOL_LOCATIONS) return functions;
    } else if (others.length < MAX_CLAIM_SYMBOL_LOCATIONS) {
      others.push({ name, line });
    }
  }
  const locations = [
    ...functions,
    ...others.slice(0, MAX_CLAIM_SYMBOL_LOCATIONS - functions.length),
  ];
  return locations.length > 0 ? locations : undefined;
}

export function queryGraphNeighbors(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rawInput: z.input<typeof GraphNeighborsInput>,
  rootDirs?: GraphRootDirs,
): z.output<typeof GraphNeighborsOutput> {
  return queryGraphNeighborsInternal(dbOrPath, projectId, rawInput, rootDirs, false);
}

export function queryClaimGraphSlice(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  paths: string[],
  rootDirs: GraphRootDirs,
): ClaimGraphFile[] {
  return queryGraphNeighborsInternal(
    dbOrPath,
    projectId,
    { paths, depth: 1, limit: 15, include_symbols: true },
    rootDirs,
    true,
  ).files;
}

function queryGraphNeighborsInternal(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rawInput: z.input<typeof GraphNeighborsInput>,
  rootDirs: GraphRootDirs | undefined,
  claimSlice: boolean,
): Omit<z.output<typeof GraphNeighborsOutput>, "files"> & { files: ClaimGraphFile[] } {
  const parsed = GraphNeighborsInput.parse(rawInput);
  const rawTargets = parsed.paths ?? (parsed.path ? [parsed.path] : []);
  const targetPaths = [...new Set(rawTargets)].slice(0, 5);

  return withDatabase(dbOrPath, (db) => {
    const freshness = rootDirs ? checkGraphFreshness(db, projectId, rootDirs) : undefined;
    const includeLocations = claimSlice && freshness?.stale === false;
    const claimTargetStmt = includeLocations
      ? db.prepare(
          `SELECT f.root_id, f.mtime_ms, r.path AS registered_dir
           FROM files f
           LEFT JOIN workspace_roots r ON r.project_id = f.project_id AND r.id = f.root_id
           WHERE f.project_id = ? AND f.path = ?`,
        )
      : null;
    const symbolStmt = parsed.include_symbols
      ? db.prepare(
          `SELECT s.name${includeLocations ? ", s.kind, s.line" : ""}
           FROM symbols s
           JOIN files f ON f.id = s.file_id
           WHERE s.project_id = ? AND f.path = ?
           ORDER BY COALESCE(s.line, 2147483647), s.id
           LIMIT ?`,
        )
      : null;

    const files: ClaimGraphFile[] = [];
    const seenEdgeKeys = new Set<string>();
    const aggregatedEdges: Array<{ kind: string; from: string; to: string; label?: string }> = [];

    for (const targetPath of targetPaths) {
      const fileEdges = graphNeighbors(db, projectId, targetPath, parsed.limit, parsed.depth);
      for (const edge of fileEdges) {
        if (aggregatedEdges.length >= parsed.limit) break;
        const key = `${edge.kind}\0${edge.from}\0${edge.to}\0${edge.label ?? ""}`;
        if (seenEdgeKeys.has(key)) continue;
        seenEdgeKeys.add(key);
        aggregatedEdges.push(edge);
      }

      if (symbolStmt) {
        const target = claimTargetStmt?.get(projectId, targetPath) as ClaimTargetRow | undefined;
        const targetCurrent =
          target !== undefined &&
          rootDirs !== undefined &&
          isCurrentClaimTarget(targetPath, target, rootDirs);
        const symbolLimit = targetCurrent ? MAX_INDEXED_FILE_SYMBOLS : MAX_NEIGHBOR_FILE_SYMBOLS;
        const symRows = symbolStmt.all(projectId, targetPath, symbolLimit) as NeighborSymbolRow[];
        const locations = targetCurrent ? prioritizeSymbolLocations(symRows) : undefined;
        files.push({
          path: targetPath,
          edges: fileEdges,
          symbols: symRows.slice(0, MAX_NEIGHBOR_FILE_SYMBOLS).map((row) => row.name),
          ...(locations ? { symbol_locations: locations } : {}),
        });
      } else {
        files.push({
          path: targetPath,
          edges: fileEdges,
        });
      }
    }

    const singlePath = parsed.path ?? (targetPaths.length === 1 ? targetPaths[0] : undefined);

    return {
      ...(singlePath !== undefined ? { path: singlePath } : {}),
      edges: aggregatedEdges,
      files,
      ...(freshness?.stale
        ? { stale: true, ...(freshness.reason ? { stale_reason: freshness.reason } : {}) }
        : {}),
    };
  });
}

export function symbolSearch(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  query: string,
  limit: number,
): Array<{ name: string; kind: string; path: string; line?: number }> {
  return withDatabase(dbOrPath, (db) => {
    const escaped = query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
    const rows = db
      .prepare(
        `SELECT s.name, s.kind, s.line, f.path
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.project_id = ? AND s.name LIKE ? ESCAPE '\\'
         ORDER BY s.name
         LIMIT ?`,
      )
      .all(projectId, `%${escaped}%`, limit) as Array<{
      name: string;
      kind: string;
      line: number | null;
      path: string;
    }>;
    return rows.map((row) => ({
      name: row.name,
      kind: row.kind,
      path: row.path,
      ...(row.line != null ? { line: row.line } : {}),
    }));
  });
}
