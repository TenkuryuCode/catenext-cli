import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { IdSchema, type McpToolOutput, UpdateEpicInput } from "@catenext/shared";
import type { z } from "zod";
import { DEFAULT_SCRUB_SKIP_KEYS, scrubDeep } from "../core/scrubber.js";
import type { LocalProject, VersionedEpicSummary } from "../core/state.js";
import { loadProject } from "../db/project-codec.js";
import {
  type ArchiveDoneEpicsResult,
  archiveDoneEpicsInProject,
  archiveEpicInProject,
  type EpicArchiveResult,
  type EpicRestoreResult,
  filterVisibleEpics,
  type GcProjectResult,
  gcProject,
  isEpicSummaryStale,
  resolveEpicSummaryText,
  restoreEpicInProject,
  UpsertEpicSummaryInput,
  upsertVersionedEpicSummary,
} from "../retention/index.js";
import { requireCrudPermission } from "./permissions.js";
import {
  ensurePrivateStateFile,
  fail,
  type Parsed,
  type ServiceContext,
  type WorkflowContext,
} from "./types.js";

export function epicSummaries(project: LocalProject, includeArchived = false) {
  const visibleEpics = filterVisibleEpics(project.epics, includeArchived);
  const counts = new Map(visibleEpics.map((epic) => [epic.id, new Map<string, number>()]));
  for (const task of project.tasks) {
    const entry = counts.get(task.epicId);
    entry?.set(task.status, (entry.get(task.status) ?? 0) + 1);
  }
  return visibleEpics.map((epic) => ({
    id: epic.id,
    title: epic.title,
    description: epic.description,
    task_counts: Object.fromEntries(counts.get(epic.id) ?? []),
    ...(epic.archived_at ? { archived_at: epic.archived_at } : {}),
    ...(epic.summary
      ? {
          summary_version: epic.summary.version,
          summary_updated_at: epic.summary.updated_at,
        }
      : {}),
  }));
}

export function createEpic(
  wf: WorkflowContext,
  input: Parsed<"create_epic">,
): McpToolOutput<"create_epic"> {
  const epic = { id: randomUUID(), title: input.title, description: input.description ?? null };
  wf.project.epics.push(epic);
  wf.dirty();
  return { epic: { ...epic, task_counts: {} } };
}

