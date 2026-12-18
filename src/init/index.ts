import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import {
  DEFAULT_PLATFORMS,
  DEFAULT_VERIFY_MAX_WORKERS,
  IdSchema,
  type InitAnswers,
  type PlatformId,
  PlatformIdSchema,
  RepoNameSchema,
} from "@catenext/shared";
import { createTwoFilesPatch } from "diff";
import { MASTER_PROMPT_FILE, planEntryPointers } from "../agents/entry-pointers.js";
import { generatorVersion } from "../agents/subagents.js";
import {
  CONFIG_PATH,
  ConfigError,
  configuredPlatforms,
  parseConfig,
  stateFilePath,
} from "../core/config.js";
import { AGENTS_MD, BLOCK_START, brokenAgentsBlock, upsertAgentsBlock } from "./agents-md.js";
import { buildProjectContext, type ReconfigureSlice, selectContextSlice } from "./answers.js";
import { planClaudeSettings } from "./claude-settings.js";
import { renderChangelogTemplate } from "./clean-code-baseline.js";
import {
  ensureOptionalConfigComments,
  renderNewConfig,
  stripObsoleteConfigKeys,
  updateConfig,
} from "./config-file.js";
import { detectStack } from "./detect.js";
import { inspectContextInputs } from "./detect-project.js";
import { ensureGitignore } from "./gitignore.js";
import { CHANGELOG_MD, detectVersionChange } from "./maintenance.js";
import {
  adapterServerKeys,
  changeMcp,
  entryBase,
  entryMatchesRoot,
  entryPlatform,
  entryRole,
  inspectMcp,
  McpConfigError,
  type McpServerEntry,
  pinnedRole,
  pruneRetiredServers,
  scopedEntry,
  selectedAdapters,
  WINDSURF_UNSUPPORTED,
} from "./mcp-config.js";
import { applyRepoEdits, type FileEdit, readRepoFile } from "./repo-files.js";

export interface InitOptions {
  root: string;
  answers?: InitAnswers;
  reconfigure?: ReconfigureSlice;
  version?: string;
  projectId?: string;
  projectName?: string;
  repoName?: string;
  stack?: string[];
  platforms?: readonly PlatformId[];
  mcpCommand: McpServerEntry;
  /** Explicit `--mcp-command`; otherwise keep valid existing launchers. */
  replaceMcpCommand?: boolean;
  /** Refresh managed artifacts without overwriting unmanaged user files (auto-detected from `version` when omitted). */
  refresh?: boolean;
  agentsMd?: boolean;
  /** Non-fatal notices (e.g. an unmanaged `catenext-worker` entry left alone). */
  onWarning?: (message: string) => void;
}

export interface FileChange extends FileEdit {
  after: string;
}

export function slugifyRepoName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64)
      .replace(/-+$/g, "") || "repo"
  );
}

