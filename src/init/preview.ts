import type { PlatformId } from "@catenext/shared";
import { planSubagents } from "../agents/subagents.js";
import { CONFIG_PATH, parseConfig } from "../core/config.js";
import {
  discoverSkillCatalog,
  formatSkillCatalogSummary,
  type SkillCatalogResult,
} from "../skills/index.js";
import { checkBadge, createStyler, type Styler } from "../ui/index.js";
import type { FileChange } from "./index.js";
import { type FileEdit, summarize } from "./maintenance.js";
import { type PersonaSeedMode, personasForSeed } from "./seed.js";

export type InitDryRunPreview = {
  personaSeed: PersonaSeedMode;
  personaAliases: string[];
  stubEdits: FileEdit[];
  skipped: string[];
  skillCatalog: SkillCatalogResult;
};

/** Plan SQLite seed + agent stubs after init without writing state or stub files. */
export async function planInitDryRunPreview(opts: {
  root: string;
  changes: FileChange[];
  platforms: readonly PlatformId[];
  personaSeed: PersonaSeedMode;
  stack: string[];
  includeUserGlobalSkills?: boolean;
  homeDir?: string;
}): Promise<InitDryRunPreview> {
  const configChange = opts.changes.find((c) => c.path === CONFIG_PATH);
  const config = configChange ? parseConfig(configChange.after) : null;
  const stack = config?.stack ?? opts.stack;
  const personas = personasForSeed(opts.personaSeed, stack).map((p) => ({
    ...p,
    scope: "project" as const,
  }));
  const [sub, skillCatalog] = await Promise.all([
    planSubagents(opts.root, personas, opts.platforms, {
      stack,
      repoName: config?.repo_name,
      layout: config?.layout,
    }),
    discoverSkillCatalog(opts.root, {
      platforms: opts.platforms,
      includeUserGlobal: opts.includeUserGlobalSkills,
      homeDir: opts.homeDir,
    }),
  ]);
  return {
    personaSeed: opts.personaSeed,
    personaAliases: personas.map((p) => p.alias),
    stubEdits: sub.edits,
    skipped: sub.skipped,
    skillCatalog,
  };
}

export function formatInitDryRunPreview(
  preview: InitDryRunPreview,
  styler: Styler = createStyler(),
): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push(styler.bold("(dry-run) SQLite seed (tidak ditulis):"));
  if (preview.personaSeed === "none") {
    lines.push(`  ${checkBadge("warn", styler)} personas: (lewati)`);
  } else {
    lines.push(
      preview.personaAliases.length > 0
        ? `  ${checkBadge(true, styler)} personas: ${preview.personaAliases.join(", ")}`
        : `  ${checkBadge("warn", styler)} personas: (kosong)`,
    );
  }
  lines.push(
    `  ${checkBadge(true, styler)} dokumen starter: blueprint, orchestrator, permissions, sync-board`,
  );

  lines.push("");
  lines.push(styler.bold("(dry-run) Stub agen (preview, belum ditulis):"));
  if (preview.stubEdits.length === 0) {
    lines.push(`  ${styler.dim("(tidak ada stub baru)")}`);
  } else {
    for (const line of summarize(preview.stubEdits)) {
      lines.push(`  ${checkBadge(true, styler)} ${line}`);
    }
  }
  for (const path of preview.skipped) {
    lines.push(
      `  ${checkBadge("warn", styler)} ${path} sudah ada dan bukan milik Catenext; dilewati.`,
    );
  }

  const skillLines = formatSkillCatalogSummary(preview.skillCatalog);
  if (skillLines.length > 0) {
    lines.push("");
    lines.push(styler.bold("(dry-run) Skills:"));
    for (const line of skillLines) {
      lines.push(`  ${line}`);
    }
  }
  return lines;
}
