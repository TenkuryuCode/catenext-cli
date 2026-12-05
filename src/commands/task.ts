import {
  BLOCKER_CATEGORIES,
  ISOLATION_MODES,
  ManageTaskInput,
  ReleaseTaskInput,
} from "@catenext/shared";
import { type Command, Option } from "commander";
import {
  type ClaimOptions,
  taskBlock,
  taskClaim,
  taskDone,
  taskManage,
  taskNext,
} from "../cli/handlers/fallback-index.js";
import {
  cliService,
  PlanningInputError,
  prepare,
  requireRoot,
} from "../cli/handlers/planning-context.js";
import {
  taskBrief,
  taskCancel,
  taskCreate,
  taskDeps,
  taskTemplates,
  taskUpdate,
} from "../cli/handlers/planning-task.js";
import { readConfig } from "../core/config.js";
import { LocalService } from "../service/index.js";
import { approveWithHumanGate, collect, confirm, friendly } from "./shared.js";

/** Register `task` subcommands and `unblock`. */
export function registerTaskCommands(program: Command) {
  const task = program.command("task").description("Ajukan dan kelola rencana task (masuk DRAFT)");
  task
    .command("templates")
    .description("Daftar template task rutin bawaan")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean }) => friendly(async () => taskTemplates(Boolean(opts.json))));

  task
    .command("create")
    .description(
      "Ajukan task berdependensi dari file JSON (--file / '-' stdin), --template <nama>, atau inline (--title & --prompt)",
    )
    .requiredOption("--epic <id>", "epic_id tujuan (lihat `catenext epic list`)")
    .option("-f, --file <path>", "File rencana JSON, atau '-' untuk stdin")
    .option(
      "-t, --template <name>",
      "Buat DRAFT task lengkap dari template rutin (migration, crud-endpoint, permission, page-component)",
    )
    .option("--title <text>", "Judul task (mode inline atau override template)")
    .option("--prompt <text>", "Instruksi task (mode inline atau override template)")
    .option(
      "--ref <ref>",
      "Referensi task lokal untuk mode inline/template (default: t1 / id template)",
    )
    .option("--persona <alias>", "Alias persona penanggung jawab (mode inline/template)")
    .option("--role <role>", "Role task (mode inline/template)")
    .option("--repo <name>", "Target repo (mode inline/template)")
    .option("--depends-on <ids...>", "Daftar UUID dependensi (mode inline/template)")
    .option("--requires-approval", "Wajibkan persetujuan (mode inline/template)")
    .option("--json", "Keluaran JSON")
    .action(
      (opts: {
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
      }) => friendly(async () => taskCreate(await cliService(), opts)),
    );

  task
    .command("update")
    .description("Perbarui detail task (judul, prompt, persona, role, repo, atau hapus stale)")
    .argument("<task_id>")
    .option("--title <text>", "Judul baru")
    .option("--prompt <text>", "Instruksi baru")
    .option("--persona <alias>", "Alias persona baru")
    .option("--role <role>", "Role baru")
    .option("--repo <name>", "Target repo baru")
    .option("--clear-stale", "Bersihkan flag stale (is_stale=false)")
    .option(
      "--scope-files <paths...>",
      "Ganti seluruh daftar scope_files (maks 20 path; menimpa daftar lama)",
    )
    .option("--clear-scope-files", "Kosongkan scope_files (tidak boleh bersama --scope-files)")
    .option("--verify <cmd>", "Ganti verify_command (1-300 karakter)")
    .option("--clear-verify", "Hapus verify_command (tidak boleh bersama --verify)")
    .option(
      "--doc-refs <refs...>",
      "Ganti seluruh daftar doc_refs (maks 10 referensi; menimpa daftar lama)",
    )
    .option("--clear-doc-refs", "Kosongkan doc_refs (tidak boleh bersama --doc-refs)")
    .option("--json", "Keluaran JSON")
    .action(
      (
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
      ) => friendly(async () => taskUpdate(await cliService(), taskId, opts)),
    );

  task
    .command("cancel")
    .description("Batalkan (hapus) task yang belum/tidak dikunci dan tanpa task dependen")
    .argument("<task_id>")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: { json?: boolean }) =>
      friendly(async () => taskCancel(await cliService(), taskId, opts)),
    );

  task
    .command("deps")
    .description("Atur ulang daftar UUID dependensi task (validasi eksistensi & siklus DAG)")
    .argument("<task_id>")
    .argument("[dep_ids...]", "Daftar UUID dependensi baru (kosongkan untuk menghapus semua)")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, depIds: string[], opts: { json?: boolean }) =>
      friendly(async () => taskDeps(await cliService(), taskId, depIds, opts)),
    );

  task
    .command("approve")
    .description(
      "Setujui rencana satu task lokal (DRAFT menjadi TODO); langsung dijalankan dengan --if-snapshot",
    )
    .argument("<task_id>")
    .requiredOption(
      "--if-snapshot <sha256>",
      "approval_snapshot dari kartu catenext brief; ditolak bila task sudah berubah",
    )
    .option("-y, --yes", "No-op; persetujuan langsung dijalankan tanpa prompt")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: { json?: boolean; ifSnapshot: string; yes?: boolean }) =>
      friendly(async () => approveWithHumanGate(await cliService(), "approve_plan", taskId, opts)),
    );

  task
    .command("brief")
    .description("Hasilkan brief delegasi siap-tempel untuk satu task (goal, scope, graf, verify)")
    .argument("<task_id>")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: { json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot(true);
        const config = await readConfig(root);
        return taskBrief(root, config, taskId, opts);
      }),
    );

  program
    .command("unblock")
    .description("Buka kembali task BLOCKED setelah hambatan teratasi")
    .argument("<task_id>")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: { json?: boolean }) =>
      friendly(async () =>
        taskManage(await cliService(), { action: "unblock", task_id: taskId }, Boolean(opts.json)),
      ),
    );
}

