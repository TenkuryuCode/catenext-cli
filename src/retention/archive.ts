import type { DatabaseSync } from "node:sqlite";
import { LocalServiceError } from "../core/errors.js";
import type { LocalEpic, LocalProject } from "../core/state.js";
import { isEpicSummaryStale, upsertVersionedEpicSummary } from "./epic-summary.js";
import {
  type ArchiveBlocker,
  type ArchiveBlockerCode,
  type EpicArchivePreview,
  type EpicArchiveResult,
  type EpicRestoreResult,
  estimateEpicRetentionPayload,
  evaluateEpicArchiveBlockers,
  isEpicArchived,
} from "./visibility.js";

/** Read-only dry-run archive preview for an epic. */
export function previewEpicArchive(
  db: DatabaseSync,
  projectId: string,
  project: LocalProject,
  epicId: string,
): EpicArchivePreview {
  const epic = project.epics.find((e) => e.id === epicId);
  if (!epic) {
    throw new LocalServiceError("not_found", `Epic "${epicId}" tidak ditemukan di proyek ini.`);
  }
  const blockers = evaluateEpicArchiveBlockers(project, epic);
  const { counts, bytes } = estimateEpicRetentionPayload(db, projectId, epic, project.tasks);
  return {
    epic_id: epic.id,
    title: epic.title,
    dry_run: true,
    eligible: blockers.length === 0,
    already_archived: isEpicArchived(epic),
    blockers,
    counts,
    estimated_payload_bytes: bytes.total_estimated_bytes,
    bytes,
    summary_version: epic.summary?.version ?? null,
    physical_file_shrunk: false,
  };
}

/**
 * Archive a completed, inactive epic (or perform a read-only dry-run when `options.dry_run` is true).
 * Never archives epics with live leases, non-DONE tasks, or active cross-epic dependencies.
 * Automatically generates or refreshes the versioned epic summary before archiving.
 */
export function archiveEpicInProject(
  db: DatabaseSync,
  projectId: string,
  project: LocalProject,
  epicId: string,
  options: { dry_run?: boolean; nowIso?: string } = {},
): EpicArchiveResult {
  const preview = previewEpicArchive(db, projectId, project, epicId);
  const epic = project.epics.find((e) => e.id === epicId);
  if (!epic) {
    throw new LocalServiceError("not_found", `Epic "${epicId}" tidak ditemukan di proyek ini.`);
  }
  if (options.dry_run) {
    return {
      ...preview,
      dry_run: true,
      archived: false,
      archived_at: epic.archived_at ?? null,
      summary: epic.summary ?? null,
    };
  }

  if (!preview.eligible) {
    const primary = preview.blockers[0] ?? {
      code: "non_terminal_tasks" as const,
      message: `Epic "${epic.title}" belum memenuhi syarat pengarsipan.`,
      task_ids: [],
    };
    const errorCodeMap: Record<ArchiveBlockerCode, string> = {
      already_archived: "already_archived",
      empty_epic: "epic_empty",
      live_leases: "epic_has_active_lease",
      non_terminal_tasks: "epic_tasks_not_done",
      active_cross_epic_dependencies: "epic_has_active_dependencies",
    };
    throw new LocalServiceError(errorCodeMap[primary.code], primary.message, {
      epic_id: epicId,
      blockers: preview.blockers,
    });
  }

  const nowIso = options.nowIso ?? new Date().toISOString();

  // Ensure a fresh versioned epic summary is stored before archiving.
  if (!epic.summary || isEpicSummaryStale(epic, project.tasks)) {
    upsertVersionedEpicSummary(epic, project.tasks, { nowIso });
  }

  epic.archived_at = nowIso;
  for (const task of project.tasks) {
    if (task.epicId === epic.id) {
      task.archived_at = nowIso;
    }
  }

  const refreshedEstimate = estimateEpicRetentionPayload(db, projectId, epic, project.tasks);

  return {
    epic_id: epic.id,
    title: epic.title,
    dry_run: false,
    eligible: true,
    already_archived: false,
    blockers: [],
    estimated_payload_bytes: refreshedEstimate.bytes.total_estimated_bytes,
    counts: refreshedEstimate.counts,
    bytes: refreshedEstimate.bytes,
    summary_version: epic.summary?.version ?? null,
    physical_file_shrunk: false,
    archived: true,
    archived_at: nowIso,
    summary: epic.summary ?? null,
  };
}

/**
 * Restore a previously archived epic and all its tasks back to active visibility
 * without losing its versioned epic summary, dependencies, handoffs, or audit history.
 */
