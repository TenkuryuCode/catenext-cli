import type { DatabaseSync } from "node:sqlite";
import {
  GraphSummaryInput,
  type GraphSummaryInputType,
  type GraphSummaryOutputType,
} from "@catenext/shared";
import { FILE_EDGE_KINDS_SQL, withDatabase } from "./db-helpers.js";
import {
  freshnessFields,
  type GraphRootDir,
  groupForPath,
  isTestFilePath,
  normalizePrefix,
} from "./summary-shared.js";

const MAX_GROUP_EDGES = 30;
const MAX_KEY_SYMBOLS = 6;
const MAX_MERMAID_NODES = 25;

function sanitizeMermaidLabel(label: string): string {
  return (
    label
      .replace(/["`<>[\]{}\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim() || "module"
  );
}

function renderMermaid(
  groups: GraphSummaryOutputType["groups"],
  groupEdges: GraphSummaryOutputType["group_edges"],
): string {
  const lines = ["flowchart LR"];
  const edgeParticipants = new Set<string>();
  for (const edge of groupEdges) {
    edgeParticipants.add(edge.from);
    edgeParticipants.add(edge.to);
  }
  const selected = [
    ...groups.filter((g) => edgeParticipants.has(g.group)),
    ...groups.filter((g) => !edgeParticipants.has(g.group)),
  ].slice(0, MAX_MERMAID_NODES);

  const nodeIdByGroup = new Map<string, string>();
  for (let i = 0; i < selected.length; i++) {
    const group = selected[i];
    if (!group) continue;
    const id = `g${i}`;
    nodeIdByGroup.set(group.group, id);
    const unit = group.files === 1 ? "file" : "files";
    const label = sanitizeMermaidLabel(`${group.group} (${group.files} ${unit})`);
    lines.push(`  ${id}["${label}"]`);
  }

  for (const edge of groupEdges) {
    const fromId = nodeIdByGroup.get(edge.from);
    const toId = nodeIdByGroup.get(edge.to);
    if (fromId && toId) {
      lines.push(`  ${fromId} -->|${edge.count}| ${toId}`);
    }
  }

  return lines.join("\n");
}

/**
 * One definition of "indexed file": a row in the graph `files` table (what `catenext index`
 * reports). graph_summary narrows that set (tests excluded by default, optional prefix), so the
 * coverage block makes the gap explicit instead of leaving two unexplained numbers.
 */
function buildCoverage(
  indexedFiles: number,
  excludedTests: number,
  excludedByPrefix: number,
  prefix: string | undefined,
): NonNullable<GraphSummaryOutputType["coverage"]> {
  const reasons: string[] = [];
  if (excludedTests > 0) {
    reasons.push(`${excludedTests} test files (pass include_tests=true to count them)`);
  }
  if (excludedByPrefix > 0 && prefix) {
    reasons.push(`${excludedByPrefix} files outside prefix "${prefix}"`);
  }
  return {
    indexed_files: indexedFiles,
    excluded_tests: excludedTests,
    excluded_by_prefix: excludedByPrefix,
    ...(reasons.length > 0
      ? {
          note: `totals.files excludes ${reasons.join(" and ")}; \`catenext index\` counts all ${indexedFiles} indexed files.`,
        }
      : {}),
  };
}

export function summarizeProjectGraph(
  dbOrPath: DatabaseSync | string,
  projectId: string,
  opts: Partial<GraphSummaryInputType> = {},
  rootDirs?: GraphRootDir[],
): GraphSummaryOutputType {
  const parsed = GraphSummaryInput.parse(opts);
  const prefix = normalizePrefix(parsed.prefix);
  return withDatabase(dbOrPath, (db) => {
    const freshness = freshnessFields(db, projectId, rootDirs);
    const fileRows = db
      .prepare("SELECT id, path FROM files WHERE project_id = ?")
      .all(projectId) as Array<{ id: number; path: string }>;

    if (fileRows.length === 0) {
      return {
        indexed: false,
        ...freshness,
        totals: { files: 0, symbols: 0, edges: 0 },
        groups: [],
        group_edges: [],
        hubs: [],
      };
    }

    const testFilteredRows = parsed.include_tests
      ? fileRows
      : fileRows.filter((file) => !isTestFilePath(file.path));
    const activeFileRows = prefix
      ? testFilteredRows.filter(
          (file) => file.path === prefix || file.path.startsWith(`${prefix}/`),
        )
      : testFilteredRows;
    const coverage = buildCoverage(
      fileRows.length,
      fileRows.length - testFilteredRows.length,
      testFilteredRows.length - activeFileRows.length,
      prefix,
    );

    if (activeFileRows.length === 0) {
      return {
        indexed: true,
        ...freshness,
        totals: { files: 0, symbols: 0, edges: 0 },
        coverage,
        groups: [],
        group_edges: [],
        hubs: [],
        ...(parsed.include_mermaid ? { mermaid: renderMermaid([], []) } : {}),
      };
    }

    const symbolRows = db
      .prepare(
        `SELECT file_id, name
         FROM symbols
         WHERE project_id = ?
         ORDER BY file_id, COALESCE(line, 2147483647), id`,
      )
      .all(projectId) as Array<{ file_id: number; name: string }>;

    const edgeRows = db
      .prepare(
        `SELECT from_file_id, to_file_id FROM edges WHERE project_id = ? AND kind IN ${FILE_EDGE_KINDS_SQL}`,
      )
      .all(projectId) as Array<{ from_file_id: number | null; to_file_id: number | null }>;

    const filesById = new Map<
      number,
      {
        path: string;
        group: string;
        in_edges: number;
        out_edges: number;
        symbol_count: number;
        key_symbols: string[];
      }
    >();
    const groupStats = new Map<
      string,
      {
        group: string;
        files: number;
        symbols: number;
        edges_in: number;
        edges_out: number;
      }
    >();

    for (const file of activeFileRows) {
      const group = groupForPath(file.path, parsed.depth);
      filesById.set(file.id, {
        path: file.path,
        group,
        in_edges: 0,
        out_edges: 0,
        symbol_count: 0,
        key_symbols: [],
      });
      const existingGroup = groupStats.get(group);
      if (existingGroup) {
        existingGroup.files += 1;
      } else {
        groupStats.set(group, { group, files: 1, symbols: 0, edges_in: 0, edges_out: 0 });
      }
    }

    let filteredSymbols = 0;
    for (const sym of symbolRows) {
      const file = filesById.get(sym.file_id);
      if (!file) continue;
      filteredSymbols += 1;
      file.symbol_count += 1;
      if (file.key_symbols.length < MAX_KEY_SYMBOLS && !file.key_symbols.includes(sym.name)) {
        file.key_symbols.push(sym.name);
      }
      const group = groupStats.get(file.group);
      if (group) group.symbols += 1;
    }

    let filteredEdges = 0;
    const groupEdgeCounts = new Map<string, { from: string; to: string; count: number }>();
    for (const edge of edgeRows) {
      if (edge.from_file_id === null || edge.to_file_id === null) continue;
      const fromFile = filesById.get(edge.from_file_id);
      const toFile = filesById.get(edge.to_file_id);
      if (!fromFile || !toFile) continue;
      filteredEdges += 1;

      if (edge.from_file_id !== edge.to_file_id) {
        fromFile.out_edges += 1;
        toFile.in_edges += 1;
      }

      if (fromFile.group !== toFile.group) {
        const fromGroup = groupStats.get(fromFile.group);
        const toGroup = groupStats.get(toFile.group);
        if (fromGroup) fromGroup.edges_out += 1;
        if (toGroup) toGroup.edges_in += 1;

        const key = `${fromFile.group}\0${toFile.group}`;
        const existingEdge = groupEdgeCounts.get(key);
        if (existingEdge) {
          existingEdge.count += 1;
        } else {
          groupEdgeCounts.set(key, { from: fromFile.group, to: toFile.group, count: 1 });
        }
      }
    }

    const groups = [...groupStats.values()].sort(
      (a, b) =>
        b.edges_in + b.edges_out - (a.edges_in + a.edges_out) ||
        b.files - a.files ||
        a.group.localeCompare(b.group),
    );

    const group_edges = [...groupEdgeCounts.values()]
      .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
      .slice(0, MAX_GROUP_EDGES);

    const hubs = [...filesById.values()]
      .sort(
        (a, b) =>
          b.in_edges + b.out_edges - (a.in_edges + a.out_edges) ||
          b.symbol_count - a.symbol_count ||
          a.path.localeCompare(b.path),
      )
      .slice(0, parsed.max_hubs);

    return {
      indexed: true,
      ...freshness,
      totals: {
        files: activeFileRows.length,
        symbols: filteredSymbols,
        edges: filteredEdges,
      },
      coverage,
      groups,
      group_edges,
      hubs,
      ...(parsed.include_mermaid ? { mermaid: renderMermaid(groups, group_edges) } : {}),
    };
  });
}