export async function updateEpic(
  ctx: ServiceContext,
  epicId: string,
  input: z.input<typeof UpdateEpicInput>,
): Promise<{
  id: string;
  title: string;
  description: string | null;
  task_counts: Record<string, number>;
}> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(epicId).success) {
    fail("invalid_input", "epic_id harus UUID yang valid.");
  }
  const parsed = UpdateEpicInput.safeParse(scrubDeep(input, DEFAULT_SCRUB_SKIP_KEYS).value);
  if (!parsed.success) {
    const paths = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(root)")),
    ];
    fail("invalid_input", `Input updateEpic tidak valid: ${paths.join(", ")}.`, {
      fields: paths,
    });
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty) => {
      const epic = project.epics.find((e) => e.id === epicId);
      if (!epic) fail("not_found", "Epic tidak ditemukan di proyek ini.");
      let changed = false;
      if (parsed.data.title !== undefined && parsed.data.title !== epic.title) {
        epic.title = parsed.data.title;
        changed = true;
      }
      if (parsed.data.description !== undefined) {
        const nextDesc = parsed.data.description ?? null;
        if (nextDesc !== epic.description) {
          epic.description = nextDesc;
          changed = true;
        }
      }
      if (changed) dirty();
      const counts = new Map<string, number>();
      for (const t of project.tasks) {
        if (t.epicId === epic.id) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
      }
      return { ...epic, task_counts: Object.fromEntries(counts) };
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

/** Read-only retrieval of an epic's versioned summary (with staleness flag and safe fallback excerpt). */
export async function getEpicSummary(
  ctx: ServiceContext,
  epicId: string,
): Promise<{
  epic_id: string;
  title: string;
  archived_at: string | null;
  stale: boolean;
  summary: VersionedEpicSummary | null;
  excerpt: string;
}> {
  if (!IdSchema.safeParse(epicId).success) {
    fail("invalid_input", "epic_id harus UUID yang valid.");
  }
  return await ctx.store.query((db) => {
    const project = loadProject(db, ctx.config.project_id);
    const epic = project.epics.find((e) => e.id === epicId);
    if (!epic) fail("not_found", "Epic tidak ditemukan di proyek ini.");
    return {
      epic_id: epic.id,
      title: epic.title,
      archived_at: epic.archived_at ?? null,
      stale: isEpicSummaryStale(epic, project.tasks),
      summary: epic.summary ?? null,
      excerpt: resolveEpicSummaryText(epic, project.tasks, 1000),
    };
  });
}

/** Build, refresh, or update a versioned epic summary (bounded UTF-8 size, optimistic version check). */
export async function saveEpicSummary(
  ctx: ServiceContext,
  epicId: string,
  input: Omit<z.input<typeof UpsertEpicSummaryInput>, "epic_id"> = {},
): Promise<{
  epic_id: string;
  title: string;
  archived_at: string | null;
  summary: VersionedEpicSummary;
  excerpt: string;
}> {
  requireCrudPermission(ctx);
  const skipKeys = new Set([...DEFAULT_SCRUB_SKIP_KEYS, "epic_id", "expected_version"]);
  const parsed = UpsertEpicSummaryInput.safeParse(
    scrubDeep({ ...input, epic_id: epicId }, skipKeys).value,
  );
  if (!parsed.success) {
    const paths = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(root)")),
    ];
    fail("invalid_input", `Input saveEpicSummary tidak valid: ${paths.join(", ")}.`, {
      fields: paths,
    });
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty) => {
      const epic = project.epics.find((e) => e.id === parsed.data.epic_id);
      if (!epic) fail("not_found", "Epic tidak ditemukan di proyek ini.");
      const summary = upsertVersionedEpicSummary(epic, project.tasks, {
        overview: parsed.data.overview,
        key_decisions: parsed.data.key_decisions,
        outcomes: parsed.data.outcomes,
        unresolved_risks: parsed.data.unresolved_risks,
        expected_version: parsed.data.expected_version,
      });
      dirty();
      return {
        epic_id: epic.id,
        title: epic.title,
        archived_at: epic.archived_at ?? null,
        summary,
        excerpt: resolveEpicSummaryText(epic, project.tasks, 1000),
      };
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function archiveEpic(
  ctx: ServiceContext,
  epicId: string,
  options: { dry_run?: boolean } = {},
): Promise<EpicArchiveResult> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(epicId).success) {
    fail("invalid_input", "epic_id harus UUID yang valid.");
  }
  if (options.dry_run) {
    const preview = await ctx.store.inspect((db) =>
      archiveEpicInProject(
        db,
        ctx.config.project_id,
        loadProject(db, ctx.config.project_id),
        epicId,
        { dry_run: true },
      ),
    );
    return preview ?? fail("not_found", "Current project database required for read-only preview.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty, db) => {
      const result = archiveEpicInProject(db, ctx.config.project_id, project, epicId, {
        dry_run: false,
      });
      dirty();
      return result;
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function restoreEpic(ctx: ServiceContext, epicId: string): Promise<EpicRestoreResult> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(epicId).success) {
    fail("invalid_input", "epic_id harus UUID yang valid.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty) => {
      const result = restoreEpicInProject(project, epicId);
      dirty();
      return result;
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function archiveDoneEpics(
  ctx: ServiceContext,
  options: { keep?: number; dry_run?: boolean } = {},
): Promise<ArchiveDoneEpicsResult> {
  requireCrudPermission(ctx);
  const keep = options.keep ?? ctx.config.retention?.keep_recent_done_epics ?? 3;
  if (options.dry_run) {
    const preview = await ctx.store.inspect((db) =>
      archiveDoneEpicsInProject(db, ctx.config.project_id, loadProject(db, ctx.config.project_id), {
        keep,
        dry_run: true,
      }),
    );
    return preview ?? fail("not_found", "Current project database required for read-only preview.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty, db) => {
      const result = archiveDoneEpicsInProject(db, ctx.config.project_id, project, {
        keep,
        dry_run: false,
      });
      if (result.archived_epics.length > 0) dirty();
      return result;
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function gcProjectService(
  ctx: ServiceContext,
  options: { dry_run?: boolean; compact_history?: boolean } = {},
): Promise<GcProjectResult> {
  requireCrudPermission(ctx);
  const activeModel = ctx.config.embeddings?.model ?? null;
  if (options.dry_run) {
    const preview = await ctx.store.inspect((db) =>
      gcProject(db, ctx.config.project_id, {
        dry_run: true,
        compact_history: options.compact_history,
        active_embedding_model: activeModel,
        db_file_path: ctx.stateFile,
      }),
    );
    return preview ?? fail("not_found", "Current project database required for read-only preview.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.writeRaw((db, file) =>
    gcProject(db, ctx.config.project_id, {
      dry_run: false,
      compact_history: options.compact_history,
      active_embedding_model: activeModel,
      db_file_path: file,
    }),
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}
