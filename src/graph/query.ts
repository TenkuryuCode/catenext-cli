import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type ClaimGraphFile,
  type CodeMapFile,
  CodeMapInput,
  type CodeMapOutputType,
  FindFilesInput,
  type FindFilesOutputType,
  type GraphDirection,
  type GraphMissingTarget,
  GraphNeighborsInput,
  type GraphNeighborsOutput,
  MAX_CLAIM_SYMBOL_LOCATIONS,
  type SearchHit,
  SYMBOL_REFERENCES_MAX_BYTES,
  SymbolReferencesInput,
  type SymbolReferencesOutputType,
  SymbolSearchInput,
} from "@catenext/shared";
import type { z } from "zod";
import { toPosix } from "../core/paths.js";
import { scrubText } from "../core/scrubber.js";
import { hasSymbolsFts, symbolQueryTokens, symbolSearchTokens } from "../db/fts-migrate.js";
import { hasCodeSearchFts } from "../db/migrate.js";
import { queryFtsIndex, queryLikeFallback } from "../search/fts-index.js";
import { isWithinRoot } from "../workspace/index.js";
import {
  type ExistingFileRow,
  FILE_EDGE_KINDS_SQL,
  type GraphRootDirs,
  withDatabase,
} from "./db-helpers.js";
import { checkGraphFreshness } from "./freshness.js";
import { MAX_INDEXED_FILE_SYMBOLS } from "./parser-constants.js";
import { toRelInsideRoot } from "./resolvers/shared.js";
import { isTestFilePath, normalizePrefix } from "./summary-shared.js";
import { mapScopeFilesToTests } from "./test-mapper.js";

const MAX_NEIGHBOR_FILE_SYMBOLS = 12;
const CODE_MAP_DEFAULT_INCLUDES = ["symbols", "edges", "tests"] as const;
const registeredSymbolTokenFnDbs = new WeakSet<DatabaseSync>();
const registeredTestFnDbs = new WeakSet<DatabaseSync>();

function ensureTestFileSqlFunction(db: DatabaseSync): void {
  if (registeredTestFnDbs.has(db)) return;
  db.function("is_test_file_path", { deterministic: true }, (filePath) =>
    typeof filePath === "string" && isTestFilePath(filePath) ? 1 : 0,
  );
  registeredTestFnDbs.add(db);
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

type NeighborSymbolRow = { file_id?: number; name: string; kind?: string; line?: number | null };
type ClaimTargetRow = Pick<ExistingFileRow, "root_id" | "mtime_ms"> & {
  path: string;
  registered_dir: string | null;
};

type EdgeQueryRow = {
  id: number;
  kind: string;
  from_file_id: number;
  to_file_id: number | null;
  from_path: string;
  to_path: string;
  label: string | null;
};

function queryBatchedEdgesForFileIds(
  db: DatabaseSync,
  projectId: string,
  seedFileIds: number[],
  limit: number,
  depth: number,
  direction: GraphDirection,
): EdgeQueryRow[] {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0 || seedFileIds.length === 0) return [];
  const maxDepth = Math.min(2, Math.max(1, Math.floor(depth)));
  ensureTestFileSqlFunction(db);

  const seenEdgeIds = new Set<number>();
  const visitedFileIds = new Set<number>(seedFileIds);
  let frontier = [...seedFileIds];
  const results: EdgeQueryRow[] = [];

  for (let hop = 0; hop < maxDepth && frontier.length > 0 && results.length < safeLimit; hop++) {
    const nodePlaceholders = frontier.map(() => "?").join(", ");
    const remaining = safeLimit - results.length;
    const excludedIds = [...seenEdgeIds];
    const excludeClause =
      excludedIds.length > 0 ? `AND e.id NOT IN (${excludedIds.map(() => "?").join(", ")})` : "";

    let directionClause: string;
    let directionParams: number[];
    if (direction === "out") {
      directionClause = `e.from_file_id IN (${nodePlaceholders})`;
      directionParams = [...frontier];
    } else if (direction === "in") {
      directionClause = `e.to_file_id IN (${nodePlaceholders})`;
      directionParams = [...frontier];
    } else {
      directionClause = `(e.from_file_id IN (${nodePlaceholders}) OR e.to_file_id IN (${nodePlaceholders}))`;
      directionParams = [...frontier, ...frontier];
    }

    const rows = db
      .prepare(
        `WITH in_counts(file_id, cnt) AS (
           SELECT to_file_id, COUNT(DISTINCT from_file_id)
           FROM edges
           WHERE project_id = ? AND kind IN ${FILE_EDGE_KINDS_SQL} AND to_file_id IS NOT NULL AND from_file_id != to_file_id
           GROUP BY to_file_id
         )
         SELECT e.id, e.kind, e.from_file_id, e.to_file_id,
                f1.path AS from_path, COALESCE(f2.path, e.label) AS to_path, e.label
         FROM edges e
         JOIN files f1 ON f1.id = e.from_file_id
         LEFT JOIN files f2 ON f2.id = e.to_file_id
         LEFT JOIN in_counts ic_to ON ic_to.file_id = e.to_file_id
         LEFT JOIN in_counts ic_from ON ic_from.file_id = e.from_file_id
         WHERE e.project_id = ?
           AND e.kind IN ${FILE_EDGE_KINDS_SQL}
           AND ${directionClause}
           ${excludeClause}
         ORDER BY
           CASE
             WHEN e.from_file_id IN (${nodePlaceholders})
               THEN is_test_file_path(COALESCE(f2.path, e.label, ''))
             ELSE is_test_file_path(f1.path)
           END ASC,
           CASE
             WHEN e.from_file_id IN (${nodePlaceholders})
               THEN COALESCE(ic_to.cnt, 0)
             ELSE COALESCE(ic_from.cnt, 0)
           END DESC,
           e.id ASC
         LIMIT ?`,
      )
      .all(
        projectId,
        projectId,
        ...directionParams,
        ...excludedIds,
        ...frontier,
        ...frontier,
        remaining,
      ) as EdgeQueryRow[];

    const nextFrontier: number[] = [];
    for (const row of rows) {
      seenEdgeIds.add(row.id);
      results.push(row);
      if (direction !== "out" && !visitedFileIds.has(row.from_file_id)) {
        visitedFileIds.add(row.from_file_id);
        nextFrontier.push(row.from_file_id);
      }
      if (direction !== "in" && row.to_file_id !== null && !visitedFileIds.has(row.to_file_id)) {
        visitedFileIds.add(row.to_file_id);
        nextFrontier.push(row.to_file_id);
      }
    }
    frontier = nextFrontier;
  }

  return results;
}

