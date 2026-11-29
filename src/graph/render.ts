import type { GraphImpactOutputType, GraphSummaryOutputType } from "@catenext/shared";
import { normalizePrefix } from "./summary-shared.js";

function escapeCell(text: string): string {
  return text
    .replaceAll("|", "\\|")
    .replaceAll("`", "'")
    .replace(/[\r\n]+/g, " ");
}

export function renderArchitectureMarkdown(
  summary: GraphSummaryOutputType,
  opts: { title?: string; depth?: number; includeTests?: boolean; prefix?: string } = {},
): string {
  const title = opts.title ?? "Project architecture";
  const lines: string[] = [`# ${title}`, ""];

  if (!summary.indexed) {
    lines.push(
      "Code graph is not indexed yet. Run `catenext index` to build the local SQLite code graph.",
    );
    return `${lines.join("\n")}\n`;
  }

  const normalizedPrefix = normalizePrefix(opts.prefix);
  const scopeNotes: string[] = [];
  if (opts.depth !== undefined) scopeNotes.push(`depth=${opts.depth}`);
  if (normalizedPrefix) scopeNotes.push(`prefix=${escapeCell(normalizedPrefix)}`);
  const depthNote = scopeNotes.length > 0 ? ` (${scopeNotes.join(", ")})` : "";
  lines.push(
    `Auto-generated from local SQLite code graph${depthNote}: **${summary.totals.files}** files, **${summary.totals.symbols}** symbols, **${summary.totals.edges}** import edges across **${summary.groups.length}** module groups.`,
  );
  if (opts.includeTests === false) {
    lines.push("", "_Test files excluded (`include_tests=false`)._");
  }
  if (summary.stale) {
    const reason = summary.stale_reason ? ` (${summary.stale_reason})` : "";
    lines.push(
      "",
      `> Warning: local code graph index is stale${reason}. Run \`catenext index\` to refresh.`,
    );
  }

  if (summary.mermaid) {
    lines.push("", "## Module Dependency Graph", "", "```mermaid", summary.mermaid, "```");
  }

  if (summary.groups.length > 0) {
    lines.push(
      "",
      "## Module Groups",
      "",
      "| Group | Files | Symbols | Edges In | Edges Out |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const g of summary.groups) {
      lines.push(
        `| \`${escapeCell(g.group)}\` | ${g.files} | ${g.symbols} | ${g.edges_in} | ${g.edges_out} |`,
      );
    }
  }

  if (summary.group_edges.length > 0) {
    lines.push(
      "",
      "## Key Dependency Flows",
      "",
      "| From | To | Imports |",
      "| --- | --- | ---: |",
    );
    for (const edge of summary.group_edges) {
      lines.push(`| \`${escapeCell(edge.from)}\` | \`${escapeCell(edge.to)}\` | ${edge.count} |`);
    }
  }

  if (summary.hubs.length > 0) {
    lines.push(
      "",
      "## Architectural Hubs",
      "",
      "| File | Group | In | Out | Symbols | Key Symbols |",
      "| --- | --- | ---: | ---: | ---: | --- |",
    );
    for (const hub of summary.hubs) {
      const syms = hub.key_symbols.length
        ? hub.key_symbols.map((s) => `\`${escapeCell(s)}\``).join(", ")
        : "-";
      lines.push(
        `| \`${escapeCell(hub.path)}\` | \`${escapeCell(hub.group)}\` | ${hub.in_edges} | ${hub.out_edges} | ${hub.symbol_count} | ${syms} |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function renderImpactMarkdown(impact: GraphImpactOutputType): string {
  const lines: string[] = [`# Impact analysis: \`${escapeCell(impact.target)}\``, ""];

  if (!impact.indexed) {
    lines.push(
      "Code graph is not indexed yet. Run `catenext index` to build the local SQLite code graph.",
    );
    return `${lines.join("\n")}\n`;
  }

  if (impact.stale) {
    const reason = impact.stale_reason ? ` (${impact.stale_reason})` : "";
    lines.push(
      `> Warning: local code graph index is stale${reason}. Run \`catenext index\` to refresh.`,
      "",
    );
  }

  const shownNote = impact.truncated ? ` (showing top ${impact.impacted.length})` : "";
  lines.push(`Affected files: **${impact.total_affected}**${shownNote}.`);

  if (impact.impacted.length === 0) {
    lines.push("", "No reverse dependents found.");
    return `${lines.join("\n")}\n`;
  }

  lines.push("", "| File | Distance | Kind | Via | Symbols |", "| --- | ---: | --- | --- | ---: |");
  for (const hit of impact.impacted) {
    const via = hit.via ? `\`${escapeCell(hit.via)}\`` : "-";
    lines.push(
      `| \`${escapeCell(hit.path)}\` | ${hit.distance} | ${hit.kind} | ${via} | ${hit.symbols_count ?? 0} |`,
    );
  }

  return `${lines.join("\n")}\n`;
}
