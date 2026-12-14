import { estimateTokens, type PlatformId } from "@catenext/shared";
import { planSubagents } from "../agents/subagents.js";
import { CONFIG_PATH, parseConfig, readConfig } from "../core/config.js";
import {
  discoverSkillCatalog,
  formatSkillCatalogSummary,
  type SkillCatalogResult,
} from "../skills/index.js";
import { checkBadge, createStyler, type Styler } from "../ui/index.js";
import type { DriftKind, SetupDriftPlan } from "./drift.js";
import { type FileChange, renderDiff } from "./index.js";
import { type FileEdit, summarize } from "./maintenance.js";
import { type PersonaSeedMode, personasForSeed, reconfigurePersonaAdditions } from "./seed.js";

export type InitDryRunPreview = {
  personaSeed: PersonaSeedMode;
  personaAliases: string[];
  /** Set when planned against existing personas (reconfigure): only additions are listed. */
  mergedWithExisting?: boolean;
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
  useExistingConfig?: boolean;
  createOnly?: boolean;
  /** Existing project personas; when set, plan only the merge additions. */
  existingPersonas?: readonly { alias: string }[];
}): Promise<InitDryRunPreview> {
  const configChange = opts.changes.find((c) => c.path === CONFIG_PATH);
  const config = configChange
    ? parseConfig(configChange.after)
    : opts.useExistingConfig
      ? await readConfig(opts.root).catch(() => null)
      : null;
  const stack = config?.stack ?? opts.stack;
  const seeded = opts.existingPersonas
    ? reconfigurePersonaAdditions(opts.personaSeed, stack, opts.existingPersonas)
    : personasForSeed(opts.personaSeed, stack);
  const personas = seeded.map((p) => ({
    ...p,
    scope: "project" as const,
  }));
  const [sub, skillCatalog] = await Promise.all([
    planSubagents(
      opts.root,
      personas,
      opts.platforms,
      {
        stack,
        repoName: config?.repo_name,
        layout: config?.layout,
        projectContext: config?.project_context,
      },
      { keepObsolete: true, createOnly: opts.createOnly, detectOpenCodeVersion: true },
    ),
    discoverSkillCatalog(opts.root, {
      platforms: opts.platforms,
      includeUserGlobal: opts.includeUserGlobalSkills,
      homeDir: opts.homeDir,
    }),
  ]);
  return {
    personaSeed: opts.personaSeed,
    personaAliases: personas.map((p) => p.alias),
    ...(opts.existingPersonas ? { mergedWithExisting: true } : {}),
    stubEdits: sub.edits,
    skipped: sub.skipped,
    skillCatalog,
  };
}

const KIND_MARK: Record<DriftKind, string> = { add: "+", change: "~", retire: "-", user: "!" };

/** Full per-file preview: header, entry list (+ ~ - !) and unified diff for every file. */
export function renderSetupDriftPlan(
  plan: SetupDriftPlan,
  styler: Styler = createStyler(),
): string[] {
  const lines: string[] = [];
  if (plan.staleVersions.length > 0) {
    const cli = plan.cliVersion ? `, CLI sekarang v${plan.cliVersion}` : "";
    lines.push(
      styler.yellow(`Setup lama terdeteksi (stub dibuat v${plan.staleVersions.join(", v")}${cli})`),
    );
    lines.push("");
  }
  const paint = (kind: DriftKind, text: string): string =>
    kind === "add"
      ? styler.green(text)
      : kind === "change"
        ? styler.yellow(text)
        : kind === "retire"
          ? styler.red(text)
          : styler.dim(text);
  for (const file of plan.files) {
    const verb =
      file.action === "create" ? "dibuat" : file.action === "delete" ? "dihapus" : "diubah";
    lines.push(styler.bold(`${file.path} (${verb})`));
    for (const entry of file.entries) {
      const note = entry.kind === "user" ? " (milik pengguna, tidak disentuh)" : "";
      lines.push(`  ${paint(entry.kind, `${KIND_MARK[entry.kind]} ${entry.label}${note}`)}`);
    }
    lines.push(renderDiff([{ path: file.path, before: file.before, after: file.after }]).trimEnd());
    lines.push("");
  }
  return lines;
}

/** Help text for setup commands that refuse to write without a TTY or `--yes`. */
export const NON_TTY_APPLY_HELP = `
Tanpa terminal interaktif (CI, pipe, agen) dan tanpa --yes, tidak ada file yang ditulis:
peringatan dicetak di awal keluaran (stderr) dan exit code bernilai 1.
--json tetap menulis JSON valid ke stdout (applied: false, needs_yes: true).
--dry-run hanya menampilkan rencana dan keluar 0 bila tidak ada temuan yang perlu --fix.`;

/**
 * Warning printed before any plan output when a non-TTY run would change files
 * but `--yes` is missing, so it is never buried below the plan.
 */
export function nonTtyApplyWarning(changeCount: number): string {
  return `! Tidak ada yang ditulis: ${changeCount} file akan berubah, tetapi tanpa terminal interaktif perlu --yes untuk menerapkan (atau --dry-run untuk pratinjau).`;
}

/** Full example command shown by reconfigure errors (`<slice>` when unknown). */
export const RECONFIGURE_EXAMPLE = (slice = "<slice>"): string =>
  `catenext init --reconfigure ${slice} --answers .catenext/init-answers.yaml`;

const SETUP_ACTION_LABEL = { create: "dibuat", update: "diubah", delete: "dihapus" } as const;

/** Human line for one planned setup file; JSON keeps the English `action` value. */
export function formatSetupFileLine(file: {
  readonly path: string;
  readonly action: string;
  readonly token_delta: number;
}): string {
  const label = SETUP_ACTION_LABEL[file.action as keyof typeof SETUP_ACTION_LABEL] ?? file.action;
  const delta = `${file.token_delta >= 0 ? "+" : ""}${file.token_delta}`;
  return `${label} ${file.path} (${delta} perkiraan token)`;
}

/** Setup preview never emits raw existing or generated file content. */
export function setupFileSummary(edits: readonly FileEdit[]) {
  return edits.map(({ path, before, after }) => ({
    path: path.replaceAll("\\", "/"),
    action: after === null ? "delete" : before === null ? "create" : "update",
    token_delta: estimateTokens(after ?? "") - estimateTokens(before ?? ""),
  }));
}

export function formatInitDryRunPreview(
  preview: InitDryRunPreview,
  styler: Styler = createStyler(),
  options: { readonly verbose?: boolean } = {},
): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push(styler.bold("(dry-run) SQLite seed (tidak ditulis):"));
  if (preview.personaSeed === "none") {
    lines.push(`  ${checkBadge("warn", styler)} personas: (lewati)`);
  } else if (preview.mergedWithExisting) {
    lines.push(
      preview.personaAliases.length > 0
        ? `  ${checkBadge(true, styler)} persona baru: ${preview.personaAliases.join(", ")}`
        : `  ${checkBadge(true, styler)} personas: (tidak ada persona baru)`,
    );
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

  const skillLines = formatSkillCatalogSummary(preview.skillCatalog, options);
  if (skillLines.length > 0) {
    lines.push("");
    lines.push(styler.bold("(dry-run) Skill:"));
    for (const line of skillLines) {
      lines.push(`  ${line}`);
    }
  }
  return lines;
}
