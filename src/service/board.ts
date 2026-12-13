import { briefText, type McpToolOutput } from "@catenext/shared";
import { scrubDeep } from "../core/scrubber.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import type { BoardSlice } from "../db/project-codec.js";
import { filterVisibleTasks } from "../retention/index.js";
import { epicSummaries } from "./epic.js";
import { sortedPersonas } from "./personas.js";
import type { BoardTaskInput, Parsed, WorkflowContext } from "./types.js";

function isDoneEpicCounts(counts: Record<string, number>): boolean {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return total > 0 && (counts.DONE ?? 0) === total;
}

/**
 * Empty state: tanpa filter task/status dan tanpa baris task terlihat. Pada mode compact,
 * repo & persona terdaftar tetap dikirim agar board kosong tidak tampak seperti data hilang.
 */
export function isEmptyBoardQuery(input: Parsed<"get_project_board">, visibleTaskCount: number) {
  return visibleTaskCount === 0 && !input.task_id && !input.status?.length;
}

/** Handoff penuh hanya untuk query `task_id`; teks tetap melewati scrubber. */
function handoffField(task: BoardTaskInput, input: Parsed<"get_project_board">) {
  return input.task_id && task.handoff ? { handoff: scrubDeep(task.handoff).value } : {};
}

export function buildBoardOutput({
  epics,
  repos,
  personas,
  tasks,
  input,
}: {
  epics: Array<{
    id: string;
    title: string;
    task_counts: Record<string, number>;
    archived_at?: string | null;
  }>;
  repos: McpToolOutput<"get_project_board">["repos"];
  personas: McpToolOutput<"get_project_board">["personas"];
  tasks: BoardTaskInput[];
  input: Parsed<"get_project_board">;
}): McpToolOutput<"get_project_board"> {
  const compact = input.compact ?? true;
  const includeDoneEpics =
    Boolean(input.include_done_epics) || Boolean(input.epic_id) || Boolean(input.task_id);
  const hiddenDoneEpicIds = includeDoneEpics
    ? new Set<string>()
    : new Set(epics.filter((epic) => isDoneEpicCounts(epic.task_counts)).map((epic) => epic.id));
  const visibleRows = tasks.filter((task) => !hiddenDoneEpicIds.has(task.epicId));
  const scopeByTasks = Boolean(input.task_id) || Boolean(input.status?.length);
  const matchedEpicIds = scopeByTasks ? new Set(visibleRows.map((task) => task.epicId)) : null;

  const showDirectory = !compact || isEmptyBoardQuery(input, visibleRows.length);

  const visibleEpics = epics.filter(
    (epic) => !hiddenDoneEpicIds.has(epic.id) && (!matchedEpicIds || matchedEpicIds.has(epic.id)),
  );

  return {
    epics: visibleEpics.map(({ id, title, task_counts, archived_at }) => ({
      id,
      title,
      counts: task_counts,
      ...(archived_at ? { archived_at } : {}),
    })),
    ...(hiddenDoneEpicIds.size > 0 ? { done_epic_count: hiddenDoneEpicIds.size } : {}),
    repos: showDirectory ? repos : [],
    personas: showDirectory ? personas : [],
    tasks: visibleRows.slice(0, input.limit).map((task) => {
      const title = briefText(task.title, compact ? 60 : 120);
      const blockerReason = task.blockerReason
        ? briefText(task.blockerReason, compact ? 80 : input.verbose ? 1000 : 160)
        : null;
      if (!compact) {
        return {
          id: task.id,
          title,
          epic_id: task.epicId,
          status: task.status,
          role: task.role,
          target_repo: task.target,
          persona: task.persona,
          depends_on: task.dependencies,
          is_ready: task.isReady,
          is_stale: task.stale,
          revision_count: task.revision,
          locked_by_repo: task.lockedByRepo,
          blocker_reason: blockerReason,
          ...(task.archived_at ? { archived_at: task.archived_at } : {}),
          ...handoffField(task, input),
        };
      }
      return {
        id: task.id,
        title,
        epic_id: task.epicId,
        status: task.status,
        ...(task.role != null ? { role: task.role } : {}),
        ...(task.target != null ? { target_repo: task.target } : {}),
        ...(task.persona != null ? { persona: task.persona } : {}),
        ...(task.dependencies.length > 0 ? { depends_on: task.dependencies } : {}),
        ...(task.isReady ? { is_ready: true } : {}),
        ...(task.stale ? { is_stale: true } : {}),
        ...(task.revision > 0 ? { revision_count: task.revision } : {}),
        ...(task.lockedByRepo != null ? { locked_by_repo: task.lockedByRepo } : {}),
        ...(blockerReason != null ? { blocker_reason: blockerReason } : {}),
        ...(task.archived_at ? { archived_at: task.archived_at } : {}),
        ...handoffField(task, input),
      };
    }),
    truncated: visibleRows.length > input.limit,
  };
}

