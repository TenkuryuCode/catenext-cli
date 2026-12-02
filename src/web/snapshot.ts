import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  briefText,
  type CatenextConfig,
  type HandoffSummary,
  type TaskStatus,
} from "@catenext/shared";
import type { ApprovalAction } from "../core/approval-policy.js";
import { scrubDeep, scrubText } from "../core/scrubber.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import { LocalStore } from "../db/store.js";
import { queryTaskEvents, type TaskEventRecord } from "../db/task-events.js";
import { filterVisibleTasks } from "../retention/index.js";
import { computeApprovalSnapshot } from "../service/types.js";
import {
  activeLease,
  bump,
  emptyCounts,
  type WatchApprovalRow,
  type WatchEpicSummary,
  type WatchEventRow,
  type WatchLeaseRow,
  type WatchStatusCounts,
} from "../watch/snapshot.js";

export type UiSnapshotOptions = {
  epic?: string;
  eventLimit?: number;
  now?: number;
  includeArchived?: boolean;
  latestEventIdByTaskId?: ReadonlyMap<string, number | null>;
  config?: CatenextConfig;
};

export type UiTaskCard = {
  id: string;
  title: string;
  epic_id: string;
  epic_title: string | null;
  status: TaskStatus;
  role: string | null;
  persona: string | null;
  target_repo: string | null;
  dependencies: string[];
  is_ready: boolean;
  is_stale: boolean;
  revision_count: number;
  locked_by_repo: string | null;
  lease: {
    persona: string | null;
    repo: string;
    branch: string | null;
    worktree_path: string | null;
    base_branch: string | null;
    session: string | null;
    expires_at: string;
  } | null;
  branch: {
    repo: string;
    name: string;
    worktree_path: string | null;
    base_branch: string | null;
  } | null;
  blocker: {
    category: string;
    reason: string;
  } | null;
  scope_files: string[];
  verify_command: string | null;
  doc_refs: string[];
  instruction: string;
  handoff: HandoffSummary | null;
  integrated_commit: { branch: string; sha: string } | null;
  archived_at: string | null;
  approval_action: ApprovalAction | null;
  approval_snapshot: string | null;
};

export type UiPersonaSummary = {
  alias: string;
  role: string;
  repos: string[];
  rules: string[];
};

export type UiDocumentSummary = {
  slug: string;
  title: string;
  kind: string;
  version: number;
  updated_by: string;
  updated_at: string;
  size: number;
  archived_at: string | null;
  excerpt: string;
};

export type UiDocumentDetail = UiDocumentSummary & {
  content: string;
};

export type UiEpicDetail = WatchEpicSummary & {
  description: string | null;
  archived_at: string | null;
  summary: {
    overview: string;
    key_decisions: string[];
    outcomes: string[];
    unresolved_risks: string[];
    done_task_count: number;
    source_task_count: number;
    updated_at: string;
  } | null;
};

export type UiProjectInfo = {
  name: string | null;
  repo: string | null;
  layout: string | null;
  isolation_mode: string | null;
  stack: string[];
  repos: string[];
  platforms: string[];
  workspace_roots: Array<{
    id: string;
    path: string;
    owner_persona: string | null;
    label: string | null;
  }>;
};

export type UiApprovalRow = WatchApprovalRow & {
  action: ApprovalAction;
  approval_snapshot: string;
  stale: boolean;
  branch: string | null;
  sha: string | null;
  verify_command: string | null;
  handoff_notes: string | null;
};

export type UiDashboardSnapshot = {
  generated_at: string;
  project_id: string;
  read_only: boolean;
  epic_filter: string | null;
  project: UiProjectInfo;
  epics: UiEpicDetail[];
  archived_epics: UiEpicDetail[];
  personas: UiPersonaSummary[];
  documents: UiDocumentSummary[];
  archived_documents: UiDocumentSummary[];
  status_totals: WatchStatusCounts;
  tasks: UiTaskCard[];
  leases: WatchLeaseRow[];
  approvals: UiApprovalRow[];
  events: WatchEventRow[];
};

export type UiTaskDetail = {
  read_only: boolean;
  task: UiTaskCard;
  events: WatchEventRow[];
};

function toUiEventRow(ev: TaskEventRecord): WatchEventRow {
  return {
    created_at: ev.created_at,
    event: ev.event,
    actor: scrubText(ev.actor),
    task_id: ev.task_id,
    task_title: ev.task_title ? briefText(scrubText(ev.task_title), 60) : null,
    note: ev.note ? briefText(scrubText(ev.note), 160) : null,
  };
}