/** Register `next` and `claim` fallback commands. */
export function registerNextClaimCommands(program: Command) {
  program
    .command("next")
    .description("Daftar task siap untuk repo ini (setara get_ready_tasks)")
    .option("-n, --limit <n>", "Jumlah maksimal", (v) => Number.parseInt(v, 10), 10)
    .option("--as <alias>", "Bekerja sebagai persona ini: hanya task miliknya (mis. adel)")
    .option("--lease <id>", "Perpanjang lease worktree yang aktif")
    .option("--json", "Keluaran JSON")
    .action((opts: { limit: number; as?: string; json?: boolean; lease?: string }) =>
      friendly(async () => taskNext(await cliService(), opts)),
    );

  program
    .command("claim")
    .description("Kunci task dan cetak instruksi + handoff dependensinya (setara claim_task)")
    .argument("<task_id>")
    .option("--as <alias>", "Bekerja sebagai persona ini; task milik persona lain ditolak")
    .addOption(
      new Option("--isolation <mode>", "Timpa mode isolasi proyek untuk claim ini").choices([
        ...ISOLATION_MODES,
      ]),
    )
    .option("--worktree", "Mode task: reservasi branch checkout dan lease sesi")
    .option(
      "--create-worktree",
      "Mode task: buat checkout per task; mode epic: checkout dikelola layanan secara otomatis",
    )
    .option(
      "--branch <branch>",
      "Branch baru untuk --create-worktree (default: catenext/<task_id>)",
    )
    .option(
      "--path <path>",
      "Path checkout baru untuk --create-worktree (relatif terhadap root utama)",
    )
    .option("--base <branch>", "Base branch untuk --worktree atau --create-worktree")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: ClaimOptions) =>
      friendly(async () => {
        const root = await requireRoot(true);
        const config = await readConfig(root);
        return taskClaim(new LocalService(root, config), taskId, {
          ...opts,
          project: { root, config },
        });
      }),
    );
}

