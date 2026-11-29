import { CreateTasksInput, SetDependenciesInput, UpdateTaskInput } from "@catenext/shared";
import type { LocalService } from "../../service/index.js";
import {
  draftCreatedMessage,
  PlanningInputError,
  prepare,
  readJsonInput,
} from "./planning-context.js";

export interface TaskCreateOpts {
  epic: string;
  file?: string;
  title?: string;
  prompt?: string;
  ref?: string;
  persona?: string;
  role?: string;
  repo?: string;
  dependsOn?: string[];
  requiresApproval?: boolean;
  json?: boolean;
}

/** File rencana boleh berupa array task, atau objek { tasks: [...] }, atau inline lewat flag CLI. */
export async function taskCreate(service: LocalService, opts: TaskCreateOpts) {
  let tasks: unknown;
  if (opts.file !== undefined) {
    if (
      opts.title !== undefined ||
      opts.prompt !== undefined ||
      opts.ref !== undefined ||
      opts.persona !== undefined ||
      opts.role !== undefined ||
      opts.repo !== undefined ||
      opts.dependsOn?.length ||
      opts.requiresApproval
    ) {
      throw new PlanningInputError(
        "Jangan gabungkan --file dengan flag inline (--title, --prompt, --ref, --persona, --role, --repo, --depends-on, --requires-approval).",
      );
    }
    const plan = await readJsonInput(opts.file);
    tasks = Array.isArray(plan) ? plan : (plan as { tasks?: unknown })?.tasks;
  } else {
    if (!opts.title || !opts.prompt) {
      throw new PlanningInputError(
        "Wajib isi --file <path> atau mode inline (--title dan --prompt).",
      );
    }
    tasks = [
      {
        ref: opts.ref ?? "t1",
        title: opts.title,
        prompt_instruction: opts.prompt,
        ...(opts.repo ? { target_repo: opts.repo } : {}),
        ...(opts.role ? { role: opts.role } : {}),
        ...(opts.persona ? { persona: opts.persona } : {}),
        ...(opts.dependsOn?.length ? { depends_on: opts.dependsOn } : {}),
        ...(opts.requiresApproval ? { requires_approval: true } : {}),
      },
    ];
  }
  const body = prepare(CreateTasksInput, { epic_id: opts.epic, tasks }, [
    "epic_id",
    "ref",
    "depends_on",
    "target_repo",
    "role",
    "persona",
  ]);
  const res = await service.callTool("create_tasks", body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  for (const t of res.created) console.log(`+ ${t.ref.padEnd(16)} ${t.task_id}  ${t.status}`);
  console.log(draftCreatedMessage(res.created.length));
}

export async function taskUpdate(
  service: LocalService,
  taskId: string,
  opts: {
    title?: string;
    prompt?: string;
    persona?: string;
    role?: string;
    repo?: string;
    clearStale?: boolean;
    scopeFiles?: string[];
    clearScopeFiles?: boolean;
    verify?: string;
    clearVerify?: boolean;
    docRefs?: string[];
    clearDocRefs?: boolean;
    json?: boolean;
  },
) {
  if (opts.clearScopeFiles && opts.scopeFiles !== undefined) {
    throw new PlanningInputError("Gunakan salah satu: --scope-files atau --clear-scope-files.");
  }
  if (opts.clearVerify && opts.verify !== undefined) {
    throw new PlanningInputError("Gunakan salah satu: --verify atau --clear-verify.");
  }
  if (opts.clearDocRefs && opts.docRefs !== undefined) {
    throw new PlanningInputError("Gunakan salah satu: --doc-refs atau --clear-doc-refs.");
  }
  if (
    opts.title === undefined &&
    opts.prompt === undefined &&
    opts.persona === undefined &&
    opts.role === undefined &&
    opts.repo === undefined &&
    !opts.clearStale &&
    opts.scopeFiles === undefined &&
    !opts.clearScopeFiles &&
    opts.verify === undefined &&
    !opts.clearVerify &&
    opts.docRefs === undefined &&
    !opts.clearDocRefs
  ) {
    throw new PlanningInputError(
      "Berikan minimal satu field untuk diperbarui (--title, --prompt, --persona, --role, --repo, --clear-stale, --scope-files, --clear-scope-files, --verify, --clear-verify, --doc-refs, atau --clear-doc-refs).",
    );
  }
  const body = prepare(
    UpdateTaskInput,
    {
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.prompt !== undefined ? { prompt_instruction: opts.prompt } : {}),
      ...(opts.persona !== undefined ? { persona: opts.persona } : {}),
      ...(opts.role !== undefined ? { role: opts.role } : {}),
      ...(opts.repo !== undefined ? { target_repo: opts.repo } : {}),
      ...(opts.clearStale ? { is_stale: false as const } : {}),
      ...(opts.clearScopeFiles
        ? { scope_files: [] }
        : opts.scopeFiles !== undefined
          ? { scope_files: opts.scopeFiles }
          : {}),
      ...(opts.clearVerify
        ? { verify_command: null }
        : opts.verify !== undefined
          ? { verify_command: opts.verify }
          : {}),
      ...(opts.clearDocRefs
        ? { doc_refs: [] }
        : opts.docRefs !== undefined
          ? { doc_refs: opts.docRefs }
          : {}),
    },
    ["persona", "role", "target_repo"],
  );
  const updated = await service.updateTask(taskId, body);
  if (opts.json) return console.log(JSON.stringify({ task: updated }, null, 2));
  console.log(`✓ Task "${updated.title}" diperbarui (${updated.id}).`);
}

export async function taskCancel(service: LocalService, taskId: string, opts: { json?: boolean }) {
  const res = await service.cancelTask(taskId);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  console.log(
    `✓ Task "${res.title}" (${res.task_id}) dibatalkan (status sebelumnya: ${res.previous_status}).`,
  );
}

export async function taskDeps(
  service: LocalService,
  taskId: string,
  depIds: string[],
  opts: { json?: boolean },
) {
  const body = prepare(SetDependenciesInput, { depends_on: depIds }, ["depends_on"]);
  const res = await service.setTaskDependencies(taskId, body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  console.log(`✓ Dependensi task ${res.task_id} diperbarui (${res.depends_on.length} dependensi).`);
}