export function graphNeighbors(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  path: string,
  limit: number,
  depth = 1,
  direction: GraphDirection = "both",
): Array<{ kind: string; from: string; to: string; label?: string }> {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) return [];
  const maxDepth = Math.min(2, Math.max(1, Math.floor(depth)));

  return withDatabase(dbOrPath, (db) => {
    const file = db
      .prepare("SELECT id, path FROM files WHERE project_id = ? AND path = ?")
      .get(projectId, path) as { id: number; path: string } | undefined;
    if (!file) return [];

    const rows = queryBatchedEdgesForFileIds(
      db,
      projectId,
      [file.id],
      safeLimit,
      maxDepth,
      direction,
    );
    return rows.map((row) => ({
      kind: row.kind,
      from: row.from_path,
      to: row.to_path,
      ...(row.label ? { label: row.label } : {}),
    }));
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

const MAX_MISSING_SUGGESTIONS = 5;

/**
 * Explain why a requested path has no file node: graph nodes are files only, so a folder path
 * (or a path that was never indexed) silently returned zero edges before.
 */
function describeMissingGraphTarget(
  db: DatabaseSync,
  projectId: string,
  rawPath: string,
): GraphMissingTarget {
  const folder = toPosix(rawPath.trim())
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  if (folder) {
    const children = db
      .prepare(
        `SELECT path FROM files
         WHERE project_id = ? AND path LIKE ? ESCAPE '\\'
         ORDER BY path
         LIMIT ?`,
      )
      .all(projectId, `${escapeLike(folder)}/%`, MAX_MISSING_SUGGESTIONS) as Array<{
      path: string;
    }>;
    if (children.length > 0) {
      return {
        path: rawPath,
        reason: "directory",
        message: `"${rawPath}" is a folder, not a file node; graph_neighbors expects file paths. Pass one of its files, or use graph_summary with prefix="${folder}" / find_files for the folder.`,
        suggestions: children.map((row) => row.path),
      };
    }
  }
  const base = folder.split("/").pop() ?? "";
  const similar = base
    ? (db
        .prepare(
          `SELECT path FROM files
           WHERE project_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')
           ORDER BY path
           LIMIT ?`,
        )
        .all(projectId, base, `%/${escapeLike(base)}`, MAX_MISSING_SUGGESTIONS) as Array<{
        path: string;
      }>)
    : [];
  return {
    path: rawPath,
    reason: "not_indexed",
    message: `"${rawPath}" is not an indexed file node. Check the repo-relative path (find_files / symbol_search) or run \`catenext index\` if the file is new.`,
    ...(similar.length > 0 ? { suggestions: similar.map((row) => row.path) } : {}),
  };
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
  return (
    queryGraphNeighborsInternal(
      dbOrPath,
      projectId,
      { paths, depth: 1, limit: 15, include_symbols: true },
      rootDirs,
      true,
    ).files ?? []
  );
}

function queryGraphNeighborsInternal(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rawInput: z.input<typeof GraphNeighborsInput>,
  rootDirs: GraphRootDirs | undefined,
  claimSlice: boolean,
): Omit<z.output<typeof GraphNeighborsOutput>, "files"> & { files?: ClaimGraphFile[] } {
  const parsed = GraphNeighborsInput.parse(rawInput);
  const rawTargets = parsed.paths ?? (parsed.path ? [parsed.path] : []);
  const targetPaths = [...new Set(rawTargets)].slice(0, 5);

  return withDatabase(dbOrPath, (db) => {
    const freshness = rootDirs ? checkGraphFreshness(db, projectId, rootDirs) : undefined;
    const includeLocations = claimSlice && freshness?.stale === false;

    type TargetMetaRow = ClaimTargetRow & { id: number };
    const placeholders = targetPaths.map(() => "?").join(", ");
    const targetRows =
      targetPaths.length > 0
        ? (db
            .prepare(
              `SELECT f.id, f.path, f.root_id, f.mtime_ms, r.path AS registered_dir
               FROM files f
               LEFT JOIN workspace_roots r ON r.project_id = f.project_id AND r.id = f.root_id
               WHERE f.project_id = ? AND f.path IN (${placeholders})`,
            )
            .all(projectId, ...targetPaths) as TargetMetaRow[])
        : [];

    const targetByPath = new Map(targetRows.map((row) => [row.path, row]));
    const targetIds = targetRows.map((row) => row.id);

    const batchedEdgeRows = queryBatchedEdgesForFileIds(
      db,
      projectId,
      targetIds,
      parsed.limit,
      parsed.depth,
      parsed.direction,
    );

    const degreeById = new Map<number, { in_count: number; out_count: number }>();
    if (!claimSlice && targetIds.length > 0) {
      const idPlaceholders = targetIds.map(() => "?").join(", ");
      const degreeRows = db
        .prepare(
          `SELECT f.id AS file_id,
                  (SELECT COUNT(*) FROM edges e WHERE e.project_id = ? AND e.kind IN ${FILE_EDGE_KINDS_SQL} AND e.to_file_id = f.id) AS in_count,
                  (SELECT COUNT(*) FROM edges e WHERE e.project_id = ? AND e.kind IN ${FILE_EDGE_KINDS_SQL} AND e.from_file_id = f.id) AS out_count
           FROM files f
           WHERE f.project_id = ? AND f.id IN (${idPlaceholders})`,
        )
        .all(projectId, projectId, projectId, ...targetIds) as Array<{
        file_id: number;
        in_count: number;
        out_count: number;
      }>;
      for (const row of degreeRows) {
        degreeById.set(row.file_id, { in_count: row.in_count, out_count: row.out_count });
      }
    }

    const symbolsByFileId = new Map<number, NeighborSymbolRow[]>();
    if (parsed.include_symbols && targetIds.length > 0) {
      const idPlaceholders = targetIds.map(() => "?").join(", ");
      const symRows = db
        .prepare(
          `SELECT s.file_id, s.name${includeLocations ? ", s.kind, s.line" : ""}
           FROM symbols s
           WHERE s.project_id = ? AND s.file_id IN (${idPlaceholders})
           ORDER BY s.file_id, COALESCE(s.line, 2147483647), s.id`,
        )
        .all(projectId, ...targetIds) as Array<NeighborSymbolRow & { file_id: number }>;
      for (const row of symRows) {
        let list = symbolsByFileId.get(row.file_id);
        if (!list) {
          list = [];
          symbolsByFileId.set(row.file_id, list);
        }
        list.push(row);
      }
    }

    const toNeighborEdge = (row: EdgeQueryRow) => ({
      kind: row.kind,
      from: row.from_path,
      to: row.to_path,
      ...(row.label ? { label: row.label } : {}),
    });

    const collectEdgesForSeed = (seedId: number | undefined) => {
      if (seedId === undefined) return [];
      const visited = new Set<number>([seedId]);
      let frontier = new Set<number>([seedId]);
      const pickedIds = new Set<number>();
      const out: Array<{ kind: string; from: string; to: string; label?: string }> = [];
      for (let hop = 0; hop < parsed.depth && frontier.size > 0; hop++) {
        const nextFrontier = new Set<number>();
        for (const row of batchedEdgeRows) {
          if (pickedIds.has(row.id)) continue;
          const matchesOut = parsed.direction !== "in" && frontier.has(row.from_file_id);
          const matchesIn =
            parsed.direction !== "out" && row.to_file_id !== null && frontier.has(row.to_file_id);
          if (!matchesOut && !matchesIn) continue;
          pickedIds.add(row.id);
          out.push(toNeighborEdge(row));
          if (parsed.direction !== "out" && !visited.has(row.from_file_id)) {
            visited.add(row.from_file_id);
            nextFrontier.add(row.from_file_id);
          }
          if (
            parsed.direction !== "in" &&
            row.to_file_id !== null &&
            !visited.has(row.to_file_id)
          ) {
            visited.add(row.to_file_id);
            nextFrontier.add(row.to_file_id);
          }
        }
        frontier = nextFrontier;
      }
      return out;
    };

    const aggregatedEdges: Array<{ kind: string; from: string; to: string; label?: string }> = [];
    const seenEdgeKeys = new Set<string>();
    for (const row of batchedEdgeRows) {
      if (aggregatedEdges.length >= parsed.limit) break;
      const edge = toNeighborEdge(row);
      const key = `${edge.kind}\0${edge.from}\0${edge.to}\0${edge.label ?? ""}`;
      if (seenEdgeKeys.has(key)) continue;
      seenEdgeKeys.add(key);
      aggregatedEdges.push(edge);
    }

    const files: ClaimGraphFile[] = [];
    for (const targetPath of targetPaths) {
      const target = targetByPath.get(targetPath);
      const fileEdges = collectEdgesForSeed(target?.id);
      const degrees = !claimSlice
        ? target
          ? (degreeById.get(target.id) ?? { in_count: 0, out_count: 0 })
          : { in_count: 0, out_count: 0 }
        : undefined;

      if (parsed.include_symbols) {
        const targetCurrent =
          includeLocations &&
          target !== undefined &&
          rootDirs !== undefined &&
          isCurrentClaimTarget(targetPath, target, rootDirs);
        const symbolLimit = targetCurrent ? MAX_INDEXED_FILE_SYMBOLS : MAX_NEIGHBOR_FILE_SYMBOLS;
        const symRows = target ? (symbolsByFileId.get(target.id) ?? []).slice(0, symbolLimit) : [];
        const locations = targetCurrent ? prioritizeSymbolLocations(symRows) : undefined;
        files.push({
          path: targetPath,
          edges: fileEdges,
          symbols: symRows.slice(0, MAX_NEIGHBOR_FILE_SYMBOLS).map((row) => row.name),
          ...(degrees ?? {}),
          ...(locations ? { symbol_locations: locations } : {}),
        });
      } else {
        files.push({
          path: targetPath,
          edges: fileEdges,
          ...(degrees ?? {}),
        });
      }
    }

    const singlePath = parsed.path ?? (targetPaths.length === 1 ? targetPaths[0] : undefined);
    const omitFiles = !claimSlice && targetPaths.length === 1 && !parsed.include_symbols;
    const missing = claimSlice
      ? []
      : targetPaths
          .filter((targetPath) => !targetByPath.has(targetPath))
          .map((targetPath) => describeMissingGraphTarget(db, projectId, targetPath));

    return {
      ...(singlePath !== undefined ? { path: singlePath } : {}),
      edges: aggregatedEdges,
      ...(omitFiles ? {} : { files }),
      ...(missing.length > 0 ? { missing } : {}),
      ...(freshness?.stale
        ? { stale: true, ...(freshness.reason ? { stale_reason: freshness.reason } : {}) }
        : {}),
    };
  });
}

export function symbolSearch(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  queryOrOpts: string | z.input<typeof SymbolSearchInput>,
  limitArg = 20,
): Array<{ name: string; kind: string; path: string; line?: number }> {
  const parsed: z.output<typeof SymbolSearchInput> =
    typeof queryOrOpts === "string"
      ? SymbolSearchInput.parse({ query: queryOrOpts, limit: limitArg })
      : SymbolSearchInput.parse(queryOrOpts);

  return withDatabase(dbOrPath, (db) => {
    const q = parsed.query.trim();
    const escaped = escapeLike(q);
    const clauses = ["s.project_id = ?"];
    const params: Array<string | number> = [projectId];

    if (parsed.match === "exact") {
      clauses.push("LOWER(s.name) = LOWER(?)");
      params.push(q);
    } else if (parsed.match === "prefix") {
      clauses.push("s.name LIKE ? ESCAPE '\\'");
      params.push(`${escaped}%`);
    } else {
      // Keep substring matches (including punctuation), and add split-identifier token matches.
      const distinct = symbolQueryTokens(q);
      const nameMatch = "s.name LIKE ? ESCAPE '\\'";
      params.push(`%${escaped}%`);
      if (distinct.length === 0) {
        clauses.push(nameMatch);
      } else if (hasSymbolsFts(db)) {
        clauses.push(`(${nameMatch} OR s.id IN (
          SELECT rowid FROM symbols_fts WHERE symbols_fts MATCH ? AND project_id = ?
        ))`);
        params.push(distinct.map((token) => `"${token}"`).join(" AND "), projectId);
      } else {
        if (!registeredSymbolTokenFnDbs.has(db)) {
          db.function("symbol_search_tokens", { deterministic: true }, (name) =>
            typeof name === "string" ? ` ${symbolSearchTokens(name)} ` : "",
          );
          registeredSymbolTokenFnDbs.add(db);
        }
        clauses.push(
          `(${nameMatch} OR (${distinct.map(() => "instr(symbol_search_tokens(s.name), ?) > 0").join(" AND ")}))`,
        );
        params.push(...distinct.map((token) => ` ${token} `));
      }
    }

    if (parsed.kind) {
      clauses.push("s.kind = ?");
      params.push(parsed.kind);
    }

    const prefix = normalizePrefix(parsed.path_prefix);
    if (prefix) {
      clauses.push("(f.path = ? OR f.path LIKE ? ESCAPE '\\')");
      params.push(prefix, `${escapeLike(prefix)}/%`);
    }

    const rows = db
      .prepare(
        `SELECT s.name, s.kind, s.line, f.path
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY
           CASE
             WHEN s.name = ? THEN 0
             WHEN LOWER(s.name) = LOWER(?) THEN 1
             WHEN LOWER(s.name) LIKE ? ESCAPE '\\' THEN 2
             WHEN s.name LIKE ? ESCAPE '\\' THEN 3
             ELSE 4
           END ASC,
           s.name ASC,
           f.path ASC
         LIMIT ?`,
      )
      .all(
        ...params,
        q,
        q,
        `${escapeLike(q.toLowerCase())}%`,
        `%${escaped}%`,
        parsed.limit,
      ) as Array<{
      name: string;
      kind: string;
      line: number | null;
      path: string;
    }>;
    return rows.map((row) => ({
      name: scrubText(row.name),
      kind: row.kind,
      path: scrubText(row.path),
      ...(row.line != null ? { line: row.line } : {}),
    }));
  });
}

/** Exact (case-sensitive) definition lookup; file_path disambiguates definitions, not sources. */
export function querySymbolReferences(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rawInput: z.input<typeof SymbolReferencesInput>,
  rootDirs?: GraphRootDirs,
): SymbolReferencesOutputType {
  const input = SymbolReferencesInput.parse(rawInput);
  const path = input.file_path ? toPosix(input.file_path).replace(/^\.\//, "") : null;
  return withDatabase(dbOrPath, (db) => {
    const indexed = Boolean(
      db.prepare("SELECT 1 FROM files WHERE project_id = ? LIMIT 1").get(projectId),
    );
    const freshness = rootDirs ? checkGraphFreshness(db, projectId, rootDirs) : undefined;
    const result: SymbolReferencesOutputType = {
      symbol: input.symbol,
      indexed,
      ...(freshness?.stale ? { stale: true, stale_reason: freshness.reason } : {}),
      definitions: [],
      references: [],
      total: 0,
      truncated: false,
    };
    if (!indexed) return result;
    const where = `s.project_id = ? AND s.name = ?${path === null ? "" : " AND f.path = ?"}`;
    const params = path === null ? [projectId, input.symbol] : [projectId, input.symbol, path];
    const definitions = db
      .prepare(`SELECT s.name, s.kind, f.path, s.line
      FROM symbols s JOIN files f ON f.id = s.file_id AND f.project_id = s.project_id
      WHERE ${where} ORDER BY f.path, s.line, s.id LIMIT 11`)
      .all(...params) as Array<{
      name: string;
      kind: string;
      path: string;
      line: number | null;
    }>;
    result.definitions = definitions.slice(0, 10).map(({ line, ...row }) => ({
      ...row,
      name: scrubText(row.name),
      path: scrubText(row.path),
      ...(line != null && line >= 1 ? { line } : {}),
    }));
    if (definitions.length === 0) return result;

    const kinds = input.include_imports ? "('references', 'imports_symbol')" : "('references')";
    const joins = `FROM symbols s JOIN files f ON f.id = s.file_id AND f.project_id = s.project_id
      JOIN edges e ON e.to_symbol_id = s.id AND e.project_id = s.project_id AND e.to_file_id = f.id
      JOIN files src ON src.id = e.from_file_id AND src.project_id = e.project_id`;
    const selector = `WHERE ${where} AND e.kind IN ${kinds}`;
    result.total = Number(
      db.prepare(`SELECT COUNT(*) AS total ${joins} ${selector}`).get(...params)?.total ?? 0,
    );
    const refs = db
      .prepare(`SELECT src.path, e.kind, owner.name AS from_symbol, e.label, f.path AS target
      ${joins}
      LEFT JOIN symbols owner ON owner.id = e.from_symbol_id AND owner.file_id = src.id AND owner.project_id = src.project_id
      ${selector}
      ORDER BY src.path, CAST(e.label AS INTEGER), e.kind, f.path, e.id LIMIT ?`)
      .all(...params, input.limit) as Array<{
      path: string;
      kind: "imports_symbol" | "references";
      from_symbol: string | null;
      label: string | null;
      target: string;
    }>;
    result.references = refs.map(({ from_symbol, label, ...row }) => {
      const line = Number(label);
      return {
        ...row,
        path: scrubText(row.path),
        target: scrubText(row.target),
        ...(from_symbol == null ? {} : { from_symbol: scrubText(from_symbol) }),
        ...(Number.isSafeInteger(line) && line >= 1 ? { line } : {}),
      };
    });
    result.truncated =
      definitions.length > result.definitions.length || result.total > result.references.length;
    while (jsonByteLength(result) > SYMBOL_REFERENCES_MAX_BYTES) {
      result.truncated = true;
      if (result.references.length > 0) result.references.pop();
      else if (result.definitions.length > 0) result.definitions.pop();
      else break;
    }
    return result;
  });
}

function globPatternToLike(rawPattern: string): string {
  const normalized = toPosix(rawPattern).trim().replace(/^\.\//, "");
  const hasWildcard = normalized.includes("*") || normalized.includes("?");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charAt(i);
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        while (normalized[i + 1] === "*") i++;
        if (normalized[i + 1] === "/") i++;
      }
      out += "%";
    } else if (ch === "?") {
      out += "_";
    } else if (ch === "\\" || ch === "%" || ch === "_") {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return hasWildcard ? out : `%${out}%`;
}

export function findFiles(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rawInput: z.input<typeof FindFilesInput> = {},
): FindFilesOutputType {
  const parsed = FindFilesInput.parse(rawInput);

  return withDatabase(dbOrPath, (db) => {
    const totalFiles = (
      db.prepare("SELECT COUNT(*) AS c FROM files WHERE project_id = ?").get(projectId) as {
        c: number;
      }
    ).c;

    if (totalFiles === 0) {
      return { indexed: false, files: [], truncated: false };
    }

    const clauses = ["f.project_id = ?"];
    const params: Array<string | number> = [projectId];

    if (parsed.prefix) {
      const cleanPrefix = normalizePrefix(parsed.prefix);
      if (cleanPrefix.includes("..")) {
        return { indexed: true, files: [], truncated: false };
      }
      if (cleanPrefix) {
        clauses.push("(f.path = ? OR f.path LIKE ? ESCAPE '\\')");
        params.push(cleanPrefix, `${escapeLike(cleanPrefix)}/%`);
      }
    }

    if (parsed.pattern) {
      const rawPat = toPosix(parsed.pattern).trim();
      if (rawPat.startsWith("/") || rawPat.split("/").includes("..")) {
        return { indexed: true, files: [], truncated: false };
      }
      const likePat = globPatternToLike(rawPat);
      clauses.push("LOWER(f.path) LIKE LOWER(?) ESCAPE '\\'");
      params.push(likePat);
    }

    if (parsed.ext) {
      const cleanExt = parsed.ext.trim().toLowerCase().replace(/^\.+/, "");
      if (!cleanExt || /[/\\*?]/.test(cleanExt)) {
        return { indexed: true, files: [], truncated: false };
      }
      clauses.push("LOWER(f.path) LIKE ? ESCAPE '\\'");
      params.push(`%.${escapeLike(cleanExt)}`);
    }

    const rows = db
      .prepare(
        `SELECT f.path, COUNT(s.id) AS symbol_count
         FROM files f
         LEFT JOIN symbols s ON s.file_id = f.id AND s.project_id = f.project_id
         WHERE ${clauses.join(" AND ")}
         GROUP BY f.id
         ORDER BY f.path ASC
         LIMIT ?`,
      )
      .all(...params, parsed.limit + 1) as Array<{ path: string; symbol_count: number }>;

    const truncated = rows.length > parsed.limit;
    const files = rows.slice(0, parsed.limit).map((row) => ({
      path: scrubText(row.path),
      symbol_count: row.symbol_count,
      is_test: isTestFilePath(row.path),
    }));

    return {
      indexed: true,
      files,
      truncated,
    };
  });
}

export type BuildCodeMapOptions = {
  includeStaleFiles?: boolean;
};

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitCodeMapToMaxBytes(output: CodeMapOutputType, maxBytes: number): CodeMapOutputType {
  if (jsonByteLength(output) <= maxBytes) return output;

  const working: CodeMapOutputType = {
    ...output,
    files: output.files.map((f) => ({
      ...f,
      symbols: [...f.symbols],
      imports: [...f.imports],
      imported_by: [...f.imported_by],
    })),
    tests: [...output.tests],
    ...(output.hits ? { hits: [...output.hits] } : {}),
    truncated: true,
  };

  // Step 1: drop hits from tail, then drop hits entirely
  if (working.hits) {
    while (working.hits.length > 0 && jsonByteLength(working) > maxBytes) {
      working.hits.pop();
    }
    if (working.hits.length === 0) delete working.hits;
  }
  if (jsonByteLength(working) <= maxBytes) return working;

  // Step 2: drop edges (imports / imported_by) from files
  for (let i = working.files.length - 1; i >= 0 && jsonByteLength(working) > maxBytes; i--) {
    const file = working.files[i];
    if (!file) continue;
    while (file.imported_by.length > 0 && jsonByteLength(working) > maxBytes) {
      file.imported_by.pop();
    }
    while (file.imports.length > 0 && jsonByteLength(working) > maxBytes) {
      file.imports.pop();
    }
  }
  if (jsonByteLength(working) <= maxBytes) return working;

  // Step 3: drop symbols from files
  for (let i = working.files.length - 1; i >= 0 && jsonByteLength(working) > maxBytes; i--) {
    const file = working.files[i];
    if (!file) continue;
    while (file.symbols.length > 0 && jsonByteLength(working) > maxBytes) {
      file.symbols.pop();
    }
  }
  if (jsonByteLength(working) <= maxBytes) return working;

  // Step 4: drop tests and extra files if still over budget
  while (working.tests.length > 0 && jsonByteLength(working) > maxBytes) {
    working.tests.pop();
  }
  while (working.files.length > 0 && jsonByteLength(working) > maxBytes) {
    working.files.pop();
  }
  if (working.stale_files && jsonByteLength(working) > maxBytes) {
    while (working.stale_files.length > 0 && jsonByteLength(working) > maxBytes) {
      working.stale_files.pop();
    }
    if (working.stale_files.length === 0) delete working.stale_files;
  }

  return working;
}

export function buildCodeMap(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  rawInput: z.input<typeof CodeMapInput>,
  rootDirs?: GraphRootDirs,
  options?: BuildCodeMapOptions,
): CodeMapOutputType {
  const parsed = CodeMapInput.parse(rawInput);
  const includes = new Set(
    parsed.include ?? [
      ...CODE_MAP_DEFAULT_INCLUDES,
      ...(parsed.query ? (["code_hits"] as const) : []),
    ],
  );

  return withDatabase(dbOrPath, (db) => {
    const freshness = rootDirs
      ? checkGraphFreshness(db, projectId, rootDirs, {
          includeStaleFiles: options?.includeStaleFiles ?? true,
        })
      : undefined;
    const staleBase = freshness?.stale
      ? {
          stale: true,
          ...(freshness.reason ? { stale_reason: freshness.reason } : {}),
          ...(freshness.stale_files?.length ? { stale_files: freshness.stale_files } : {}),
        }
      : {};

    const totalFiles = (
      db.prepare("SELECT COUNT(*) AS c FROM files WHERE project_id = ?").get(projectId) as {
        c: number;
      }
    ).c;

    if (totalFiles === 0) {
      return fitCodeMapToMaxBytes(
        {
          indexed: false,
          ...staleBase,
          files: [],
          tests: [],
          truncated: false,
        },
        parsed.max_bytes,
      );
    }

    const seedPaths: string[] = [];
    const pushSeedPath = (p: string) => {
      const normalized = toPosix(p).trim().replace(/^\.\//, "");
      if (normalized && !seedPaths.includes(normalized)) seedPaths.push(normalized);
    };

    if (parsed.paths) {
      for (const p of parsed.paths) pushSeedPath(p);
    }

    if (parsed.symbols) {
      for (const symName of parsed.symbols) {
        const hits = symbolSearch(db, projectId, {
          query: symName,
          limit: 5,
          match: "contains",
        });
        for (const hit of hits) {
          pushSeedPath(hit.path);
          if (seedPaths.length >= 8) break;
        }
        if (seedPaths.length >= 8) break;
      }
    }

    let codeHits: SearchHit[] | undefined;
    if (parsed.query) {
      const symHits = symbolSearch(db, projectId, {
        query: parsed.query,
        limit: 5,
        match: "contains",
      });
      for (const hit of symHits) {
        pushSeedPath(hit.path);
        if (seedPaths.length >= 8) break;
      }

      const rawCodeHits = hasCodeSearchFts(db)
        ? queryFtsIndex(db, projectId, parsed.query, 8)
        : queryLikeFallback(db, projectId, parsed.query, 8);

      for (const hit of rawCodeHits) {
        if (seedPaths.length >= 8) break;
        const exists = db
          .prepare("SELECT 1 FROM files WHERE project_id = ? AND path = ?")
          .get(projectId, hit.ref);
        if (exists) pushSeedPath(hit.ref);
      }

      if (includes.has("code_hits")) {
        codeHits = rawCodeHits.map((hit) => ({
          source: "code" as const,
          ref: scrubText(hit.ref),
          title: scrubText(hit.title),
          snippet: scrubText(hit.snippet),
          score: hit.score,
        }));
      }
    }

    if (includes.has("docs") && parsed.query) {
      const qLike = `%${escapeLike(parsed.query.toLowerCase())}%`;
      const docRows = db
        .prepare(
          `SELECT slug, title, SUBSTR(content, 1, 240) AS content_preview
           FROM documents
           WHERE project_id = ? AND archived_at IS NULL
             AND (LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(slug) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\')
           ORDER BY updated_at DESC
           LIMIT 4`,
        )
        .all(projectId, qLike, qLike, qLike) as Array<{
        slug: string;
        title: string;
        content_preview: string;
      }>;
      if (docRows.length > 0) {
        const docHits: SearchHit[] = docRows.map((d) => ({
          source: "document" as const,
          ref: scrubText(d.slug),
          title: scrubText(d.title),
          snippet: scrubText(d.content_preview || d.title),
          score: 0.7,
        }));
        codeHits = [...(codeHits ?? []), ...docHits];
      }
    }

    const cappedSeeds = seedPaths.slice(0, 5);
    const seedPlaceholders = cappedSeeds.map(() => "?").join(", ");
    const resolvedSeedRows =
      cappedSeeds.length > 0
        ? (db
            .prepare(
              `SELECT id, path FROM files WHERE project_id = ? AND path IN (${seedPlaceholders})`,
            )
            .all(projectId, ...cappedSeeds) as Array<{ id: number; path: string }>)
        : [];
    const seedIdByPath = new Map(resolvedSeedRows.map((row) => [row.path, row.id]));
    const seedIds = resolvedSeedRows.map((row) => row.id);

    const batchedEdges =
      includes.has("edges") && seedIds.length > 0
        ? queryBatchedEdgesForFileIds(db, projectId, seedIds, 40, parsed.depth, parsed.direction)
        : [];

    const symbolsByFileId = new Map<number, Array<{ name: string; kind: string; line: number }>>();
    if (includes.has("symbols") && seedIds.length > 0) {
      const idPlaceholders = seedIds.map(() => "?").join(", ");
      const symRows = db
        .prepare(
          `SELECT file_id, name, kind, line
           FROM symbols
           WHERE project_id = ? AND file_id IN (${idPlaceholders})
           ORDER BY file_id, COALESCE(line, 2147483647), id`,
        )
        .all(projectId, ...seedIds) as Array<{
        file_id: number;
        name: string;
        kind: string;
        line: number | null;
      }>;
      for (const row of symRows) {
        if (row.line == null || !Number.isSafeInteger(row.line) || row.line < 1) continue;
        let list = symbolsByFileId.get(row.file_id);
        if (!list) {
          list = [];
          symbolsByFileId.set(row.file_id, list);
        }
        if (list.length < MAX_NEIGHBOR_FILE_SYMBOLS) {
          list.push({ name: row.name, kind: row.kind, line: row.line });
        }
      }
    }

    const impactCountByPath = new Map<string, number>();
    if (includes.has("impact") && resolvedSeedRows.length > 0) {
      ensureTestFileSqlFunction(db);
      for (const seed of resolvedSeedRows) {
        const res = db
          .prepare(
            `WITH RECURSIVE reach(file_id, distance, trail) AS (
               SELECT ?, 0, ',' || ? || ','
               UNION ALL
               SELECT e.from_file_id, r.distance + 1, r.trail || e.from_file_id || ','
               FROM reach r
               JOIN edges e ON e.project_id = ? AND e.to_file_id = r.file_id AND e.kind IN ${FILE_EDGE_KINDS_SQL}
               JOIN files f ON f.id = e.from_file_id
               WHERE r.distance < ?
                 AND e.from_file_id IS NOT NULL
                 AND e.from_file_id != r.file_id
                 AND instr(r.trail, ',' || e.from_file_id || ',') = 0
                 AND is_test_file_path(f.path) = 0
             )
             SELECT COUNT(DISTINCT file_id) AS cnt FROM reach WHERE distance >= 1`,
          )
          .get(seed.id, seed.id, projectId, parsed.depth) as { cnt: number };
        impactCountByPath.set(seed.path, res.cnt);
      }
    }

    const files: CodeMapFile[] = [];
    for (const seedPath of cappedSeeds) {
      const fileId = seedIdByPath.get(seedPath);
      if (fileId === undefined) continue;
      const imports: string[] = [];
      const importedBy: string[] = [];
      if (includes.has("edges")) {
        for (const edge of batchedEdges) {
          if (
            parsed.direction !== "in" &&
            edge.from_file_id === fileId &&
            !imports.includes(edge.to_path)
          ) {
            imports.push(edge.to_path);
          }
          if (
            parsed.direction !== "out" &&
            edge.to_file_id === fileId &&
            !importedBy.includes(edge.from_path)
          ) {
            importedBy.push(edge.from_path);
          }
        }
      }
      const impactCount = impactCountByPath.get(seedPath);
      files.push({
        path: scrubText(seedPath),
        symbols: includes.has("symbols")
          ? (symbolsByFileId.get(fileId) ?? []).map((symbol) => ({
              ...symbol,
              name: scrubText(symbol.name),
            }))
          : [],
        imports: imports.map((path) => scrubText(path)),
        imported_by: importedBy.map((path) => scrubText(path)),
        ...(impactCount !== undefined ? { impact_count: impactCount } : {}),
      });
    }

    const tests =
      includes.has("tests") && cappedSeeds.length > 0
        ? mapScopeFilesToTests(db, projectId, cappedSeeds, { depth: parsed.depth, limit: 10 }).map(
            (path) => scrubText(path),
          )
        : [];

    const rawOutput: CodeMapOutputType = {
      indexed: true,
      ...staleBase,
      files,
      tests,
      ...(codeHits !== undefined ? { hits: codeHits } : {}),
      truncated: false,
    };

    return fitCodeMapToMaxBytes(rawOutput, parsed.max_bytes);
  });
}