export function restoreEpicInProject(
  project: LocalProject,
  epicId: string,
  options: { nowIso?: string } = {},
): EpicRestoreResult {
  const epic = project.epics.find((e) => e.id === epicId);
  if (!epic) {
    throw new LocalServiceError("not_found", `Epic "${epicId}" tidak ditemukan di proyek ini.`);
  }
  if (!isEpicArchived(epic)) {
    throw new LocalServiceError("not_archived", `Epic "${epic.title}" tidak sedang diarsipkan.`);
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  delete epic.archived_at;
  let restoredTaskCount = 0;
  for (const task of project.tasks) {
    if (task.epicId === epic.id) {
      delete task.archived_at;
      restoredTaskCount += 1;
    }
  }

  return {
    epic_id: epic.id,
    title: epic.title,
    restored: true,
    restored_at: nowIso,
    restored_task_count: restoredTaskCount,
    summary: epic.summary ?? null,
  };
}

export interface ArchiveDoneEpicsOptions {
  keep?: number;
  dry_run?: boolean;
  nowIso?: string;
}

export interface ArchiveDoneEpicsResult {
  dry_run: boolean;
  keep: number;
  candidate_count: number;
  kept_epic_ids: string[];
  archived_epics: EpicArchiveResult[];
  skipped_epics: Array<{
    epic_id: string;
    title: string;
    blockers: ArchiveBlocker[];
  }>;
}

/**
 * Tier 1 batch soft-archive: find unarchived 100%-DONE epics, keep the newest `keep`
 * eligible epics (default 3), and archive the remaining eligible epics while skipping
 * any epic with safety blockers (`live_leases`, `active_cross_epic_dependencies`, etc.).
 */
export function archiveDoneEpicsInProject(
  db: DatabaseSync,
  projectId: string,
  project: LocalProject,
  options: ArchiveDoneEpicsOptions = {},
): ArchiveDoneEpicsResult {
  const keep = Math.max(0, Math.floor(options.keep ?? 3));
  const dryRun = Boolean(options.dry_run);
  const nowIso = options.nowIso ?? new Date().toISOString();

  const lastEventByEpic = new Map<string, number>();
  const eventRows = db
    .prepare(
      `SELECT t.epic_id AS epic_id, MAX(e.created_at) AS last_event_at
       FROM task_events e
       JOIN tasks t ON t.project_id = e.project_id AND t.id = e.task_id
       WHERE e.project_id = ?
       GROUP BY t.epic_id`,
    )
    .all(projectId) as Array<{ epic_id: string; last_event_at: string | null }>;
  for (const row of eventRows) {
    if (!row.last_event_at) continue;
    const ms = Date.parse(row.last_event_at);
    if (Number.isFinite(ms)) lastEventByEpic.set(row.epic_id, ms);
  }

  const epicActivityMs = (epic: LocalEpic): number => {
    let best = lastEventByEpic.get(epic.id) ?? 0;
    if (epic.summary?.updated_at) {
      const ms = Date.parse(epic.summary.updated_at);
      if (Number.isFinite(ms) && ms > best) best = ms;
    }
    for (const task of project.tasks) {
      if (task.epicId !== epic.id) continue;
      if (task.review?.updatedAt) {
        const ms = Date.parse(task.review.updatedAt);
        if (Number.isFinite(ms) && ms > best) best = ms;
      }
    }
    return best;
  };

  const eligible: Array<{ epic: LocalEpic; index: number; activityMs: number }> = [];
  const skipped: ArchiveDoneEpicsResult["skipped_epics"] = [];

  for (let i = 0; i < project.epics.length; i++) {
    const epic = project.epics[i];
    if (!epic || isEpicArchived(epic)) continue;
    const epicTasks = project.tasks.filter((t) => t.epicId === epic.id);
    if (epicTasks.length === 0 || !epicTasks.every((t) => t.status === "DONE")) continue;

    const blockers = evaluateEpicArchiveBlockers(project, epic);
    if (blockers.length > 0) {
      skipped.push({ epic_id: epic.id, title: epic.title, blockers });
      continue;
    }
    eligible.push({ epic, index: i, activityMs: epicActivityMs(epic) });
  }

  // Sort newest-first; tie-break by later position in project.epics.
  eligible.sort((a, b) => {
    if (b.activityMs !== a.activityMs) return b.activityMs - a.activityMs;
    return b.index - a.index;
  });

  const keptEpicIds = eligible.slice(0, keep).map((entry) => entry.epic.id);
  const toArchive = eligible.slice(keep);
  const archivedEpics = toArchive.map((entry) =>
    archiveEpicInProject(db, projectId, project, entry.epic.id, {
      dry_run: dryRun,
      nowIso,
    }),
  );

  return {
    dry_run: dryRun,
    keep,
    candidate_count: eligible.length + skipped.length,
    kept_epic_ids: keptEpicIds,
    archived_epics: archivedEpics,
    skipped_epics: skipped,
  };
}