function approvalMeta(
  projectId: string,
  task: LocalTask,
  latestEventIdByTaskId?: ReadonlyMap<string, number | null>,
): { action: ApprovalAction; snapshot: string } | null {
  const action: ApprovalAction | null =
    task.status === "DRAFT" ? "approve_plan" : task.status === "NEEDS_REVIEW" ? "approve" : null;
  if (!action) return null;
  const latest = latestEventIdByTaskId?.get(task.id) ?? null;
  return {
    action,
    snapshot: computeApprovalSnapshot(projectId, task, action, latest),
  };
}

function latestEventIds(db: DatabaseSync, projectId: string): Map<string, number | null> {
  const rows = db
    .prepare("SELECT task_id, max(id) AS id FROM task_events WHERE project_id = ? GROUP BY task_id")
    .all(projectId) as Array<{ task_id: string; id: number | null }>;
  return new Map(rows.map((r) => [r.task_id, r.id ?? null]));
}

function toUiTaskCard(
  projectId: string,
  task: LocalTask,
  epicTitleById: ReadonlyMap<string, string>,
  taskById: ReadonlyMap<string, LocalTask>,
  now: number,
  latestEventIdByTaskId?: ReadonlyMap<string, number | null>,
): UiTaskCard {
  const lease = activeLease(task, now);
  const meta = approvalMeta(projectId, task, latestEventIdByTaskId);
  const readyByDeps =
    task.status === "TODO" &&
    task.dependencies.every((depId) => taskById.get(depId)?.status === "DONE");

  return {
    id: task.id,
    title: scrubText(task.title),
    epic_id: task.epicId,
    epic_title: epicTitleById.get(task.epicId) ?? null,
    status: task.status,
    role: task.role,
    persona: task.persona,
    target_repo: task.target,
    dependencies: [...task.dependencies],
    is_ready: readyByDeps,
    is_stale: task.stale,
    revision_count: task.revision,
    locked_by_repo: lease?.repo ?? null,
    lease: lease
      ? {
          persona: task.persona ?? lease.alias ?? null,
          repo: lease.repo,
          branch: task.branch?.name ?? null,
          worktree_path: lease.worktree?.worktree_path ?? task.branch?.worktree_path ?? null,
          base_branch: lease.worktree?.base_branch ?? task.branch?.base_branch ?? null,
          session: lease.worktree?.session ?? null,
          expires_at: lease.expiresAt,
        }
      : null,
    branch: task.branch
      ? {
          repo: task.branch.repo,
          name: task.branch.name,
          worktree_path: task.branch.worktree_path ?? null,
          base_branch: task.branch.base_branch ?? null,
        }
      : null,
    blocker: task.blocker
      ? {
          category: task.blocker.category,
          reason: scrubText(task.blocker.reason),
        }
      : null,
    scope_files: [...(task.scope_files ?? [])],
    verify_command: task.verify_command ? scrubText(task.verify_command) : null,
    doc_refs: [...(task.doc_refs ?? [])],
    instruction: scrubText(task.instruction),
    handoff: task.handoff ? scrubDeep(task.handoff).value : null,
    integrated_commit: task.integrated_commit ? { ...task.integrated_commit } : null,
    archived_at: task.archived_at ?? null,
    approval_action: meta?.action ?? null,
    approval_snapshot: meta?.snapshot ?? null,
  };
}

