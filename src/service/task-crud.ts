import { existsSync } from "node:fs";
import { findCycle, IdSchema, SetDependenciesInput, UpdateTaskInput } from "@catenext/shared";
import type { z } from "zod";
import { DEFAULT_SCRUB_SKIP_KEYS, scrubDeep } from "../core/scrubber.js";
import { allowsRepo, type LocalProject, type LocalTask } from "../core/state.js";
import { insertTaskEvents } from "../db/task-events.js";
import { requireCrudPermission } from "./permissions.js";
import {
  ensurePrivateStateFile,
  fail,
  projectPersonaId,
  type ServiceContext,
  sameStringList,
} from "./types.js";

export async function updateTask(
  ctx: ServiceContext,
  taskId: string,
  input: z.input<typeof UpdateTaskInput>,
): Promise<LocalTask> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(taskId).success) {
    fail("invalid_input", "task_id harus UUID yang valid.");
  }
  const skipKeys = new Set([...DEFAULT_SCRUB_SKIP_KEYS, "persona", "role", "target_repo"]);
  const parsed = UpdateTaskInput.safeParse(scrubDeep(input, skipKeys).value);
  if (!parsed.success) {
    const paths = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(root)")),
    ];
    fail("invalid_input", `Input updateTask tidak valid: ${paths.join(", ")}.`, {
      fields: paths,
    });
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty, _db, afterSave) => {
      const task = project.tasks.find((t) => t.id === taskId);
      if (!task) fail("not_found", "Task tidak ditemukan di proyek ini.");
      if (task.archived_at) fail("already_archived", "Restore epic before editing archived task.");
      const data = parsed.data;
      const changedFields: string[] = [];

      if (data.target_repo !== undefined && data.target_repo !== task.target) {
        if (task.delegation && data.target_repo && task.delegation.repo !== data.target_repo) {
          fail(
            "task_locked",
            "Tidak bisa mengubah target_repo saat task sedang dipegang repo lain.",
          );
        }
        task.target = data.target_repo;
        changedFields.push("target_repo");
      }

      let personaAlias = data.persona;
      if (data.persona_id !== undefined) {
        const id = data.persona_id;
        const byId =
          id === null
            ? null
            : project.personas.find(
                (persona) =>
                  projectPersonaId(ctx.config.project_id, persona.alias) === id.toLowerCase(),
              )?.alias;
        if (byId === undefined)
          fail("persona_not_found", "Persona ID tidak ditemukan di proyek ini.");
        if (personaAlias !== undefined && personaAlias !== byId) {
          fail(
            "invalid_input",
            "persona dan persona_id harus menunjuk persona yang sama atau sama-sama null.",
          );
        }
        personaAlias = byId;
      }
      if (personaAlias !== undefined) {
        if (personaAlias === null) {
          if (task.persona !== null) {
            task.persona = null;
            changedFields.push("persona");
          }
        } else {
          const p = project.personas.find((row) => row.alias === personaAlias);
          if (!p)
            fail("persona_not_found", `Persona "${personaAlias}" tidak ditemukan di proyek ini.`);
          if (task.target && !allowsRepo(p, task.target)) {
            fail(
              "persona_repo_mismatch",
              `Persona "${p.alias}" tidak memegang repo "${task.target}".`,
            );
          }
          if (task.persona !== p.alias) {
            task.persona = p.alias;
            changedFields.push("persona");
          }
          if (data.role === undefined && task.role !== p.role) {
            task.role = p.role;
            changedFields.push("role");
          }
        }
      } else if (task.persona && data.target_repo !== undefined && task.target) {
        const currentPersona = project.personas.find((row) => row.alias === task.persona);
        if (currentPersona && !allowsRepo(currentPersona, task.target)) {
          fail(
            "persona_repo_mismatch",
            `Persona "${currentPersona.alias}" tidak memegang repo "${task.target}".`,
          );
        }
      }

      if (data.role !== undefined && data.role !== task.role) {
        task.role = data.role;
        changedFields.push("role");
      }
      if (data.title !== undefined && data.title !== task.title) {
        task.title = data.title;
        changedFields.push("title");
      }
      if (data.prompt_instruction !== undefined && data.prompt_instruction !== task.instruction) {
        task.instruction = data.prompt_instruction;
        changedFields.push("prompt_instruction");
      }
      if (
        data.requires_approval !== undefined &&
        data.requires_approval !== task.requiresApproval
      ) {
        task.requiresApproval = data.requires_approval;
        changedFields.push("requires_approval");
      }
      if (data.position !== undefined && data.position !== task.position) {
        task.position = data.position;
        changedFields.push("position");
      }
      if (data.is_stale === false && task.stale) {
        task.stale = false;
        changedFields.push("is_stale");
      }
      if (data.scope_files !== undefined && !sameStringList(data.scope_files, task.scope_files)) {
        task.scope_files = data.scope_files;
        changedFields.push("scope_files");
      }
      if (data.verify_command === null) {
        if (task.verify_command !== undefined) {
          delete task.verify_command;
          changedFields.push("verify_command");
        }
      } else if (data.verify_command !== undefined && data.verify_command !== task.verify_command) {
        task.verify_command = data.verify_command;
        changedFields.push("verify_command");
      }
      if (data.doc_refs !== undefined && !sameStringList(data.doc_refs, task.doc_refs)) {
        task.doc_refs = data.doc_refs;
        changedFields.push("doc_refs");
      }

      if (changedFields.length > 0) {
        dirty();
        const nowIso = new Date().toISOString();
        afterSave((txDb) => {
          insertTaskEvents(txDb, ctx.config.project_id, [
            {
              task_id: task.id,
              event: "update",
              actor: ctx.caller,
              note: changedFields.join(", "),
              detail: { fields: changedFields },
              created_at: nowIso,
            },
          ]);
        });
      }
      return structuredClone(task);
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

export async function cancelTask(
  ctx: ServiceContext,
  taskId: string,
): Promise<{
  task_id: string;
  title: string;
  previous_status: LocalTask["status"];
  cancelled: true;
}> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(taskId).success) {
    fail("invalid_input", "task_id harus UUID yang valid.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty, _db, afterSave) => {
      const idx = project.tasks.findIndex((t) => t.id === taskId);
      const task = project.tasks[idx];
      if (!task) fail("not_found", "Task tidak ditemukan di proyek ini.");
      if (task.archived_at)
        fail("already_archived", "Restore epic before cancelling archived task.");
      if (task.status === "IN_PROGRESS") {
        fail(
          "task_locked",
          "Task sedang didelegasikan (IN_PROGRESS); record, block, atau reset dulu sebelum membatalkan.",
        );
      }
      const dependents = project.tasks.filter(
        (other) => other.id !== taskId && other.dependencies.includes(taskId),
      );
      if (dependents.length > 0) {
        fail(
          "has_dependents",
          `Task masih menjadi dependensi ${dependents.length} task lain; perbarui dependensi terlebih dahulu.`,
          { dependent_task_ids: dependents.map((t) => t.id) },
        );
      }
      const previousStatus = task.status;
      const title = task.title;
      project.tasks.splice(idx, 1);
      dirty();
      const nowIso = new Date().toISOString();
      afterSave((txDb) => {
        insertTaskEvents(txDb, ctx.config.project_id, [
          {
            task_id: taskId,
            event: "cancel",
            actor: ctx.caller,
            note: title,
            detail: { from: previousStatus },
            created_at: nowIso,
          },
        ]);
      });
      return {
        task_id: taskId,
        title,
        previous_status: previousStatus,
        cancelled: true as const,
      };
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}

/**
 * Validate that every task dependency exists in `tasks`, is not self-referential,
 * and forms an acyclic DAG. Fails with `dependency_not_found` or `dependency_cycle`.
 */
export function assertAcyclicTaskDependencies(
  tasks: readonly Pick<LocalTask, "id" | "dependencies">[],
): void {
  const taskIds = new Set(tasks.map((t) => t.id));
  for (const task of tasks) {
    for (const depId of task.dependencies) {
      if (depId === task.id) {
        fail("dependency_cycle", "Task tidak boleh bergantung pada dirinya sendiri.");
      }
      if (!taskIds.has(depId)) {
        fail("dependency_not_found", `Task dependensi ${depId} tidak ditemukan di proyek ini.`);
      }
    }
  }
  const edges = tasks.flatMap((t) =>
    t.dependencies.map((dependsOn) => ({ task: t.id, dependsOn })),
  );
  const cycle = findCycle(edges);
  if (cycle) {
    fail("dependency_cycle", `Dependensi melingkar terdeteksi: ${cycle.join(" -> ")}.`, {
      cycle,
    });
  }
}

/**
 * Resolve persona, role, and target repo for a planned task using explicit persona/role
 * or ordered role candidates matched against the project's registered personas.
 */
export function resolveTaskOwner(
  project: Pick<LocalProject, "personas">,
  options: {
    persona?: string | null;
    role?: string | null;
    targetRepo?: string | null;
    roleCandidates?: readonly string[];
  },
): { persona: string | null; role: string | null; target: string | null } {
  const targetRepo = options.targetRepo ?? null;
  if (options.persona) {
    const found = project.personas.find((p) => p.alias === options.persona);
    if (!found) {
      fail("persona_not_found", `Persona "${options.persona}" tidak ditemukan di proyek ini.`);
    }
    if (targetRepo && !allowsRepo(found, targetRepo)) {
      fail(
        "persona_repo_mismatch",
        `Persona "${found.alias}" tidak memegang repo "${targetRepo}".`,
      );
    }
    return {
      persona: found.alias,
      role: options.role ?? found.role,
      target: targetRepo ?? (found.repos.length === 1 ? (found.repos[0] ?? null) : null),
    };
  }
  const candidates =
    options.role !== undefined && options.role !== null
      ? [options.role]
      : (options.roleCandidates ?? []);
  for (const candidate of candidates) {
    const matches = project.personas
      .filter((p) => p.role === candidate && (!targetRepo || allowsRepo(p, targetRepo)))
      .sort((a, b) => a.alias.localeCompare(b.alias));
    const match = matches[0];
    if (match) {
      return {
        persona: match.alias,
        role: match.role,
        target: targetRepo ?? (match.repos.length === 1 ? (match.repos[0] ?? null) : null),
      };
    }
  }
  return {
    persona: null,
    role: options.role ?? candidates[0] ?? null,
    target: targetRepo,
  };
}

export async function setTaskDependencies(
  ctx: ServiceContext,
  taskId: string,
  input: z.input<typeof SetDependenciesInput>,
): Promise<{ task_id: string; depends_on: string[] }> {
  requireCrudPermission(ctx);
  if (!IdSchema.safeParse(taskId).success) {
    fail("invalid_input", "task_id harus UUID yang valid.");
  }
  const skipKeys = new Set([...DEFAULT_SCRUB_SKIP_KEYS, "depends_on"]);
  const parsed = SetDependenciesInput.safeParse(scrubDeep(input, skipKeys).value);
  if (!parsed.success) {
    const paths = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(root)")),
    ];
    fail("invalid_input", `Input setTaskDependencies tidak valid: ${paths.join(", ")}.`, {
      fields: paths,
    });
  }
  const nextDeps = [...new Set(parsed.data.depends_on)];
  if (nextDeps.includes(taskId)) {
    fail("dependency_cycle", "Task tidak boleh bergantung pada dirinya sendiri.");
  }
  const existed = existsSync(ctx.stateFile);
  const out = await ctx.store.transaction(
    ctx.config.project_id,
    ctx.config.repo_name,
    (project, dirty, _db, afterSave) => {
      const task = project.tasks.find((t) => t.id === taskId);
      if (!task) fail("not_found", "Task tidak ditemukan di proyek ini.");
      if (task.archived_at) fail("already_archived", "Restore epic before editing archived task.");
      assertAcyclicTaskDependencies(
        project.tasks.map((t) => (t.id === task.id ? { id: t.id, dependencies: nextDeps } : t)),
      );
      task.dependencies = nextDeps;
      dirty();
      const nowIso = new Date().toISOString();
      afterSave((txDb) => {
        insertTaskEvents(txDb, ctx.config.project_id, [
          {
            task_id: task.id,
            event: "set_dependencies",
            actor: ctx.caller,
            detail: { depends_on: nextDeps },
            created_at: nowIso,
          },
        ]);
      });
      return { task_id: task.id, depends_on: [...task.dependencies] };
    },
  );
  await ensurePrivateStateFile(existed, ctx.stateFile);
  return out;
}
