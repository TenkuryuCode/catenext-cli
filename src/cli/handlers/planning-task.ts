import {
  type CatenextConfig,
  type ClaimGraphFile,
  CreateTasksInput,
  IdSchema,
  isReadVerifyPersona,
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
  type BriefDocHint,
  buildDocHints,
  extractSyncBoardExcerpt,
  resolveSeedPaths,
} from "../../service/brief-context.js";
import { type LocalService, LocalServiceError } from "../../service/index.js";
import { resolveTaskWorkdir } from "../../workspace/layout.js";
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
  pretty?: boolean;
}

function formatJson(value: unknown, pretty?: boolean): string {
  return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

export function taskTemplates(asJson: boolean, pretty = false) {
  const templates = TASK_TEMPLATES.map((t) => ({
    id: t.id,
    aliases: t.aliases ?? [],
    name: t.name,
    summary: t.summary,
    default_title: t.default_title,
    role: t.role,
    stacks: Object.keys(t.profiles),
  }));
  if (asJson) return console.log(formatJson({ templates }, pretty));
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
  if (opts.json) return console.log(formatJson(res, opts.pretty));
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
    pretty?: boolean;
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
  if (opts.json) return console.log(formatJson({ task: updated }, opts.pretty));
  console.log(`✓ Task "${updated.title}" diperbarui (${updated.id}).`);
}

export async function taskCancel(
  service: LocalService,
  taskId: string,
  opts: { json?: boolean; pretty?: boolean },
) {
  const res = await service.cancelTask(taskId);
  if (opts.json) return console.log(formatJson(res, opts.pretty));
  console.log(
    `✓ Task "${res.title}" (${res.task_id}) dibatalkan (status sebelumnya: ${res.previous_status}).`,
  );
}

export async function taskDeps(
  service: LocalService,
  taskId: string,
  depIds: string[],
  opts: { json?: boolean; pretty?: boolean },
) {
  const body = prepare(SetDependenciesInput, { depends_on: depIds }, ["depends_on"]);
  const res = await service.setTaskDependencies(taskId, body);
  if (opts.json) return console.log(formatJson(res, opts.pretty));
  console.log(`✓ Dependensi task ${res.task_id} diperbarui (${res.depends_on.length} dependensi).`);
}

/** Reply format the subagent returns; the orchestrator feeds it to `catenext task record`. */
const REPORT_FORMAT = [
  "REPORT:",
  "  BRANCH: <branch>",
  "  SHA: <commit sha>",
  "  FILES: <changed paths, comma separated>",
  "  VERIFY: <command>: <real output summary, e.g. 42 passed, 0 failed>",
  "  NOTES: <=300 chars for the next task",
  "  (blocked: ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>)",
];

const FIXED_EXECUTION_RULE =
  "Self-contained brief: execute immediately; never run catenext, re-read AGENTS.md/CATENEXT.md, push/merge/approve, stash, or dump secrets/code.";

const FIXED_EXECUTION_RULES: readonly string[] = [
  FIXED_EXECUTION_RULE,
  "Edit only FILES unless strictly required.",
  "If VERIFY fails: fix within FILES (max 2 retries); else stop and reply ASK.",
];

/** Repo slice text minus the generic header and commit-convention lines; "" when nothing task-specific remains. */
function repoSliceData(slice: string): string {
  return slice
    .split(/\s*\n+\s*/)
    .map((l) => l.trim())
    .filter((l) => l && !/^Repo slice \(data only/i.test(l) && !/^Commit convention:/i.test(l))
    .join("; ");
}

/**
 * Keep the brief under `maxBytes`. TASK_ID, WORKDIR, GOAL, FILES, VERIFY, DONE WHEN and REPORT are never cut.
 * Cut order: boilerplate CONSTRAINTS (all but the fixed execution rule), then CONTRACTS rows, then
 * GRAPH_HINTS rows. Returns the (possibly trimmed) payload and the names of sections that lost rows.
 */
export function fitBriefPayload(
  payload: TaskBriefOutput,
  measure: (p: TaskBriefOutput) => number,
  maxBytes?: number,
): TaskBriefOutput {
  if (!maxBytes || measure(payload) <= maxBytes) return payload;
  const work: TaskBriefOutput = structuredClone(payload);
  const trimmed: string[] = [];
  const mark = (name: string) => {
    if (!trimmed.includes(name)) trimmed.push(name);
  };
  const over = () => measure({ ...work, trimmed }) > maxBytes;
  const dropConstraint = () => {
    const i = work.constraints.findIndex((c) => !FIXED_EXECUTION_RULES.includes(c));
    if (i < 0) return false;
    work.constraints.splice(i, 1);
    mark("constraints");
    return true;
  };
  const dropContract = () => {
    const c = work.contracts;
    if (c.dependency_handoffs.length) c.dependency_handoffs.pop();
    else if (c.doc_hints?.length) c.doc_hints.pop();
    else if (c.sync_board_excerpt) delete c.sync_board_excerpt;
    else return false;
    mark("contracts");
    return true;
  };
  const dropGraph = () => {
    const g = work.graph_hints;
    if (g.slice.length) g.slice.pop();
    else if (g.note) delete g.note;
    else return false;
    mark("graph_hints");
    return true;
  };
  for (const step of [dropConstraint, dropContract, dropGraph]) {
    while (over() && step()) {
      /* keep cutting this tier */
    }
  }
  return { ...work, trimmed };
}

export interface TaskBriefOutput {
  task_id: string;
  title: string;
  status: string;
  epic_id: string;
  persona: string | null;
  role: string | null;
  target_repo: string | null;
  /** Path of the target repo; null unless the task has a target_repo and the workspace has >1 root. */
  workdir: string | null;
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
    doc_hints?: BriefDocHint[];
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
  /** Sections that lost rows to fit --max-bytes; absent when nothing was cut. */
  trimmed?: string[];
  /** Revision count and last handoff base; consumed by `--delta` only (stripped from the full brief). */
  revision_count?: number;
  base?: { branch: string; commit: string } | null;
}

export interface TaskBriefDeltaOutput {
  task_id: string;
  status: string;
  persona: string | null;
  role: string | null;
  revision: number;
  workdir?: string;
  base?: string;
  feedback: string;
  verify: string | null;
  done_when: string;
  report: string[];
}

const DELTA_DONE_WHEN = "feedback applied on BASE branch; VERIFY passes; new commit.";

export function buildDeltaPayload(full: TaskBriefOutput): TaskBriefDeltaOutput {
  return {
    task_id: full.task_id,
    status: full.status,
    persona: full.persona,
    role: full.role,
    revision: full.revision_count ?? 0,
    ...(full.workdir ? { workdir: full.workdir } : {}),
    ...(full.base ? { base: `${full.base.branch} @ ${full.base.commit.slice(0, 7)}` } : {}),
    feedback: full.goal.feedback ?? "",
    verify: full.verify,
    done_when: DELTA_DONE_WHEN,
    report: REPORT_FORMAT,
  };
}

export function renderDeltaLines(d: TaskBriefDeltaOutput): string[] {
  const actorTag = d.persona ? `@${d.persona}` : (d.role ?? "unassigned");
  return [
    `TASK_ID: ${d.task_id} (${d.status}, ${actorTag}, revision ${d.revision})`,
    ...(d.workdir ? [`WORKDIR: ${d.workdir}`] : []),
    ...(d.base ? [`BASE: ${d.base}`] : []),
    `FEEDBACK: ${d.feedback}`,
    `VERIFY: ${d.verify ?? "(none specified)"}`,
    `DONE WHEN: ${d.done_when}`,
    ...d.report,
  ];
}

export async function taskBrief(
  root: string,
  config: CatenextConfig,
  taskId: string,
  opts: { json?: boolean; pretty?: boolean; maxBytes?: number; delta?: boolean } = {},
): Promise<void> {
  if (!IdSchema.safeParse(taskId).success) {
    throw new PlanningInputError("task_id must be a valid UUID.");
  }

  const store = new LocalStore(stateFilePath(root, config));
  const payload = await store.read(config.project_id, (project, db): TaskBriefOutput => {
    const task = project.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new LocalServiceError("not_found", `Task ${taskId} not found in this project.`);
    }

    const tasksMap = new Map(project.tasks.map((t) => [t.id, t]));
    const epic = project.epics.find((e) => e.id === task.epicId);
    const persona = task.persona
      ? project.personas.find((p) => p.alias === task.persona)
      : undefined;

    const graphRootDirs: GraphRootDir[] = [
      { rootId: null, dir: root },
      ...(project.workspace_roots ?? []).map((r) => ({ rootId: r.id, dir: r.path })),
    ];
    const seedFiles = resolveSeedPaths({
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
      graphNote = "Graph not indexed. Run `catenext index`.";
    } else if (seedFiles.length === 0) {
      graphNote = "No seed files; use `catenext graph search <symbol>`.";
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
        notes: scrubText(dep.handoff.notes_for_next_agent).slice(0, 200),
        decisions: dep.handoff.key_decisions.slice(0, 3).map((d) => scrubText(d)),
        files_modified: dep.handoff.files_modified.slice(0, 6),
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
      // Persona rules that only govern Catenext tooling are noise for an execution-only subagent.
      for (const rule of persona.rules.slice(0, 5)) {
        if (/\bcatenext\b|claim|lease|handoff/i.test(rule)) continue;
        constraints.push(scrubText(rule));
      }
    }
    const sliceData = repoSlice ? repoSliceData(repoSlice) : "";
    if (sliceData) {
      const convention = /^Commit convention: (.+)$/im.exec(repoSlice)?.[1];
      constraints.push(
        `Repo slice: ${scrubText(sliceData)}${convention ? `; Commit convention: ${scrubText(convention)}` : ""}`,
      );
    }
    constraints.push(...FIXED_EXECUTION_RULES);

    const actor = { alias: task.persona ?? "", role: persona?.role ?? task.role ?? "" };
    const readOnly = isReadVerifyPersona(actor);
    const doneWhen: string[] = [];
    if (verifyCmd) doneWhen.push("VERIFY passes");
    doneWhen.push(
      readOnly
        ? "No file edits; report findings with path:line evidence."
        : "Focused conventional commit on active branch.",
    );
    doneWhen.push("Reply with REPORT below; if blocked, reply ASK and stop.");

    const raw: TaskBriefOutput = {
      task_id: task.id,
      title: scrubText(task.title),
      status: task.status,
      epic_id: task.epicId,
      persona: task.persona,
      role: task.role,
      target_repo: task.target,
      workdir: resolveTaskWorkdir(root, task.target, project.workspace_roots ?? []),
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
      revision_count: task.revision ?? 0,
      base: task.handoff
        ? { branch: task.handoff.git_branch, commit: task.handoff.last_commit_hash }
        : null,
    };

    return scrubDeep(raw).value as TaskBriefOutput;
  });

  if (opts.delta) {
    if (!payload.goal.feedback) {
      throw new PlanningInputError(
        "No revision feedback for this task; --delta does not apply. Run `catenext task brief <id>` for the full brief.",
      );
    }
    const delta = buildDeltaPayload(payload);
    if (opts.json) console.log(formatJson(delta, opts.pretty));
    else console.log(renderDeltaLines(delta).join("\n"));
    return;
  }
  delete payload.revision_count;
  delete payload.base;

  if (opts.json) {
    const measureJson = (p: TaskBriefOutput) =>
      Buffer.byteLength(formatJson(p, opts.pretty), "utf8");
    console.log(formatJson(fitBriefPayload(payload, measureJson, opts.maxBytes), opts.pretty));
    return;
  }

  const fitted = fitBriefPayload(
    payload,
    (p) => Buffer.byteLength(renderBriefLines(p).join("\n"), "utf8"),
    opts.maxBytes,
  );
  console.log(renderBriefLines(fitted).join("\n"));
}

function renderBriefLines(payload: TaskBriefOutput): string[] {
  const lines: string[] = [];
  const actorTag = payload.persona ? `@${payload.persona}` : (payload.role ?? "unassigned");
  const meta = [payload.status, actorTag, payload.target_repo].filter(Boolean).join(", ");
  lines.push(`TASK_ID: ${payload.task_id} (${meta})`);
  if (payload.workdir) lines.push(`WORKDIR: ${payload.workdir}`);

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
  if (contractLines.length > 0) {
    lines.push("CONTRACTS:");
    lines.push(...contractLines);
  } else if (payload.trimmed?.includes("contracts")) {
    lines.push("CONTRACTS: (trimmed for --max-bytes)");
  }

  if (payload.graph_hints.slice.length === 0) {
    if (payload.graph_hints.note) lines.push(`GRAPH_HINTS: ${payload.graph_hints.note}`);
    else if (payload.trimmed?.includes("graph_hints"))
      lines.push("GRAPH_HINTS: (trimmed for --max-bytes)");
  } else {
    lines.push("GRAPH_HINTS:");
    for (const file of payload.graph_hints.slice) {
      const syms = file.symbol_locations?.length
        ? file.symbol_locations.map((s) => `${s.name}@${s.line}`).join(", ")
        : (file.symbols?.slice(0, 4).join(", ") ?? "");
      const stats = [
        file.in_count !== undefined || file.out_count !== undefined
          ? `in=${file.in_count ?? 0} out=${file.out_count ?? 0}`
          : "",
        file.impact_count !== undefined ? `impact=${file.impact_count}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(`  ${file.path}${stats ? ` (${stats})` : ""}${syms ? ` · ${syms}` : ""}`);
    }
  }

  lines.push(`VERIFY: ${payload.verify ?? "(none specified)"}`);

  lines.push("RULES:");
  for (const c of payload.constraints) lines.push(`  - ${c}`);

  lines.push("DONE WHEN:");
  for (const d of payload.done_when) lines.push(`  - ${d}`);
  lines.push(...REPORT_FORMAT);
  return lines;
}
