import { type ProjectContext, renderCore, renderRepoContext } from "@catenext/shared";
import {
  removeMarkedSection,
  renderLayerRulesMarkdown,
  type StackLayerSpec,
  upsertMarkedSection,
} from "./clean-code-baseline.js";

/**
 * Blok Catenext di AGENTS.md: aturan orchestrator untuk agen utama (dibaca Claude Code,
 * Cursor, Codex, OpenCode, dll.) plus fallback CLI untuk agen tanpa MCP. Dibatasi penanda
 * agar `init` idempoten dan `remove` bisa membersihkannya tanpa menyentuh isi lain.
 */
export const AGENTS_MD = "AGENTS.md";
export const BLOCK_START = "<!-- catenext:start -->";
export const BLOCK_END = "<!-- catenext:end -->";
export const LAYER_RULES_START = "<!-- catenext:layer-rules:start -->";
export const LAYER_RULES_END = "<!-- catenext:layer-rules:end -->";

export function renderAgentsBlock(
  context?: ProjectContext,
  stack?: readonly string[],
  version?: string,
): string {
  return [
    BLOCK_START,
    ...(version ? [`<!-- catenext:version ${version} -->`] : []),
    "## Catenext: orchestrator & subagent",
    "",
    renderCore(),
    ...(context || stack !== undefined ? ["", renderRepoContext(context, stack)] : []),
    BLOCK_END,
  ].join("\n");
}

const BLOCK_RE = new RegExp(`${BLOCK_START}[\\s\\S]*?${BLOCK_END}`);

/** Sisipkan atau perbarui blok; isi AGENTS.md lain tidak diubah. */
export function extractAgentsBlock(source: string): string | undefined {
  return BLOCK_RE.exec(source)?.[0];
}

export function upsertAgentsBlock(
  source: string | null,
  context?: ProjectContext,
  stack?: readonly string[],
  version?: string,
): string {
  const block = renderAgentsBlock(context, stack, version);
  if (source === null || source.trim() === "") return `# AGENTS.md\n\n${block}\n`;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const normalized = eol === "\n" ? block : block.replace(/\n/g, eol);
  if (BLOCK_RE.test(source)) return source.replace(BLOCK_RE, () => normalized);
  const sep = source.endsWith(`${eol}${eol}`) ? "" : source.endsWith(eol) ? eol : `${eol}${eol}`;
  return `${source}${sep}${normalized}${eol}`;
}

/** Hapus blok (untuk `catenext remove`). Mengembalikan null bila file jadi kosong. */
export function removeAgentsBlock(source: string): string | null {
  if (!BLOCK_RE.test(source)) return source;
  const out = source.replace(new RegExp(`(\\r?\\n)*${BLOCK_RE.source}(\\r?\\n)?`), "\n");
  const rest = out.trim();
  if (rest === "" || rest === "# AGENTS.md") return null;
  return `${out.replace(/\s+$/, "")}\n`;
}

/** Render stack-specific clean-code layering rules block for `AGENTS.md`. */
export function renderAgentsLayerRulesBlock(specs: readonly StackLayerSpec[]): string {
  return [LAYER_RULES_START, renderLayerRulesMarkdown(specs), LAYER_RULES_END].join("\n");
}

/** Upsert stack-specific clean-code layering rules into `AGENTS.md` idempotently. */
export function upsertAgentsLayerRules(
  source: string | null,
  specs: readonly StackLayerSpec[],
): string {
  return upsertMarkedSection(
    source,
    LAYER_RULES_START,
    LAYER_RULES_END,
    renderAgentsLayerRulesBlock(specs),
    "# AGENTS.md",
  );
}

/** Remove the managed layering-rules block from `AGENTS.md`. */
export function removeAgentsLayerRules(source: string): string | null {
  return removeMarkedSection(source, LAYER_RULES_START, LAYER_RULES_END, "# AGENTS.md");
}
