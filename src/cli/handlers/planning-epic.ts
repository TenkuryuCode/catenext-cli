import {
  CreateEpicToolInput,
  CreateTasksInput,
  EPIC_TEMPLATES,
  findEpicTemplate,
  UpdateEpicInput,
} from "@catenext/shared";
import type { LocalService } from "../../service/index.js";
import { draftCreatedMessage, PlanningInputError, prepare } from "./planning-context.js";

const counts = (c: Record<string, number>) =>
  Object.entries(c)
    .map(([status, n]) => `${n} ${status}`)
    .join(", ") || "belum ada task";

export async function epicList(
  service: LocalService,
  asJson: boolean,
  opts: { includeArchived?: boolean } = {},
) {
  const res = await service.callTool(
    "list_epics",
    opts.includeArchived ? { include_archived: true } : {},
  );
  if (asJson) return console.log(JSON.stringify(res, null, 2));
  if (res.epics.length === 0) {
    return console.log('Belum ada epic. Buat dengan: catenext epic create "<judul>"');
  }
  for (const e of res.epics) {
    const flags = [
      e.summary_version ? `summary v${e.summary_version}` : null,
      e.archived_at ? "arsip" : null,
    ]
      .filter(Boolean)
      .join(", ");
    console.log(`${e.id}  ${e.title}  (${counts(e.task_counts)})${flags ? `  [${flags}]` : ""}`);
  }
}

export function epicTemplates(asJson: boolean) {
  if (asJson) return console.log(JSON.stringify({ templates: EPIC_TEMPLATES }, null, 2));
  for (const t of EPIC_TEMPLATES) {
    console.log(`${t.id.padEnd(16)} ${t.name} — ${t.summary} (${t.tasks.length} task)`);
  }
}

export async function epicCreate(
  service: LocalService,
  title: string | undefined,
  opts: { description?: string; template?: string; json?: boolean },
) {
  const asJson = Boolean(opts.json);
  if (opts.template) {
    const tpl = findEpicTemplate(opts.template);
    if (!tpl) {
      throw new PlanningInputError(
        `Template epic tidak ditemukan: ${opts.template}. Jalankan \`catenext epic templates\` untuk daftar template.`,
      );
    }
    const epicBody = prepare(
      CreateEpicToolInput,
      {
        title: title ?? tpl.epic.title,
        description: opts.description ?? tpl.epic.description,
      },
      [],
    );
    const epicRes = await service.callTool("create_epic", epicBody);
    const tasksBody = prepare(
      CreateTasksInput,
      {
        epic_id: epicRes.epic.id,
        tasks: tpl.tasks.map((t) => ({
          ref: t.ref,
          title: t.title,
          prompt_instruction: t.prompt_instruction,
          depends_on: t.depends_on,
          ...(t.role ? { role: t.role } : {}),
        })),
      },
      ["epic_id", "ref", "depends_on", "target_repo", "role", "persona"],
    );
    const tasksRes = await service.callTool("create_tasks", tasksBody);
    if (asJson) {
      return console.log(
        JSON.stringify({ epic: epicRes.epic, created: tasksRes.created }, null, 2),
      );
    }
    console.log(
      `✓ Epic "${epicRes.epic.title}" dibuat dari template "${tpl.id}": ${epicRes.epic.id}`,
    );
    for (const t of tasksRes.created) {
      console.log(`+ ${t.ref.padEnd(16)} ${t.task_id}  ${t.status}`);
    }
    console.log(draftCreatedMessage(tasksRes.created.length));
    return;
  }

  if (!title) {
    throw new PlanningInputError("Judul epic wajib diisi jika tidak memakai --template.");
  }
  const body = prepare(CreateEpicToolInput, { title, description: opts.description }, []);
  const res = await service.callTool("create_epic", body);
  if (asJson) return console.log(JSON.stringify(res, null, 2));
  console.log(`✓ Epic "${res.epic.title}" dibuat: ${res.epic.id}`);
  console.log(`  Lanjut: catenext task create --epic ${res.epic.id} --file rencana.json`);
}

export async function epicUpdate(
  service: LocalService,
  epicId: string,
  opts: { title?: string; description?: string; json?: boolean },
) {
  if (opts.title === undefined && opts.description === undefined) {
    throw new PlanningInputError("Berikan minimal --title atau --description.");
  }
  const body = prepare(
    UpdateEpicInput,
    {
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.description !== undefined ? { description: opts.description } : {}),
    },
    [],
  );
  const updated = await service.updateEpic(epicId, body);
  if (opts.json) return console.log(JSON.stringify({ epic: updated }, null, 2));
  console.log(`✓ Epic "${updated.title}" diperbarui: ${updated.id}`);
}

export async function epicDelete(
  service: LocalService,
  epicId: string,
  opts: { json?: boolean } = {},
) {
  const result = await service.deleteEpic(epicId);
  if (opts.json) return console.log(JSON.stringify(result, null, 2));
  console.log(`✓ Epic "${result.title}" (${result.epic_id}) dihapus.`);
}

