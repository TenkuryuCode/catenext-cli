import { type ProjectContext, renderCore, renderRepoContext } from "@catenext/shared";
import { renderLayerRulesMarkdown, type StackLayerSpec } from "./clean-code-baseline.js";
import {
  brokenSectionMessage,
  locateSection,
  removeMarkedSection,
  upsertMarkedSection,
} from "./marked-section.js";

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

/** Message for an AGENTS.md whose markers cannot be trusted, else undefined. */
export function brokenAgentsBlock(source: string | null): string | undefined {
  const found = locateSection(source ?? "", BLOCK_START, BLOCK_END);
  return found.state === "broken" ? brokenSectionMessage(AGENTS_MD, found.reason) : undefined;
}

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
  return upsertMarkedSection(source, BLOCK_START, BLOCK_END, block, "# AGENTS.md");
}

/** Hapus blok (untuk `catenext remove`). Mengembalikan null bila file jadi kosong. */
export function removeAgentsBlock(source: string): string | null {
  return removeMarkedSection(source, BLOCK_START, BLOCK_END, "# AGENTS.md");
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
