import {
  type CatenextConfig,
  type ClaimDocHint,
  type ClaimGraphFile,
  CreateTasksInput,
  IdSchema,
  type IsolationMode,
  isReadVerifyPersona,
  resolveIsolationMode,
  resolveTaskTemplate,
  SetDependenciesInput,
  sliceForPersona,
  TASK_TEMPLATES,
  UpdateTaskInput,
} from "@catenext/shared";
import { stateFilePath } from "../../core/config.js";
import { scrubDeep, scrubText } from "../../core/scrubber.js";
import { getGraphCounts, queryClaimGraphSlice } from "../../db/graph-index.js";
import { type GraphRootDir, mapScopeFilesToTests } from "../../db/graph-summary.js";
import { LocalStore } from "../../db/store.js";
import { analyzeGraphImpact } from "../../graph/impact.js";
import { detectStack } from "../../init/detect.js";
import { resolveEpicSummaryText } from "../../retention/index.js";
import {
  buildDocHints,
  extractSyncBoardExcerpt,
  resolveClaimSeedPaths,
} from "../../service/claim-context.js";
import { type LocalService, LocalServiceError } from "../../service/index.js";
import { recordedWorktreePath } from "../../service/lease.js";
import {
  draftCreatedMessage,
  PlanningInputError,
  prepare,
  readJsonInput,
} from "./planning-context.js";