/** Pure read-only snapshot builder for `catenext ui`. */
export function buildUiSnapshot(
  projectId: string,
  project: LocalProject,
  events: readonly TaskEventRecord[],
  options: UiSnapshotOptions = {},
): UiDashboardSnapshot {
  const now = options.now ?? Date.now();
  const epicFilter = options.epic ?? null;
  const includeArchived = Boolean(options.includeArchived);
  const taskById = new Map(project.tasks.map((t) => [t.id, t]));
  const epicTitleById = new Map(project.epics.map((e) => [e.id, scrubText(e.title)]));

  const visibleTasks = filterVisibleTasks(project.tasks, project.epics, includeArchived);
  const filteredTasks = visibleTasks.filter((task) => !epicFilter || task.epicId === epicFilter);
  const taskIds = new Set(filteredTasks.map((t) => t.id));

  const status_totals = emptyCounts();
  for (const task of filteredTasks) bump(status_totals, task.status);

  const toEpicDetail = (epic: LocalProject["epics"][number]): UiEpicDetail => {
    const counts = emptyCounts();
    for (const task of project.tasks.filter((row) => row.epicId === epic.id)) {
      bump(counts, task.status);
    }
    return {
      id: epic.id,
      title: scrubText(epic.title),
      description: epic.description ? scrubText(epic.description) : null,
      archived_at: epic.archived_at ?? null,
      counts,
      summary: epic.summary
        ? {
            overview: scrubText(epic.summary.overview),
            key_decisions: epic.summary.key_decisions.map((d) => scrubText(d)),
            outcomes: epic.summary.outcomes.map((o) => scrubText(o)),
            unresolved_risks: epic.summary.unresolved_risks.map((r) => scrubText(r)),
            done_task_count: epic.summary.done_task_count,
            source_task_count: epic.summary.source_task_count,
            updated_at: epic.summary.updated_at,
          }
        : null,
    };
  };

  const epics: UiEpicDetail[] = project.epics
    .filter(
      (epic) => (includeArchived || !epic.archived_at) && (!epicFilter || epic.id === epicFilter),
    )
    .map(toEpicDetail);

  const archived_epics: UiEpicDetail[] = project.epics
    .filter((epic) => Boolean(epic.archived_at))
    .map(toEpicDetail);

  const personas: UiPersonaSummary[] = [...project.personas]
    .sort((a, b) => a.alias.localeCompare(b.alias))
    .map((p) => ({
      alias: p.alias,
      role: p.role,
      repos: [...p.repos],
      rules: p.rules.map((r) => scrubText(r)),
    }));

  const toDocSummary = (doc: LocalProject["documents"][number]): UiDocumentSummary => ({
    slug: doc.slug,
    title: scrubText(doc.title),
    kind: doc.kind,
    version: doc.version,
    updated_by: scrubText(doc.updated_by),
    updated_at: doc.updated_at,
    size: doc.size,
    archived_at: doc.archived_at ?? null,
    excerpt: briefText(scrubText(doc.content), 160),
  });

  const sortedDocs = [...project.documents].sort((a, b) =>
    b.updated_at.localeCompare(a.updated_at),
  );
  const documents: UiDocumentSummary[] = sortedDocs.filter((d) => !d.archived_at).map(toDocSummary);
  const archived_documents: UiDocumentSummary[] = sortedDocs
    .filter((d) => Boolean(d.archived_at))
    .map(toDocSummary);

  const cfg = options.config;
  const projectInfo: UiProjectInfo = {
    name: cfg?.project_name ? scrubText(cfg.project_name) : null,
    repo: cfg?.repo_name ? scrubText(cfg.repo_name) : null,
    layout: cfg?.layout ?? null,
    isolation_mode: cfg?.isolation?.mode ?? null,
    stack: [...(cfg?.stack ?? [])],
    repos: [...project.repos],
    platforms: [...project.platform_setup],
    workspace_roots: project.workspace_roots.map((r) => ({
      id: r.id,
      path: scrubText(r.path),
      owner_persona: r.ownerPersona,
      label: r.label ? scrubText(r.label) : null,
    })),
  };

  const tasks = [...filteredTasks]
    .sort((a, b) => a.position - b.position)
    .map((task) =>
      toUiTaskCard(projectId, task, epicTitleById, taskById, now, options.latestEventIdByTaskId),
    );

  const leases: WatchLeaseRow[] = [];
  const approvals: UiApprovalRow[] = [];
  for (const task of filteredTasks) {
    const lease = activeLease(task, now);
    if (lease && task.status === "IN_PROGRESS") {
      leases.push({
        task_id: task.id,
        title: briefText(scrubText(task.title), 80),
        persona: task.persona ?? lease.alias ?? null,
        repo: lease.repo,
        branch: task.branch?.name ?? null,
        worktree_path: lease.worktree?.worktree_path ?? task.branch?.worktree_path ?? null,
        base_branch: lease.worktree?.base_branch ?? task.branch?.base_branch ?? null,
        session: lease.worktree?.session ?? null,
        expires_at: lease.expiresAt,
      });
    }
    const meta = approvalMeta(projectId, task, options.latestEventIdByTaskId);
    if (task.status === "DRAFT" && meta) {
      approvals.push({
        task_id: task.id,
        title: briefText(scrubText(task.title), 80),
        status: "DRAFT",
        action: meta.action,
        approval_snapshot: meta.snapshot,
        stale: task.stale,
        summary: briefText(scrubText(task.instruction), 100),
        branch: task.branch?.name ?? null,
        sha: null,
        verify_command: task.verify_command ? scrubText(task.verify_command) : null,
        handoff_notes: null,
      });
    } else if (task.status === "NEEDS_REVIEW" && meta) {
      approvals.push({
        task_id: task.id,
        title: briefText(scrubText(task.title), 80),
        status: "NEEDS_REVIEW",
        action: meta.action,
        approval_snapshot: meta.snapshot,
        stale: task.stale,
        summary: briefText(
          scrubText(
            task.handoff?.notes_for_next_agent ??
              task.handoff?.verification_command ??
              "Needs review",
          ),
          100,
        ),
        branch: task.handoff?.git_branch ?? task.branch?.name ?? null,
        sha: task.handoff?.last_commit_hash ?? null,
        verify_command: task.handoff?.verification_command
          ? scrubText(task.handoff.verification_command)
          : task.verify_command
            ? scrubText(task.verify_command)
            : null,
        handoff_notes: task.handoff?.notes_for_next_agent
          ? scrubText(task.handoff.notes_for_next_agent)
          : null,
      });
    }
  }

  const eventRows = events.filter((ev) => !epicFilter || taskIds.has(ev.task_id)).map(toUiEventRow);

  return {
    generated_at: new Date(now).toISOString(),
    project_id: projectId,
    read_only: false,
    epic_filter: epicFilter,
    project: projectInfo,
    epics,
    archived_epics,
    personas,
    documents,
    archived_documents,
    status_totals,
    tasks,
    leases,
    approvals,
    events: eventRows,
  };
}