/** Compute local setup changes without writing files or contacting any service. */
export async function planInit(opts: InitOptions): Promise<FileChange[]> {
  const root = resolve(opts.root);
  if (opts.projectId !== undefined && !IdSchema.safeParse(opts.projectId).success) {
    throw new ConfigError("--project harus berupa UUID yang valid.");
  }
  if (opts.repoName !== undefined && !RepoNameSchema.safeParse(opts.repoName).success) {
    throw new ConfigError("--repo harus slug huruf kecil (a-z, 0-9, '-' atau '_').");
  }
  for (const platform of opts.platforms ?? opts.answers?.platforms ?? []) {
    if (!PlatformIdSchema.safeParse(platform).success)
      throw new ConfigError(`Platform tidak didukung: ${platform}`);
    if (platform === "windsurf") throw new McpConfigError(WINDSURF_UNSUPPORTED);
  }
  const configBefore = await readRepoFile(root, CONFIG_PATH);
  const config = configBefore === null ? null : parseConfig(configBefore);
  if (config && opts.projectId !== undefined && opts.projectId !== config.project_id) {
    throw new ConfigError(
      "--project berbeda dari project_id lokal. Init tidak mengganti identitas proyek yang sudah ada.",
    );
  }
  const previous = config ? configuredPlatforms(config) : [];
  const { answers, reconfigure } = opts;
  if (reconfigure && (!config?.project_context || !answers?.confirmed)) {
    throw new ConfigError(
      `Reconfigure butuh konteks repo yang sudah ada dan jawaban init dengan confirmed: true. Contoh: catenext init --reconfigure ${reconfigure} --answers .catenext/init-answers.yaml`,
    );
  }
  const selected =
    (opts.platforms?.length ? opts.platforms : undefined) ??
    answers?.platforms ??
    (previous.length ? previous : DEFAULT_PLATFORMS);
  const platforms =
    reconfigure === "platforms"
      ? [...(answers?.platforms ?? [])]
      : [...new Set([...previous, ...selected])];
  const versionInfo =
    opts.refresh === undefined && configBefore !== null && opts.version
      ? await detectVersionChange(root, opts.version, platforms)
      : undefined;
  const refresh = Boolean(opts.refresh ?? versionInfo?.changed);
  const projectContext = answers
    ? reconfigure && config?.project_context
      ? selectContextSlice(config.project_context, answers, reconfigure)
      : await buildProjectContext(root, answers, config?.project_context)
    : config?.project_context;
  if (reconfigure === "commands" && projectContext) {
    projectContext.fingerprint = (await inspectContextInputs(root)).fingerprint;
  }
  const scopedTest = projectContext?.confirmed ? projectContext.commands.test_scoped : undefined;
  const verify =
    !reconfigure || reconfigure === "commands"
      ? scopedTest &&
        (config?.verify?.task === undefined ||
          JSON.stringify(config.verify.task) ===
            JSON.stringify(config.project_context?.commands.test_scoped))
        ? {
            ...config?.verify,
            task: scopedTest,
            max_workers: config?.verify?.max_workers ?? DEFAULT_VERIFY_MAX_WORKERS,
          }
        : reconfigure === "commands" &&
            config?.verify?.task &&
            !scopedTest &&
            JSON.stringify(config.verify.task) ===
              JSON.stringify(config.project_context?.commands.test_scoped)
          ? { ...config.verify, task: undefined }
          : undefined
      : undefined;
  const fields = {
    project_name:
      opts.projectName ?? (config ? undefined : basename(root).slice(0, 120) || "Catenext"),
    repo_name: opts.repoName,
    stack: opts.stack ?? answers?.stack,
    platforms,
    project_context: projectContext,
    verify,
  };
  const scopedFields: Parameters<typeof updateConfig>[1] = {
    project_context: reconfigure === "locale" ? undefined : projectContext,
    ...(reconfigure === "platforms" ? { platforms } : {}),
    ...(verify ? { verify } : {}),
  };
  const configBase =
    configBefore !== null && !reconfigure && refresh
      ? stripObsoleteConfigKeys(configBefore).source
      : configBefore;
  const configAfter =
    configBase !== null
      ? reconfigure
        ? updateConfig(configBase, scopedFields)
        : ensureOptionalConfigComments(updateConfig(configBase, fields))
      : renderNewConfig({
          ...fields,
          project_id: opts.projectId ?? randomUUID(),
          repo_name: fields.repo_name ?? slugifyRepoName(basename(root)),
          stack: fields.stack ?? (await detectStack(root)),
        });
  const changes: FileChange[] = [{ path: CONFIG_PATH, before: configBefore, after: configAfter }];
  const integrations = !reconfigure || reconfigure === "platforms";
  const warn = opts.onWarning ?? ((message: string) => console.warn(`! ${message}`));
  const integrationPlatforms =
    reconfigure === "platforms" ? selected.filter((id) => !previous.includes(id)) : selected;
  for (const adapter of integrations ? await selectedAdapters(root, integrationPlatforms) : []) {
    const before = await readRepoFile(root, adapter.path);
    let text = before;
    // Launcher of the primary entry; a missing secondary entry reuses it.
    let primaryBase: McpServerEntry | null = null;
    let primaryExisting = false;
    for (const key of adapterServerKeys(adapter)) {
      const pinned = pinnedRole(key);
      const current = inspectMcp(text, adapter, key);
      if (pinned && current.count && !current.managed) {
        warn(
          `${adapter.path}: entri ${key} bukan peluncur Catenext yang dikelola; tidak diambil alih.`,
        );
        continue;
      }
      if (current.count > 1) {
        throw new McpConfigError(
          `${adapter.path}: entri ${key} ganda. Jalankan \`catenext sync --fix\`.`,
        );
      }
      const existing =
        current.entry && current.managed && !opts.replaceMcpCommand
          ? entryBase(current.entry)
          : null;
      const base: McpServerEntry = existing ?? primaryBase ?? opts.mcpCommand;
      if (!primaryBase) primaryExisting = existing !== null;
      primaryBase ??= base;
      const keep = existing !== null || (base === primaryBase && primaryExisting);
      if (
        current.entry &&
        existing &&
        current.compatible &&
        entryMatchesRoot(current.entry, root, adapter) &&
        (!pinned || entryRole(current.entry) === pinned) &&
        (!refresh || entryPlatform(current.entry) !== null)
      )
        continue;
      const role =
        pinned ??
        (current.entry && existing ? (entryRole(current.entry) ?? "orchestrator") : "orchestrator");
      const platform =
        current.entry && existing
          ? (entryPlatform(current.entry) ?? adapter.ids[0])
          : adapter.ids[0];
      text = changeMcp(
        text,
        adapter,
        scopedEntry(root, adapter, base, role, platform, process.platform, keep),
        key,
      );
    }
    const pruned = pruneRetiredServers(text, adapter);
    for (const key of pruned.removed) {
      warn(`${adapter.path}: entri ${key} dihapus (subagent tidak lagi memakai MCP).`);
    }
    text = pruned.text;
    if (text !== null) changes.push({ path: adapter.path, before, after: text });
  }
  if (integrations && integrationPlatforms.includes("claude-code")) {
    // `init` always prunes stale namespace values (ADR claude-permissions-adr §2).
    const settings = await planClaudeSettings(root, { prune: !reconfigure || refresh });
    for (const message of settings.warnings) warn(message);
    changes.push(...settings.edits);
  }
  if (integrations) {
    const gitignore = await readRepoFile(root, ".gitignore");
    changes.push({
      path: ".gitignore",
      before: gitignore,
      after: ensureGitignore(gitignore, {
        claudeCode: [...previous, ...platforms].includes("claude-code"),
      }),
    });
  }
  const before = await readRepoFile(root, AGENTS_MD);
  if (
    opts.agentsMd !== false &&
    reconfigure !== "locale" &&
    (!reconfigure || before?.includes(BLOCK_START))
  ) {
    const broken = brokenAgentsBlock(before);
    if (broken) warn(broken);
    const stack = parseConfig(configAfter).stack;
    changes.push({
      path: AGENTS_MD,
      before,
      after:
        broken && before !== null
          ? before
          : upsertAgentsBlock(
              before,
              projectContext,
              stack,
              projectContext || opts.version ? (opts.version ?? generatorVersion()) : undefined,
            ),
    });
  }
  if (integrations) {
    for (const edit of await planEntryPointers(
      root,
      reconfigure === "platforms" ? integrationPlatforms : platforms,
      { projectContext, onWarning: warn },
    )) {
      // A newly added platform gets its pointer block too; CATENEXT.md is left to `sync`.
      const wanted = !reconfigure || edit.before === null || edit.path !== MASTER_PROMPT_FILE;
      if (edit.after !== null && wanted)
        changes.push({ path: edit.path, before: edit.before, after: edit.after });
    }
  }
  if (!reconfigure) {
    const changelog = await readRepoFile(root, CHANGELOG_MD);
    if (changelog === null) {
      changes.push({ path: CHANGELOG_MD, before: null, after: renderChangelogTemplate() });
    }
  }
  const state = stateFilePath(root, config ?? {});
  return changes.filter(({ before, after, path }) => {
    if (before === after) return false;
    if (resolve(root, path) === state)
      throw new ConfigError(`${path} dipakai sebagai state_file; file tidak disentuh.`);
    return true;
  });
}

export function renderDiff(changes: readonly FileEdit[]): string {
  return changes
    .map(({ path, before, after }) =>
      createTwoFilesPatch(
        before === null ? "/dev/null" : `a/${path}`,
        after === null ? "/dev/null" : `b/${path}`,
        before ?? "",
        after ?? "",
      ),
    )
    .join("\n");
}

export async function applyInit(root: string, changes: FileChange[]): Promise<void> {
  await applyRepoEdits(root, changes);
}
