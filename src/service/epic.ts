import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type CatenextConfig,
  findCycle,
  IdSchema,
  type McpToolOutput,
  UpdateEpicInput,
} from "@catenext/shared";
import type { z } from "zod";
import { DEFAULT_SCRUB_SKIP_KEYS, scrubDeep, scrubText } from "../core/scrubber.js";
import type { LocalProject, LocalTask, VersionedEpicSummary } from "../core/state.js";
import { loadProject } from "../db/project-codec.js";
import { insertTaskEvents, type NewTaskEvent } from "../db/task-events.js";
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
import { upsertSyncBoardRoadmapSection } from "./docs.js";
import { requireCrudPermission } from "./permissions.js";
import { assertAcyclicTaskDependencies, resolveTaskOwner } from "./task-crud.js";
import {
  ensurePrivateStateFile,
  fail,
  type Parsed,
  type ServiceContext,
  sameStringList,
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
      if (epic.archived_at) fail("already_archived", "Restore epic before editing archived epic.");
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

export async function deleteEpic(
  ctx: ServiceContext,
  epicId: string,
): Promise<{ epic_id: string; title: string; deleted: true }> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(epicId).success) {
    fail("invalid_input", "epic_id harus UUID yang valid.");
  }
  const projectId = ctx.config.project_id;
  const existed = existsSync(ctx.stateFile);
  const result = await ctx.store.transaction(
    projectId,
    ctx.config.repo_name,
    (project, dirty, db) => {
      const index = project.epics.findIndex((epic) => epic.id === epicId);
      const epic = project.epics[index];
      if (!epic) fail("not_found", "Epic tidak ditemukan di proyek ini.");
      if (
        db
          .prepare("SELECT 1 FROM tasks WHERE project_id = ? AND epic_id = ?")
          .get(projectId, epicId)
      ) {
        fail("epic_has_tasks", "Epic masih memiliki task. Hapus task terlebih dahulu.");
      }
      if (
        db
          .prepare("SELECT 1 FROM epic_runs WHERE project_id = ? AND epic_id = ?")
          .get(projectId, epicId)
      ) {
        fail("epic_has_run", "Epic memiliki riwayat epic run dan tidak dapat dihapus.");
      }
      project.epics.splice(index, 1);
      dirty();
      return { epic_id: epic.id, title: epic.title, deleted: true } as const;
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return result;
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

export type FeatureSliceKind = "layout" | "api" | "state" | "page" | "ui" | "test" | "custom";

export interface FeatureRoadmapSliceInput {
  ref?: string;
  kind?: FeatureSliceKind;
  title?: string;
  description?: string;
  scope_files?: string[];
  verify_command?: string;
  doc_refs?: string[];
  depends_on?: string[];
  role?: string;
  persona?: string;
  target_repo?: string;
}

export interface FeatureRoadmapInput {
  idea: string;
  epic_title?: string;
  description?: string;
  target_repo?: string;
  verify_command?: string;
  slices?: FeatureRoadmapSliceInput[];
}

export interface PlannedRoadmapTask {
  ref: string;
  kind: FeatureSliceKind;
  title: string;
  instruction: string;
  depends_on: string[];
  persona: string | null;
  role: string | null;
  target: string | null;
  status: "DRAFT";
  requiresApproval: true;
  doc_refs: string[];
  scope_files?: string[];
  verify_command?: string;
}

export interface PlannedFeatureRoadmap {
  epic_title: string;
  description: string | null;
  tasks: PlannedRoadmapTask[];
}

export interface FeatureRoadmapResult {
  epic: {
    id: string;
    title: string;
    description: string | null;
    task_counts: Record<string, number>;
  };
  tasks: LocalTask[];
  sync_board: { slug: string; version: number; section: string; created: boolean };
}

export interface RoadmapTaskUpdateInput {
  task_id: string;
  title?: string;
  description?: string;
  scope_files?: string[];
  verify_command?: string | null;
  doc_refs?: string[];
  depends_on?: string[];
  role?: string | null;
  persona?: string | null;
}

export interface RoadmapScopeChangeInput {
  epic_id: string;
  epic_title?: string;
  description?: string;
  reason?: string;
  add_tasks?: FeatureRoadmapSliceInput[];
  update_tasks?: RoadmapTaskUpdateInput[];
  remove_task_ids?: string[];
}

export interface RoadmapScopeChangeResult {
  epic: {
    id: string;
    title: string;
    description: string | null;
    task_counts: Record<string, number>;
  };
  tasks: LocalTask[];
  added_task_ids: string[];
  updated_task_ids: string[];
  removed_task_ids: string[];
  sync_board: { slug: string; version: number; section: string; created: boolean };
}

const SLICE_ROLE_CANDIDATES: Record<FeatureSliceKind, readonly string[]> = {
  layout: ["frontend", "mobile", "fullstack", "developer"],
  api: ["backend", "fullstack", "developer"],
  state: ["frontend", "mobile", "fullstack", "developer"],
  page: ["frontend", "mobile", "fullstack", "developer"],
  ui: ["frontend", "mobile", "fullstack", "developer"],
  test: ["qa", "tester", "fullstack", "backend", "developer"],
  custom: ["fullstack", "developer", "backend", "frontend"],
};

function defaultFeatureSlices(idea: string): FeatureRoadmapSliceInput[] {
  return [
    {
      ref: "layout",
      kind: "layout",
      title: `Layout & shared shell: ${idea}`,
      description: `Define layout structure, navigation entry, and shared UI/contract types for "${idea}". Keep changes small and focused.`,
      depends_on: [],
    },
    {
      ref: "api",
      kind: "api",
      title: `API & data layer: ${idea}`,
      description: `Implement backend endpoint/service, validation, and data persistence for "${idea}". Record API contract shapes on sync-board.`,
      depends_on: [],
    },
    {
      ref: "state",
      kind: "state",
      title: `Client state & data hooks: ${idea}`,
      description: `Implement client state management and typed API integration for "${idea}" using contracts from sync-board.`,
      depends_on: ["api"],
    },
    {
      ref: "page",
      kind: "page",
      title: `Page / UI integration: ${idea}`,
      description: `Build the page/view for "${idea}" by wiring the layout shell and state hooks.`,
      depends_on: ["layout", "state"],
    },
    {
      ref: "test",
      kind: "test",
      title: `Tests & verification: ${idea}`,
      description: `Add targeted unit/integration tests covering API, state, and UI behavior for "${idea}".`,
      depends_on: ["api", "page"],
    },
  ];
}

function defaultVerifyCommand(
  sliceCmd: string | undefined,
  inputCmd: string | undefined,
  config: CatenextConfig,
): string | undefined {
  const raw =
    sliceCmd ??
    inputCmd ??
    (config.project_context?.commands?.test?.length
      ? config.project_context.commands.test.join(" ")
      : undefined);
  const trimmed = raw?.trim();
  return trimmed ? scrubText(trimmed) : undefined;
}

function withSyncBoardDocRef(docRefs?: readonly string[]): string[] {
  const cleaned = (docRefs ?? []).map((ref) => ref.trim()).filter(Boolean);
  return [...new Set(["sync-board", ...cleaned])];
}

function buildPlannedTask(
  slice: FeatureRoadmapSliceInput,
  index: number,
  idea: string,
  project: Pick<LocalProject, "personas">,
  config: CatenextConfig,
  defaultTargetRepo: string | undefined,
  defaultVerify: string | undefined,
): PlannedRoadmapTask {
  const kind: FeatureSliceKind = slice.kind ?? "custom";
  const ref = (slice.ref?.trim() || `${kind}-${index + 1}`).toLowerCase();
  const title = scrubText(slice.title?.trim() || `${kind}: ${idea}`);
  const instruction = scrubText(
    slice.description?.trim() || `Implement ${title} as a small focused slice.`,
  );
  const owner = resolveTaskOwner(project, {
    persona: slice.persona,
    role: slice.role,
    targetRepo: slice.target_repo ?? defaultTargetRepo,
    roleCandidates: SLICE_ROLE_CANDIDATES[kind],
  });
  const verify = defaultVerifyCommand(slice.verify_command, defaultVerify, config);
  const scopeFiles = slice.scope_files?.map((f) => f.trim()).filter(Boolean);
  return {
    ref,
    kind,
    title,
    instruction,
    depends_on: [
      ...new Set((slice.depends_on ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean)),
    ],
    persona: owner.persona,
    role: owner.role,
    target: owner.target,
    status: "DRAFT",
    requiresApproval: true,
    doc_refs: withSyncBoardDocRef(slice.doc_refs),
    ...(scopeFiles && scopeFiles.length > 0 ? { scope_files: scopeFiles } : {}),
    ...(verify ? { verify_command: verify } : {}),
  };
}

/**
 * Pure planner that decomposes a feature idea into an epic title, scope description,
 * and small `DRAFT` tasks (layout, api, state, page, test) with a validated DAG.
 */
export function planFeatureRoadmap(
  input: FeatureRoadmapInput,
  project: Pick<LocalProject, "personas">,
  config: CatenextConfig,
): PlannedFeatureRoadmap {
  const idea = scrubText(input.idea?.trim() ?? "");
  if (idea.length < 3) {
    fail("invalid_input", "Ide fitur minimal 3 karakter.");
  }
  const epicTitle = scrubText(input.epic_title?.trim() || idea).slice(0, 200);
  const description =
    input.description !== undefined
      ? scrubText(input.description.trim()) || null
      : `Feature roadmap decomposed from idea: ${idea}`;
  const rawSlices =
    input.slices && input.slices.length > 0 ? input.slices : defaultFeatureSlices(idea);

  const tasks: PlannedRoadmapTask[] = [];
  const seenRefs = new Set<string>();
  for (let i = 0; i < rawSlices.length; i += 1) {
    const slice = rawSlices[i];
    if (!slice) continue;
    const planned = buildPlannedTask(
      slice,
      i,
      idea,
      project,
      config,
      input.target_repo,
      input.verify_command,
    );
    if (seenRefs.has(planned.ref)) {
      fail("invalid_input", `Ref slice duplikat dalam roadmap: "${planned.ref}".`);
    }
    seenRefs.add(planned.ref);
    tasks.push(planned);
  }

  for (const task of tasks) {
    for (const dep of task.depends_on) {
      if (dep === task.ref) {
        fail(
          "dependency_cycle",
          `Slice "${task.ref}" tidak boleh bergantung pada dirinya sendiri.`,
        );
      }
      if (!seenRefs.has(dep)) {
        fail("dependency_not_found", `Dependensi slice "${dep}" tidak ditemukan di roadmap.`);
      }
    }
  }
  const edges = tasks.flatMap((t) => t.depends_on.map((dependsOn) => ({ task: t.ref, dependsOn })));
  const cycle = findCycle(edges);
  if (cycle) {
    fail("dependency_cycle", `Dependensi melingkar pada roadmap: ${cycle.join(" -> ")}.`, {
      cycle,
    });
  }

  return { epic_title: epicTitle, description, tasks };
}

function epicTaskCounts(tasks: readonly LocalTask[], epicId: string): Record<string, number> {
  const counts = new Map<string, number>();
  for (const t of tasks) {
    if (t.epicId === epicId) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

/**
 * Create an epic and small `DRAFT` tasks from a feature idea in a single atomic transaction,
 * keeping all tasks in `DRAFT` awaiting human approval and persisting `## ROADMAP` to `sync-board`.
 */
export async function createRoadmapFromIdea(
  ctx: ServiceContext,
  input: FeatureRoadmapInput,
): Promise<FeatureRoadmapResult> {
  requireCrudPermission(ctx);
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty, _db, afterSave) => {
      const plan = planFeatureRoadmap(input, project, ctx.config);
      const epicId = randomUUID();
      const epic = {
        id: epicId,
        title: plan.epic_title,
        description: plan.description,
      };
      project.epics.push(epic);

      const refToId = new Map(plan.tasks.map((t) => [t.ref, randomUUID()]));
      let position = (project.tasks.at(-1)?.position ?? -1) + 1;
      const nowIso = new Date().toISOString();
      const createdTasks: LocalTask[] = [];
      const events: NewTaskEvent[] = [];

      for (const planned of plan.tasks) {
        const id = refToId.get(planned.ref) ?? randomUUID();
        const dependencies = planned.depends_on.map(
          (depRef) =>
            refToId.get(depRef) ?? fail("dependency_not_found", `Ref "${depRef}" tidak ditemukan.`),
        );
        const task: LocalTask = {
          id,
          epicId,
          title: planned.title,
          instruction: planned.instruction,
          status: "DRAFT",
          dependencies,
          target: planned.target,
          role: planned.role,
          persona: planned.persona,
          position: position++,
          requiresApproval: true,
          stale: false,
          revision: 0,
          doc_refs: planned.doc_refs,
          ...(planned.scope_files ? { scope_files: planned.scope_files } : {}),
          ...(planned.verify_command ? { verify_command: planned.verify_command } : {}),
        };
        project.tasks.push(task);
        createdTasks.push(task);
        events.push({
          task_id: task.id,
          event: "create",
          actor: ctx.caller,
          note: `roadmap:${planned.ref}`,
          detail: { epic_id: epicId, status: "DRAFT" },
          created_at: nowIso,
        });
      }

      assertAcyclicTaskDependencies(project.tasks);

      const syncBoard = upsertSyncBoardRoadmapSection(
        { project, repo: ctx.config.repo_name, iso: nowIso, dirty },
        {
          epicId: epic.id,
          epicTitle: epic.title,
          description: epic.description,
          tasks: createdTasks,
        },
      );
      dirty();
      afterSave((txDb) => {
        insertTaskEvents(txDb, ctx.config.project_id, events);
      });

      return {
        epic: {
          ...epic,
          task_counts: epicTaskCounts(project.tasks, epic.id),
        },
        tasks: createdTasks.map((t) => structuredClone(t)),
        sync_board: syncBoard,
      };
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

function applyDraftTaskUpdate(
  task: LocalTask,
  patch: RoadmapTaskUpdateInput,
  project: LocalProject,
  refToId: ReadonlyMap<string, string>,
): boolean {
  let changed = false;
  if (patch.title !== undefined) {
    const nextTitle = scrubText(patch.title.trim());
    if (!nextTitle) fail("invalid_input", "Judul task tidak boleh kosong.");
    if (nextTitle !== task.title) {
      task.title = nextTitle;
      changed = true;
    }
  }
  if (patch.description !== undefined) {
    const nextInst = scrubText(patch.description.trim());
    if (!nextInst) fail("invalid_input", "Deskripsi task tidak boleh kosong.");
    if (nextInst !== task.instruction) {
      task.instruction = nextInst;
      changed = true;
    }
  }
  if (patch.scope_files !== undefined) {
    const nextScope = patch.scope_files.map((f) => f.trim()).filter(Boolean);
    if (!sameStringList(nextScope, task.scope_files)) {
      task.scope_files = nextScope;
      changed = true;
    }
  }
  if (patch.verify_command === null) {
    if (task.verify_command !== undefined) {
      delete task.verify_command;
      changed = true;
    }
  } else if (patch.verify_command !== undefined) {
    const nextVerify = scrubText(patch.verify_command.trim());
    if (nextVerify !== task.verify_command) {
      task.verify_command = nextVerify;
      changed = true;
    }
  }
  if (patch.doc_refs !== undefined) {
    const nextRefs = withSyncBoardDocRef(patch.doc_refs);
    if (!sameStringList(nextRefs, task.doc_refs)) {
      task.doc_refs = nextRefs;
      changed = true;
    }
  }
  if (patch.persona !== undefined || patch.role !== undefined) {
    const owner = resolveTaskOwner(project, {
      persona: patch.persona === null ? undefined : patch.persona,
      role: patch.role,
      targetRepo: task.target,
    });
    const nextPersona = patch.persona === null ? null : owner.persona;
    const nextRole = patch.role !== undefined ? patch.role : owner.role;
    if (nextPersona !== task.persona) {
      task.persona = nextPersona;
      changed = true;
    }
    if (nextRole !== task.role) {
      task.role = nextRole;
      changed = true;
    }
  }
  if (patch.depends_on !== undefined) {
    const mapped = [
      ...new Set(
        patch.depends_on
          .map((d) => d.trim())
          .filter(Boolean)
          .map((d) => refToId.get(d.toLowerCase()) ?? d),
      ),
    ];
    if (!sameStringList(mapped, task.dependencies)) {
      task.dependencies = mapped;
      changed = true;
    }
  }
  return changed;
}

/**
 * Update an epic's roadmap when scope changes: add new `DRAFT` tasks, update/remove existing
 * `DRAFT` tasks, validate the resulting DAG, and persist the updated `## ROADMAP` in `sync-board`.
 */
export async function updateRoadmapOnScopeChange(
  ctx: ServiceContext,
  input: RoadmapScopeChangeInput,
): Promise<RoadmapScopeChangeResult> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(input.epic_id).success) {
    fail("invalid_input", "epic_id harus UUID yang valid.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty, _db, afterSave) => {
      const epic = project.epics.find((e) => e.id === input.epic_id && !e.archived_at);
      if (!epic) fail("not_found", "Epic tidak ditemukan di proyek ini.");

      const nowIso = new Date().toISOString();
      const events: NewTaskEvent[] = [];
      let changed = false;

      if (input.epic_title !== undefined) {
        const nextTitle = scrubText(input.epic_title.trim());
        if (!nextTitle) fail("invalid_input", "Judul epic tidak boleh kosong.");
        if (nextTitle !== epic.title) {
          epic.title = nextTitle;
          changed = true;
        }
      }
      if (input.description !== undefined) {
        const nextDesc = scrubText(input.description.trim()) || null;
        if (nextDesc !== epic.description) {
          epic.description = nextDesc;
          changed = true;
        }
      }

      const removeSet = new Set(input.remove_task_ids ?? []);
      const removedIds: string[] = [];
      for (const removeId of removeSet) {
        if (!IdSchema.safeParse(removeId).success) {
          fail("invalid_input", `task_id tidak valid: ${removeId}`);
        }
        const task = project.tasks.find((t) => t.id === removeId && t.epicId === epic.id);
        if (!task) fail("not_found", `Task ${removeId} tidak ditemukan di epic ini.`);
        if (task.status !== "DRAFT") {
          fail(
            "invalid_transition",
            `Hanya task DRAFT yang dapat dihapus saat perubahan scope (status saat ini: ${task.status}).`,
          );
        }
        const nonDraftDependents = project.tasks.filter(
          (other) =>
            !removeSet.has(other.id) &&
            other.status !== "DRAFT" &&
            other.dependencies.includes(removeId),
        );
        if (nonDraftDependents.length > 0) {
          fail(
            "has_dependents",
            `Task ${removeId} masih menjadi dependensi task aktif (${nonDraftDependents.length}).`,
            { dependent_task_ids: nonDraftDependents.map((t) => t.id) },
          );
        }
      }

      if (removeSet.size > 0) {
        for (let i = project.tasks.length - 1; i >= 0; i -= 1) {
          const task = project.tasks[i];
          if (task && removeSet.has(task.id)) {
            removedIds.push(task.id);
            events.push({
              task_id: task.id,
              event: "cancel",
              actor: ctx.caller,
              note: input.reason ? scrubText(input.reason) : "scope_change",
              detail: { from: task.status },
              created_at: nowIso,
            });
            project.tasks.splice(i, 1);
            changed = true;
          }
        }
        for (const remaining of project.tasks) {
          if (
            remaining.epicId === epic.id &&
            remaining.status === "DRAFT" &&
            remaining.dependencies.some((d) => removeSet.has(d))
          ) {
            remaining.dependencies = remaining.dependencies.filter((d) => !removeSet.has(d));
            changed = true;
          }
        }
      }

      const addSlices = input.add_tasks ?? [];
      const refToId = new Map<string, string>();
      const plannedAdditions: PlannedRoadmapTask[] = [];
      for (let i = 0; i < addSlices.length; i += 1) {
        const slice = addSlices[i];
        if (!slice) continue;
        const planned = buildPlannedTask(
          slice,
          i,
          epic.title,
          project,
          ctx.config,
          undefined,
          undefined,
        );
        if (refToId.has(planned.ref)) {
          fail("invalid_input", `Ref slice tambahan duplikat: "${planned.ref}".`);
        }
        refToId.set(planned.ref, randomUUID());
        plannedAdditions.push(planned);
      }

      const addedIds: string[] = [];
      let position = (project.tasks.at(-1)?.position ?? -1) + 1;
      for (const planned of plannedAdditions) {
        const id = refToId.get(planned.ref) ?? randomUUID();
        const dependencies = [...new Set(planned.depends_on.map((dep) => refToId.get(dep) ?? dep))];
        const task: LocalTask = {
          id,
          epicId: epic.id,
          title: planned.title,
          instruction: planned.instruction,
          status: "DRAFT",
          dependencies,
          target: planned.target,
          role: planned.role,
          persona: planned.persona,
          position: position++,
          requiresApproval: true,
          stale: false,
          revision: 0,
          doc_refs: planned.doc_refs,
          ...(planned.scope_files ? { scope_files: planned.scope_files } : {}),
          ...(planned.verify_command ? { verify_command: planned.verify_command } : {}),
        };
        project.tasks.push(task);
        addedIds.push(id);
        events.push({
          task_id: id,
          event: "create",
          actor: ctx.caller,
          note: input.reason ? scrubText(input.reason) : `scope_change:${planned.ref}`,
          detail: { epic_id: epic.id, status: "DRAFT" },
          created_at: nowIso,
        });
        changed = true;
      }

      const updatedIds: string[] = [];
      for (const patch of input.update_tasks ?? []) {
        if (!IdSchema.safeParse(patch.task_id).success) {
          fail("invalid_input", `task_id tidak valid: ${patch.task_id}`);
        }
        const task = project.tasks.find((t) => t.id === patch.task_id && t.epicId === epic.id);
        if (!task) fail("not_found", `Task ${patch.task_id} tidak ditemukan di epic ini.`);
        if (task.status !== "DRAFT") {
          fail(
            "invalid_transition",
            `Hanya task DRAFT yang dapat diubah saat perubahan scope (status saat ini: ${task.status}).`,
          );
        }
        if (applyDraftTaskUpdate(task, patch, project, refToId)) {
          updatedIds.push(task.id);
          events.push({
            task_id: task.id,
            event: "update",
            actor: ctx.caller,
            note: input.reason ? scrubText(input.reason) : "scope_change",
            created_at: nowIso,
          });
          changed = true;
        }
      }

      assertAcyclicTaskDependencies(project.tasks);

      const epicTasks = project.tasks
        .filter((t) => t.epicId === epic.id)
        .sort((a, b) => a.position - b.position);
      const syncBoard = upsertSyncBoardRoadmapSection(
        { project, repo: ctx.config.repo_name, iso: nowIso, dirty },
        {
          epicId: epic.id,
          epicTitle: epic.title,
          description: epic.description,
          tasks: epicTasks,
          ...(input.reason ? { note: input.reason } : {}),
        },
      );

      if (changed) dirty();
      if (events.length > 0) {
        afterSave((txDb) => {
          insertTaskEvents(txDb, ctx.config.project_id, events);
        });
      }

      return {
        epic: {
          ...epic,
          task_counts: epicTaskCounts(project.tasks, epic.id),
        },
        tasks: epicTasks.map((t) => structuredClone(t)),
        added_task_ids: addedIds,
        updated_task_ids: updatedIds,
        removed_task_ids: removedIds,
        sync_board: syncBoard,
      };
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}