function storeFor(root: string, config: CatenextConfig): LocalStore {
  const stateFile = resolve(root, config.state_file ?? ".catenext/catenext.sqlite");
  return new LocalStore(stateFile);
}

/** Read-only SQLite poll for the web dashboard — does not acquire `.lock` or mutate state. */
export async function collectUiSnapshot(
  root: string,
  config: CatenextConfig,
  options: UiSnapshotOptions = {},
): Promise<UiDashboardSnapshot> {
  const store = storeFor(root, config);
  const eventLimit = Math.max(1, Math.min(200, options.eventLimit ?? 50));
  return await store.read(config.project_id, (project, db) => {
    const events = queryTaskEvents(db, config.project_id, { limit: eventLimit });
    const latestEventIdByTaskId = latestEventIds(db, config.project_id);
    return buildUiSnapshot(config.project_id, project, events, {
      ...options,
      latestEventIdByTaskId,
      config,
    });
  });
}

/** Read-only single document detail (active or archived). Returns null if not found. */
export async function collectDocumentDetail(
  root: string,
  config: CatenextConfig,
  slug: string,
): Promise<UiDocumentDetail | null> {
  const store = storeFor(root, config);
  return await store.read(config.project_id, (project) => {
    const doc = project.documents.find((d) => d.slug === slug);
    if (!doc) return null;
    const content = scrubText(doc.content);
    return {
      slug: doc.slug,
      title: scrubText(doc.title),
      kind: doc.kind,
      version: doc.version,
      updated_by: scrubText(doc.updated_by),
      updated_at: doc.updated_at,
      size: doc.size,
      archived_at: doc.archived_at ?? null,
      excerpt: briefText(content, 160),
      content,
    };
  });
}

/** Read-only single task detail + task event log. Returns null if task not found. */
export async function collectTaskDetail(
  root: string,
  config: CatenextConfig,
  taskId: string,
  eventLimit = 50,
): Promise<UiTaskDetail | null> {
  const store = storeFor(root, config);
  const limit = Math.max(1, Math.min(200, eventLimit));
  return await store.read(config.project_id, (project, db) => {
    const task = project.tasks.find((t) => t.id === taskId);
    if (!task) return null;
    const taskById = new Map(project.tasks.map((t) => [t.id, t]));
    const epicTitleById = new Map(project.epics.map((e) => [e.id, scrubText(e.title)]));
    const events = queryTaskEvents(db, config.project_id, { taskId, limit }).map(toUiEventRow);
    const latestEventIdByTaskId = latestEventIds(db, config.project_id);
    return {
      read_only: false,
      task: toUiTaskCard(
        config.project_id,
        task,
        epicTitleById,
        taskById,
        Date.now(),
        latestEventIdByTaskId,
      ),
      events,
    };
  });
}

/** Read-only event log query for `/api/events`. */
export async function collectUiEvents(
  root: string,
  config: CatenextConfig,
  options: { taskId?: string; actor?: string; event?: string; limit?: number } = {},
): Promise<WatchEventRow[]> {
  const store = storeFor(root, config);
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  return await store.read(config.project_id, (_project, db) => {
    const events = queryTaskEvents(db, config.project_id, {
      taskId: options.taskId,
      actor: options.actor,
      event: options.event,
      limit,
    });
    return events.map(toUiEventRow);
  });
}