/** Register `done`, `block`, `release`, `revise`, and `assign` commands. */
export function registerHandoffCommands(program: Command) {
  program
    .command("done")
    .description("Selesaikan task dengan handoff terstruktur (setara complete_handoff)")
    .argument("<task_id>")
    .option("--notes <text>", "Ringkasan untuk agen berikutnya (maks. 500 karakter)")
    .option(
      "--decision <text>",
      "Keputusan penting (boleh diulang, maks. 5)",
      collect,
      [] as string[],
    )
    .option(
      "--file <path>",
      "File yang diubah (boleh diulang; default dari git)",
      collect,
      [] as string[],
    )
    .option(
      "--verify <cmd>",
      "Perintah verifikasi + ringkasan hasil test nyata, mis. 'pnpm test: 42 passed, 0 failed'",
    )
    .option("--pr <url>", "URL pull/merge request (opsional, harus bersama --base)")
    .option("--base <branch>", "Branch tujuan PR (opsional, harus bersama --pr)")
    .option("--lease <id>", "Lease worktree dari claim")
    .option("--handoff <file>", "File JSON handoff_summary lengkap, atau '-' untuk stdin")
    .option("--json", "Keluaran JSON")
    .action(
      (
        taskId: string,
        opts: {
          notes?: string;
          decision: string[];
          file: string[];
          verify?: string;
          clearVerify?: boolean;
          handoff?: string;
          pr?: string;
          base?: string;
          lease?: string;
          json?: boolean;
        },
      ) => friendly(async () => taskDone(await cliService(), taskId, opts)),
    );

  program
    .command("block")
    .description("Lepas lock dan tandai task BLOCKED (setara report_blocker)")
    .argument("<task_id>")
    .requiredOption("--category <category>", `Salah satu: ${BLOCKER_CATEGORIES.join(", ")}`)
    .requiredOption("--reason <text>", "Alasan spesifik (min. 10 karakter)")
    .option("--lease <id>", "Lease worktree dari claim")
    .option("--json", "Keluaran JSON")
    .action(
      (
        taskId: string,
        opts: { category: string; reason: string; json?: boolean; lease?: string },
      ) => friendly(async () => taskBlock(await cliService(), taskId, opts)),
    );

  program
    .command("release")
    .description(
      "Lepas task untuk sesi lain (--stale: lease mati; --force: paksa lepas lease aktif)",
    )
    .argument("<task_id>")
    .option("--lease <id>", "Lease worktree dari claim")
    .option(
      "--stale",
      "Lepas lease kedaluwarsa / worktree hilang tanpa token (manusia/orchestrator)",
    )
    .option(
      "--force",
      "Paksa lepas lease aktif tanpa token dan tanpa tunggu kedaluwarsa (manusia/orchestrator)",
    )
    .option("--yes", "Lewati konfirmasi y/N (hanya dengan --stale atau --force)")
    .option("--json", "Keluaran JSON (hanya dengan --stale atau --force)")
    .action(
      (
        taskId: string,
        opts: { lease?: string; stale?: boolean; force?: boolean; yes?: boolean; json?: boolean },
      ) =>
        friendly(async () => {
          if (opts.stale && opts.force) {
            throw new PlanningInputError("--force tidak bisa dipakai bersama --stale.");
          }
          if (opts.force) {
            if (opts.lease !== undefined)
              throw new PlanningInputError("--force tidak bisa dipakai bersama --lease.");
            return forceRelease(await cliService(), taskId, opts);
          }
          if (opts.stale) {
            if (opts.lease !== undefined)
              throw new PlanningInputError("--stale tidak bisa dipakai bersama --lease.");
            return releaseStale(await cliService(), taskId, opts);
          }
          if (opts.yes || opts.json)
            throw new PlanningInputError(
              "--yes dan --json hanya berlaku bersama --stale atau --force.",
            );
          const input = prepare(ReleaseTaskInput, { task_id: taskId, lease_id: opts.lease }, [
            "task_id",
            "lease_id",
          ]);
          const service = await cliService();
          console.log(JSON.stringify(await service.callTool("release_task", input), null, 2));
        }),
    );

  program
    .command("revise")
    .description(
      "Orchestrator: kembalikan task NEEDS_REVIEW/DONE ke kolom Revisi (bukan task baru; setara manage_task)",
    )
    .argument("<task_id>")
    .requiredOption("--feedback <text>", "Apa yang harus diperbaiki (min. 5 karakter)")
    .option("--to <alias>", "Ganti persona penanggung jawab revisi")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: { feedback: string; to?: string; json?: boolean }) =>
      friendly(async () =>
        taskManage(
          await cliService(),
          {
            action: "request_revision",
            task_id: taskId,
            feedback: opts.feedback,
            ...(opts.to ? { agent_alias: opts.to } : {}),
          },
          Boolean(opts.json),
        ),
      ),
    );

  program
    .command("assign")
    .description(
      "Orchestrator: tetapkan persona atau role penanggung jawab task (setara manage_task)",
    )
    .argument("<task_id>")
    .option("--to <alias>", "Persona penanggung jawab")
    .option("--role <role>", "Role task tanpa persona tertentu")
    .option("--unassign", "Lepas persona (task diambil berdasarkan role)")
    .option("--json", "Keluaran JSON")
    .action(
      (taskId: string, opts: { to?: string; role?: string; unassign?: boolean; json?: boolean }) =>
        friendly(async () =>
          taskManage(
            await cliService(),
            {
              action: "assign",
              task_id: taskId,
              ...(opts.unassign ? { agent_alias: null } : opts.to ? { agent_alias: opts.to } : {}),
              ...(opts.role ? { role: opts.role } : {}),
            },
            Boolean(opts.json),
          ),
        ),
    );
}