export async function epicSummary(
  service: LocalService,
  epicId: string,
  opts: {
    refresh?: boolean;
    overview?: string;
    decision?: string[];
    outcome?: string[];
    risk?: string[];
    expectedVersion?: string;
    json?: boolean;
  } = {},
) {
  const shouldWrite =
    Boolean(opts.refresh) ||
    opts.overview !== undefined ||
    Boolean(opts.decision?.length) ||
    Boolean(opts.outcome?.length) ||
    Boolean(opts.risk?.length) ||
    opts.expectedVersion !== undefined;

  if (shouldWrite) {
    if (opts.expectedVersion !== undefined && !/^\d+$/.test(opts.expectedVersion.trim())) {
      throw new PlanningInputError("--expected-version harus bilangan bulat >= 0.");
    }
    const res = await service.saveEpicSummary(epicId, {
      ...(opts.overview !== undefined ? { overview: opts.overview } : {}),
      ...(opts.decision?.length ? { key_decisions: opts.decision } : {}),
      ...(opts.outcome?.length ? { outcomes: opts.outcome } : {}),
      ...(opts.risk?.length ? { unresolved_risks: opts.risk } : {}),
      ...(opts.expectedVersion !== undefined
        ? { expected_version: Number.parseInt(opts.expectedVersion, 10) }
        : {}),
    });
    if (opts.json) return console.log(JSON.stringify(res, null, 2));
    console.log(
      `✓ Ringkasan epic "${res.title}" disimpan (v${res.summary.version}, ${res.summary.byte_length} byte).`,
    );
    console.log(`  ${res.excerpt}`);
    return;
  }

  const res = await service.getEpicSummary(epicId);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  const ver = res.summary ? `v${res.summary.version}` : "belum disimpan";
  const staleLabel = res.stale ? " (stale/fallback)" : "";
  const archivedLabel = res.archived_at ? ` [arsip ${res.archived_at}]` : "";
  console.log(`# ${res.title} (${ver}${staleLabel})${archivedLabel}`);
  console.log(res.excerpt);
}

export async function epicArchive(
  service: LocalService,
  epicId: string,
  opts: { dryRun?: boolean; json?: boolean } = {},
) {
  const res = await service.archiveEpic(epicId, { dry_run: Boolean(opts.dryRun) });
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  if (res.dry_run) {
    console.log(
      `[dry-run] Epic "${res.title}" (${res.epic_id}) — ${res.eligible ? "SIAP DIARSIPKAN" : "TIDAK BISA DIARSIPKAN"}`,
    );
    console.log(
      `  Item: ${res.counts.task_count} task, ${res.counts.handoff_count} handoff, ${res.counts.event_count} event`,
    );
    console.log(
      `  Estimasi payload: ${res.bytes.total_estimated_bytes} byte (task=${res.bytes.tasks_bytes}, handoff=${res.bytes.handoffs_bytes}, event=${res.bytes.events_bytes})`,
    );
    for (const blocker of res.blockers) {
      console.log(`  ! [${blocker.code}] ${blocker.message}`);
    }
    return;
  }
  console.log(
    `✓ Epic "${res.title}" (${res.epic_id}) diarsipkan pada ${res.archived_at} (${res.counts.task_count} task, summary v${res.summary_version ?? "-"}).`,
  );
}

export async function epicRestore(
  service: LocalService,
  epicId: string,
  opts: { json?: boolean } = {},
) {
  const res = await service.restoreEpic(epicId);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  console.log(
    `✓ Epic "${res.title}" (${res.epic_id}) dipulihkan (${res.restored_task_count} task aktif kembali).`,
  );
}

export async function epicArchiveDone(
  service: LocalService,
  opts: { keep?: number; dryRun?: boolean; json?: boolean; pretty?: boolean } = {},
) {
  const res = await service.archiveDoneEpics({
    ...(opts.keep !== undefined ? { keep: opts.keep } : {}),
    dry_run: Boolean(opts.dryRun),
  });
  if (opts.json) {
    return console.log(opts.pretty ? JSON.stringify(res, null, 2) : JSON.stringify(res));
  }
  const prefix = res.dry_run ? "[dry-run] " : "✓ ";
  const actionLabel = res.dry_run ? "Akan mengarsipkan" : "Diarsipkan";
  console.log(
    `${prefix}${actionLabel} ${res.archived_epics.length} epic DONE (keep=${res.keep}, kandidat=${res.candidate_count}, dipertahankan=${res.kept_epic_ids.length}, dilewati=${res.skipped_epics.length}).`,
  );
  for (const e of res.archived_epics) {
    console.log(`  - ${e.epic_id}  ${e.title} (${e.counts.task_count} task)`);
  }
  for (const s of res.skipped_epics) {
    const reasons = s.blockers.map((b) => b.code).join(", ") || "blocked";
    console.log(`  ! ${s.epic_id}  ${s.title} [${reasons}]`);
  }
}
