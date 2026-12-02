import { createStyler, getGlyphs, type Styler } from "../../ui/color.js";
import {
  EXPLAIN_ENTRIES,
  type ExplainEntry,
  findExplainEntry,
  suggestExplainTopics,
} from "./explain-catalog.js";

export interface ExplainOptions {
  list?: boolean;
  json?: boolean;
  pretty?: boolean;
  color?: boolean;
}

function serializeJson(value: unknown, pretty?: boolean): string {
  return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

/** Format the full list of glossary terms and error codes for human reading. */
export function formatExplainList(styler: Styler = createStyler({ color: false })): string {
  const glossary = EXPLAIN_ENTRIES.filter((e) => e.category === "glossary");
  const errors = EXPLAIN_ENTRIES.filter((e) => e.category === "error");

  const lines: string[] = [];
  lines.push(styler.bold("Glosarium & Kode Error Catenext"));
  lines.push("");

  lines.push(styler.cyan(styler.bold(`Istilah Inti (${glossary.length})`)));
  const glossaryPad = Math.max(...glossary.map((e) => e.key.length)) + 2;
  for (const entry of glossary) {
    lines.push(`  ${styler.bold(entry.key.padEnd(glossaryPad))}${entry.summary}`);
  }

  lines.push("");
  lines.push(styler.yellow(styler.bold(`Kode Error CLI (${errors.length})`)));
  const errorPad = Math.max(...errors.map((e) => e.key.length)) + 2;
  for (const entry of errors) {
    lines.push(`  ${styler.bold(entry.key.padEnd(errorPad))}${entry.summary}`);
  }

  lines.push("");
  lines.push(
    styler.dim(
      "Tip: jalankan `catenext explain <istilah|kode_error>` untuk penjelasan & langkah perbaikan.",
    ),
  );
  return lines.join("\n");
}

/** Format a single explain entry for human reading. */
export function formatExplainEntry(
  entry: ExplainEntry,
  styler: Styler = createStyler({ color: false }),
): string {
  const badge = entry.category === "error" ? styler.red("[kode error]") : styler.cyan("[istilah]");
  const lines: string[] = [];
  lines.push(`${styler.bold(entry.title)} ${badge}`);
  lines.push(styler.dim(entry.summary));
  lines.push("");
  lines.push(styler.bold("Penjelasan:"));
  lines.push(`  ${entry.explanation}`);

  if (entry.steps.length > 0) {
    lines.push("");
    lines.push(
      styler.bold(entry.category === "error" ? "Langkah perbaikan:" : "Cara kerja / langkah:"),
    );
    entry.steps.forEach((step, idx) => {
      lines.push(`  ${idx + 1}. ${step}`);
    });
  }

  if (entry.related && entry.related.length > 0) {
    lines.push("");
    lines.push(`${styler.dim("Terkait:")} ${entry.related.join(", ")}`);
  }

  return lines.join("\n");
}

/** Format a not-found message with optional fuzzy suggestions. */
export function formatExplainNotFound(
  topic: string,
  suggestions: string[],
  styler: Styler = createStyler({ color: false }),
): string {
  const cross = styler.red(getGlyphs().cross);
  const lines: string[] = [`${cross} Topik atau kode error "${topic}" tidak ditemukan.`];
  if (suggestions.length > 0) {
    lines.push(`  Mungkin maksud Anda: ${suggestions.join(", ")}`);
  }
  lines.push(
    styler.dim("  Jalankan `catenext explain --list` untuk melihat semua istilah dan kode error."),
  );
  return lines.join("\n");
}

/** Execute `catenext explain [topic]` and print to stdout/stderr. */
export function explainShow(topic?: string, opts: ExplainOptions = {}): void {
  const styler = createStyler({ color: opts.color, json: opts.json });

  if (opts.list || !topic || !topic.trim()) {
    if (opts.json) {
      const glossary = EXPLAIN_ENTRIES.filter((e) => e.category === "glossary");
      const errors = EXPLAIN_ENTRIES.filter((e) => e.category === "error");
      console.log(serializeJson({ kind: "list", glossary, errors }, opts.pretty));
      return;
    }
    console.log(formatExplainList(styler));
    return;
  }

  const entry = findExplainEntry(topic);
  if (entry) {
    if (opts.json) {
      console.log(serializeJson({ kind: "entry", ...entry }, opts.pretty));
      return;
    }
    console.log(formatExplainEntry(entry, styler));
    return;
  }

  const suggestions = suggestExplainTopics(topic);
  process.exitCode = 1;
  if (opts.json) {
    console.log(
      serializeJson(
        {
          ok: false,
          error: "unknown_topic",
          query: topic,
          suggestions,
        },
        opts.pretty,
      ),
    );
    return;
  }
  console.error(formatExplainNotFound(topic, suggestions, styler));
}