async function releaseWithManageAction(
  service: Awaited<ReturnType<typeof cliService>>,
  taskId: string,
  action: "release_stale" | "force_release",
  opts: { yes?: boolean; json?: boolean },
  ask: (question: string) => Promise<boolean>,
): Promise<void> {
  const brief = await service.callTool("session_brief", {});
  const line = brief.lines.find(
    (l) => l.kind === "worktree" && l.task_id === taskId && l.lease_expires_at !== undefined,
  );
  const expected = line?.lease_expires_at;
  if (action === "release_stale") {
    if (!line || expected === undefined || line.lease_state === "active") {
      throw new PlanningInputError(
        `Task ${taskId} tidak punya lease stale di brief (kedaluwarsa atau worktree hilang). Tidak ada yang dilepas.`,
      );
    }
  } else if (!line || expected === undefined) {
    throw new PlanningInputError(
      `Task ${taskId} tidak punya lease aktif di brief. Tidak ada yang dilepas.`,
    );
  }
  if (!opts.yes) {
    const label =
      action === "force_release"
        ? `Lease (${line.lease_state ?? "active"})`
        : `Lease stale (${line.lease_state})`;
    console.error(`${label}: ${line.text}`);
    const prompt =
      action === "force_release"
        ? `Paksa lepas lease aktif task ${taskId}? [y/N] `
        : `Lepas lease task ${taskId}? [y/N] `;
    const ok = await ask(prompt);
    if (!ok) {
      console.error("Dibatalkan; status task tidak berubah.");
      process.exitCode = 1;
      return;
    }
  }
  const body = prepare(
    ManageTaskInput,
    { action, task_id: taskId, expected_lease_expires_at: expected },
    ["action", "task_id", "expected_lease_expires_at"],
  );
  const res = await service.callTool("manage_task", body);
  if (opts.json) return console.log(JSON.stringify(res, null, 2));
  const released = res.released_lease;
  if (action === "force_release") {
    const reasons = released?.stale_reasons?.length
      ? ` (${released.stale_reasons.join(", ")})`
      : "";
    console.log(`✓ Lease aktif dilepas paksa${reasons}; task ${res.task_id}: ${res.status}.`);
    return;
  }
  console.log(
    `✓ Lease stale dilepas (${released?.stale_reasons.join(", ") ?? "?"}); task ${res.task_id}: ${res.status}.`,
  );
}

/** Orchestrator/human: release a dead-session lease (manage_task release_stale), y/N unless --yes. */
export async function releaseStale(
  service: Awaited<ReturnType<typeof cliService>>,
  taskId: string,
  opts: { yes?: boolean; json?: boolean },
  ask: (question: string) => Promise<boolean> = confirm,
): Promise<void> {
  return releaseWithManageAction(service, taskId, "release_stale", opts, ask);
}

/** Orchestrator/human: force-release an active lease (manage_task force_release), y/N unless --yes. */
export async function forceRelease(
  service: Awaited<ReturnType<typeof cliService>>,
  taskId: string,
  opts: { yes?: boolean; json?: boolean },
  ask: (question: string) => Promise<boolean> = confirm,
): Promise<void> {
  return releaseWithManageAction(service, taskId, "force_release", opts, ask);
}