export function formatBoardSlice(
  slice: BoardSlice,
  input: Parsed<"get_project_board">,
): McpToolOutput<"get_project_board"> {
  return buildBoardOutput({
    epics: slice.epics,
    repos: slice.repos.map((repo) => ({
      repo,
      personas: slice.personas.filter((p) => p.repos.includes(repo)).map((p) => p.alias),
    })),
    personas: slice.personas,
    tasks: slice.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      epicId: task.epicId,
      status: task.status,
      role: task.role,
      target: task.target,
      persona: task.persona,
      dependencies: task.dependencies,
      isReady: task.isReady,
      stale: task.stale,
      revision: task.revision,
      lockedByRepo: task.delegatedRepo ?? null,
      blockerReason: task.blocker?.reason ?? null,
      archived_at: task.archived_at,
      handoff: task.handoff,
    })),
    input,
  });
}

export function projectRepos(project: LocalProject, tasks: Map<string, LocalTask>): string[] {
  const names = new Set(project.repos);
  for (const persona of project.personas) for (const repo of persona.repos) names.add(repo);
  for (const task of tasks.values()) if (task.target) names.add(task.target);
  return [...names].sort();
}

export function getProjectBoard(
  wf: WorkflowContext,
  input: Parsed<"get_project_board">,
  readyByDepsOf: (task: LocalTask) => boolean,
  activeLeaseOf: (task: LocalTask) => LocalTask["delegation"] | undefined,
): McpToolOutput<"get_project_board"> {
  const personas = sortedPersonas(wf.project);
  const includeArchived = Boolean(input.include_archived);
  const epics = epicSummaries(wf.project, includeArchived).filter(
    (epic) => !input.epic_id || epic.id === input.epic_id,
  );
  const visibleTasks = filterVisibleTasks(wf.project.tasks, wf.project.epics, includeArchived);
  const rows = visibleTasks.filter(
    (task) =>
      (!input.epic_id || task.epicId === input.epic_id) &&
      (!input.task_id || task.id === input.task_id) &&
      (!input.status?.length || input.status.includes(task.status)),
  );
  return buildBoardOutput({
    epics,
    repos: projectRepos(wf.project, wf.tasks).map((repo) => ({
      repo,
      personas: personas.filter((p) => p.repos.includes(repo)).map((p) => p.alias),
    })),
    personas,
    tasks: rows.map((task) => ({
      id: task.id,
      title: task.title,
      epicId: task.epicId,
      status: task.status,
      role: task.role,
      target: task.target,
      persona: task.persona,
      dependencies: task.dependencies,
      isReady: readyByDepsOf(task),
      stale: task.stale,
      revision: task.revision,
      lockedByRepo: activeLeaseOf(task)?.repo ?? null,
      blockerReason: task.blocker?.reason ?? null,
      archived_at: task.archived_at,
      handoff: task.handoff,
    })),
    input,
  });
}