export interface TaskCreateOpts {
  epic: string;
  file?: string;
  template?: string;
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

export function taskTemplates(asJson: boolean) {
  const templates = TASK_TEMPLATES.map((t) => ({
    id: t.id,
    aliases: t.aliases ?? [],
    name: t.name,
    summary: t.summary,
    default_title: t.default_title,
    role: t.role,
    stacks: Object.keys(t.profiles),
  }));
  if (asJson) return console.log(JSON.stringify({ templates }, null, 2));
  for (const t of templates) {
    console.log(`${t.id.padEnd(16)} ${t.name} — ${t.summary} [role: ${t.role}]`);
  }
}

/** File rencana boleh berupa array task, atau objek { tasks: [...] }, atau inline / --template lewat flag CLI. */
export async function taskCreate(service: LocalService, opts: TaskCreateOpts) {
  let tasks: unknown;
  if (opts.file !== undefined) {
    if (
      opts.template !== undefined ||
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
        "Jangan gabungkan --file dengan flag inline/template (--template, --title, --prompt, --ref, --persona, --role, --repo, --depends-on, --requires-approval).",
      );
    }
    const plan = await readJsonInput(opts.file);
    tasks = Array.isArray(plan) ? plan : (plan as { tasks?: unknown })?.tasks;
  } else if (opts.template !== undefined) {
    const config = service.getConfig();
    const stack = config.stack.length > 0 ? config.stack : await detectStack(service.getRepoRoot());
    const resolved = resolveTaskTemplate(opts.template, {
      stack,
      commands: config.project_context?.commands,
      title: opts.title,
    });
    if (!resolved) {
      throw new PlanningInputError(
        `Template task tidak ditemukan: ${opts.template}. Jalankan \`catenext task templates\` untuk daftar template.`,
      );
    }
    tasks = [
      {
        ref: opts.ref ?? resolved.ref,
        title: resolved.title,
        prompt_instruction: opts.prompt ?? resolved.prompt_instruction,
        scope_files: resolved.scope_files,
        verify_command: resolved.verify_command,
        role: opts.role ?? resolved.role,
        ...(opts.repo ? { target_repo: opts.repo } : {}),
        ...(opts.persona ? { persona: opts.persona } : {}),
        ...(opts.dependsOn?.length ? { depends_on: opts.dependsOn } : {}),
        ...(opts.requiresApproval ? { requires_approval: true } : {}),
      },
    ];
  } else {
    if (!opts.title || !opts.prompt) {
      throw new PlanningInputError(
        "Wajib isi --file <path>, --template <nama>, atau mode inline (--title dan --prompt).",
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

export interface TaskBriefOutput {
  task_id: string;
  title: string;
  status: string;
  epic_id: string;
  persona: string | null;
  role: string | null;
  target_repo: string | null;
  worktree: {
    isolation: IsolationMode;
    path?: string;
    branch?: string;
    claim_command: string;
  };
  goal: {
    title: string;
    instruction: string;
    epic_summary?: string;
    feedback?: string;
  };
  files: {
    scope_files: string[];
    seed_files: string[];
    test_files: string[];
    doc_refs: string[];
  };
  contracts: {
    sync_board_excerpt?: string;
    doc_hints?: ClaimDocHint[];
    dependency_handoffs: Array<{
      task_id: string;
      title: string;
      notes: string;
      decisions: string[];
      files_modified: string[];
    }>;
  };
  graph_hints: {
    indexed: boolean;
    slice: ClaimGraphFile[];
    note?: string;
  };
  verify: string | null;
  constraints: string[];
  done_when: string[];
}

export async function taskBrief(
  root: string,
  config: CatenextConfig,
  taskId: string,
  opts: { json?: boolean } = {},
): Promise<void> {
  if (!IdSchema.safeParse(taskId).success) {
    throw new PlanningInputError("task_id harus UUID yang valid.");
  }

  const store = new LocalStore(stateFilePath(root, config));
  const payload = await store.read(config.project_id, (project, db): TaskBriefOutput => {
    const task = project.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new LocalServiceError("not_found", `Task ${taskId} tidak ditemukan di proyek ini.`);
    }

    const tasksMap = new Map(project.tasks.map((t) => [t.id, t]));
    const epic = project.epics.find((e) => e.id === task.epicId);
    const persona = task.persona
      ? project.personas.find((p) => p.alias === task.persona)
      : undefined;

    const isolation = resolveIsolationMode(config);
    const wtPath = recordedWorktreePath(task);
    const branchName = task.branch?.name;
    const claimCommand = `catenext claim ${task.id}${task.persona ? ` --as ${task.persona}` : ""}${isolation === "task" ? " --create-worktree" : ""}`;

    const graphRootDirs: GraphRootDir[] = [
      { rootId: null, dir: root },
      ...(project.workspace_roots ?? []).map((r) => ({ rootId: r.id, dir: r.path })),
    ];
    const seedFiles = resolveClaimSeedPaths({
      db,
      projectId: config.project_id,
      task,
      tasks: tasksMap,
    });
    const graphIndexed = getGraphCounts(db, config.project_id).files > 0;
    let graphSlice: ClaimGraphFile[] = [];
    let testFiles: string[] = [];
    let graphNote: string | undefined;

    if (!graphIndexed) {
      graphNote = "Graf belum diindeks. Jalankan `catenext index`.";
    } else if (seedFiles.length === 0) {
      graphNote = "Tidak ada seed file; gunakan `catenext graph search <symbol>`.";
    } else {
      graphSlice = queryClaimGraphSlice(db, config.project_id, seedFiles, graphRootDirs).map(
        (file) => ({
          ...file,
          impact_count:
            file.impact_count ??
            analyzeGraphImpact(db, config.project_id, { path: file.path, limit: 1 }).total_affected,
        }),
      );
      testFiles = mapScopeFilesToTests(db, config.project_id, seedFiles, { limit: 6 });
    }

    const syncDoc = project.documents.find((d) => d.slug === "sync-board" && !d.archived_at);
    const syncBoardExcerpt = syncDoc
      ? extractSyncBoardExcerpt(syncDoc.content, task.id, task.persona)
      : undefined;
    const docHints = buildDocHints(project.documents, task.doc_refs);

    const depHandoffs = task.dependencies
      .map((depId) => tasksMap.get(depId))
      .filter(
        (
          dep,
        ): dep is NonNullable<typeof dep> & {
          handoff: NonNullable<NonNullable<typeof dep>["handoff"]>;
        } => Boolean(dep?.handoff),
      )
      .map((dep) => ({
        task_id: dep.id,
        title: scrubText(dep.title),
        notes: scrubText(dep.handoff.notes_for_next_agent),
        decisions: dep.handoff.key_decisions.map((d) => scrubText(d)),
        files_modified: dep.handoff.files_modified,
      }));

    const repoSlice = task.persona ? sliceForPersona(config.project_context, task.persona) : "";
    const epicSummary = epic ? resolveEpicSummaryText(epic, project.tasks, 240) : undefined;
    const fallbackVerify =
      config.project_context?.commands?.test?.join(" ") ??
      config.project_context?.commands?.build?.join(" ") ??
      null;
    const verifyCmd = task.verify_command ? scrubText(task.verify_command) : fallbackVerify;

    const constraints: string[] = [];
    if (persona) {
      for (const rule of persona.rules) {
        constraints.push(scrubText(rule));
      }
    }
    if (repoSlice) {
      constraints.push(`Repo slice: ${scrubText(repoSlice.replace(/\s*\n+\s*/g, "; "))}`);
    }
    constraints.push(
      isolation === "inplace"
        ? "Kerjakan langsung di checkout root pada branch saat ini (tanpa worktree, 1 coding task per repo); jangan push, merge ke default branch, atau approve; jangan tulis secret atau code dump."
        : "Kerjakan hanya di worktree/branch task yang diklaim; jangan push, merge ke default branch, atau approve; jangan tulis secret atau code dump.",
    );

    // `catenext run` covers verify_command; read/verify personas can lack a shell on their platform.
    const actor = { alias: task.persona ?? "", role: persona?.role ?? task.role ?? "" };
    const useRun = Boolean(task.verify_command) && !isReadVerifyPersona(actor);
    const doneWhen: string[] = [];
    if (useRun) {
      doneWhen.push(
        `Verifikasi lulus (PASS): catenext run ${task.id} --lease <lease_id>; bila FAIL, perbaiki lalu ulangi dengan --resume`,
      );
    } else if (verifyCmd) {
      doneWhen.push(`Verifikasi lulus: ${verifyCmd}`);
    }
    doneWhen.push(
      `Commit perubahan terfokus di branch ${isolation === "inplace" ? "aktif" : "task"} dan serahkan lewat: catenext done ${task.id} --lease <lease_id> --notes "..."${useRun ? " (tanpa --verify: hasil run jadi bukti)" : ' --verify "..."'}`,
    );
    if (task.requiresApproval) {
      doneWhen.push("Tunggu persetujuan review manusia (NEEDS_REVIEW -> DONE).");
    }

    const raw: TaskBriefOutput = {
      task_id: task.id,
      title: scrubText(task.title),
      status: task.status,
      epic_id: task.epicId,
      persona: task.persona,
      role: task.role,
      target_repo: task.target,
      worktree: {
        isolation,
        ...(wtPath ? { path: wtPath } : {}),
        ...(branchName ? { branch: branchName } : {}),
        claim_command: claimCommand,
      },
      goal: {
        title: scrubText(task.title),
        instruction: scrubText(task.instruction.trim()),
        ...(epicSummary ? { epic_summary: scrubText(epicSummary) } : {}),
        ...(task.feedback ? { feedback: scrubText(task.feedback) } : {}),
      },
      files: {
        scope_files: task.scope_files ?? [],
        seed_files: seedFiles,
        test_files: testFiles,
        doc_refs: task.doc_refs ?? [],
      },
      contracts: {
        ...(syncBoardExcerpt ? { sync_board_excerpt: scrubText(syncBoardExcerpt) } : {}),
        ...(docHints ? { doc_hints: docHints } : {}),
        dependency_handoffs: depHandoffs,
      },
      graph_hints: {
        indexed: graphIndexed,
        slice: graphSlice,
        ...(graphNote ? { note: graphNote } : {}),
      },
      verify: verifyCmd,
      constraints,
      done_when: doneWhen,
    };

    return scrubDeep(raw).value as TaskBriefOutput;
  });

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const lines: string[] = [];
  const actorTag = payload.persona ? `@${payload.persona}` : (payload.role ?? "unassigned");
  lines.push(
    `TASK_ID: ${payload.task_id} (${payload.status}, ${actorTag}, repo=${payload.target_repo ?? "-"})`,
  );

  const wtDesc = payload.worktree.path
    ? `${payload.worktree.path}${payload.worktree.branch ? ` (${payload.worktree.branch})` : ""}`
    : payload.worktree.isolation === "inplace"
      ? `isolation=inplace (checkout root, tanpa worktree); claim: ${payload.worktree.claim_command}`
      : `isolation=${payload.worktree.isolation}; claim: ${payload.worktree.claim_command}`;
  lines.push(`WORKTREE: ${wtDesc}`);

  lines.push(`GOAL: ${payload.goal.title}`);
  if (payload.goal.instruction) lines.push(`  ${payload.goal.instruction}`);
  if (payload.goal.epic_summary) lines.push(`  Epic: ${payload.goal.epic_summary}`);
  if (payload.goal.feedback) lines.push(`  Revision feedback: ${payload.goal.feedback}`);

  const fileItems: string[] = [];
  if (payload.files.scope_files.length)
    fileItems.push(`scope: ${payload.files.scope_files.join(", ")}`);
  else if (payload.files.seed_files.length)
    fileItems.push(`seeds: ${payload.files.seed_files.join(", ")}`);
  if (payload.files.test_files.length)
    fileItems.push(`tests: ${payload.files.test_files.join(", ")}`);
  if (payload.files.doc_refs.length) fileItems.push(`docs: ${payload.files.doc_refs.join(", ")}`);
  lines.push(`FILES: ${fileItems.length ? fileItems.join(" | ") : "(none)"}`);

  const contractLines: string[] = [];
  if (payload.contracts.sync_board_excerpt) {
    contractLines.push(
      `  sync-board: ${payload.contracts.sync_board_excerpt.replace(/\s*\n+\s*/g, " / ")}`,
    );
  }
  if (payload.contracts.doc_hints?.length) {
    for (const hint of payload.contracts.doc_hints) {
      const head = hint.section ? `${hint.slug}#${hint.section}` : hint.slug;
      contractLines.push(`  doc ${head}${hint.excerpt ? `: ${hint.excerpt}` : ""}`);
    }
  }
  for (const dep of payload.contracts.dependency_handoffs) {
    const files = dep.files_modified.length ? ` [${dep.files_modified.join(", ")}]` : "";
    contractLines.push(`  dep ${dep.title} (${dep.task_id}): ${dep.notes}${files}`);
  }
  if (contractLines.length === 0) {
    lines.push("CONTRACTS: (none)");
  } else {
    lines.push("CONTRACTS:");
    lines.push(...contractLines);
  }

  if (payload.graph_hints.slice.length === 0) {
    lines.push(`GRAPH_HINTS: ${payload.graph_hints.note ?? "(none)"}`);
  } else {
    lines.push("GRAPH_HINTS:");
    for (const file of payload.graph_hints.slice) {
      const syms = file.symbol_locations?.length
        ? file.symbol_locations.map((s) => `${s.name}@${s.line}`).join(", ")
        : (file.symbols?.slice(0, 4).join(", ") ?? "");
      const impact = file.impact_count !== undefined ? ` impact=${file.impact_count}` : "";
      const deg =
        file.in_count !== undefined || file.out_count !== undefined
          ? ` in=${file.in_count ?? 0} out=${file.out_count ?? 0}`
          : "";
      lines.push(`  ${file.path} (${deg.trim()}${impact})${syms ? ` · ${syms}` : ""}`);
    }
  }

  lines.push(`VERIFY: ${payload.verify ?? "(none specified)"}`);

  lines.push("CONSTRAINTS:");
  for (const c of payload.constraints) lines.push(`  - ${c}`);

  lines.push("DONE WHEN:");
  for (const d of payload.done_when) lines.push(`  - ${d}`);

  console.log(lines.join("\n"));
}
