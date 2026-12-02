import { type Command, InvalidArgumentError } from "commander";
import { type TaskLogOptions, taskLog } from "../cli/handlers/fallback-index.js";
import { boardShow } from "../cli/handlers/planning-board.js";
import { cliService, requireRoot } from "../cli/handlers/planning-context.js";
import { readConfig } from "../core/config.js";
import { runWatch } from "../watch/index.js";
import { friendly } from "./shared.js";

/** Register `board`, `log`, `brief`, and `watch` commands. */
export function registerInspectCommands(program: Command) {
  const collect = (v: string, p: string[]) => [...p, v];
  program
    .command("board")
    .option("--include-archived")
    .option("--all", "Sertakan epic yang sudah 100% DONE")
    .option("--verbose", "Tampilkan payload/teks lengkap (non-compact)")
    .description(
      "Orchestrator: papan proyek lintas repo (status berwarna, filter, --watch, langkah berikut)",
    )
    .option("--epic <id>", "Batasi ke satu epic")
    .option("--task <id>", "Batasi ke satu task")
    .option(
      "--status <status>",
      "Filter status, boleh diulang atau dipisah koma (mis. todo,needs_review)",
      collect,
      [] as string[],
    )
    .option(
      "--persona <alias>",
      "Filter persona (be atau @be), boleh diulang atau dipisah koma",
      collect,
      [] as string[],
    )
    .option(
      "--repo <name>",
      "Filter repo target, boleh diulang atau dipisah koma",
      collect,
      [] as string[],
    )
    .option("--watch", "Gambar ulang board berkala sampai Ctrl+C (--json: satu JSON per baris)")
    .option(
      "--interval <ms>",
      "Interval --watch dalam milidetik (default: 2000, minimal 250)",
      (value: string) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 250) {
          throw new InvalidArgumentError("--interval minimal 250 ms");
        }
        return Math.floor(n);
      },
    )
    .option("--no-color", "Matikan warna ANSI (NO_COLOR dan non-TTY juga mematikan warna)")
    .option("--json", "Keluaran JSON (ringkas satu baris)")
    .option("--pretty", "Format JSON dengan indentasi (bersama --json)")
    .addHelpText(
      "after",
      `
Warna status: DRAFT redup, TODO biru, IN_PROGRESS cyan, NEEDS_REVIEW kuning,
REVISION_REQUESTED magenta, BLOCKED merah, DONE hijau. Warna mati otomatis untuk
--json, NO_COLOR, FORCE_COLOR=0, TERM=dumb, atau keluaran non-TTY.

Filter --persona/--repo hanya menyaring daftar task; bentuk --json tetap sama.
Baris "Langkah berikut" menyarankan aksi berikut (persetujuan, delegasi, blocker, arsip).

Contoh:
  catenext board --status todo,needs_review
  catenext board --persona be --repo api
  catenext board --watch --interval 5000`,
    )
    .action(
      (opts: {
        epic?: string;
        task?: string;
        status: string[];
        persona: string[];
        repo: string[];
        includeArchived?: boolean;
        all?: boolean;
        verbose?: boolean;
        json?: boolean;
        pretty?: boolean;
        watch?: boolean;
        interval?: number;
        color?: boolean;
      }) => friendly(async () => boardShow(await cliService(), opts)),
    );

  program
    .command("log")
    .description("Tampilkan riwayat audit event task lokal")
    .argument("[task_id]", "Filter berdasarkan ID task (opsional)")
    .option("-n, --limit <n>", "Jumlah maksimal event", Number, 20)
    .option("--event <type>", "Filter jenis event (cocok persis)")
    .option("--actor <actor>", "Filter pelaku (cocok persis)")
    .option(
      "--since <iso-or-relative>",
      "Sejak timestamp ISO dengan zona waktu atau durasi (24h, 7d, 30m)",
    )
    .option("--format <table|json|csv>", "Format keluaran (default: table)")
    .option("--json", "Keluaran JSON (alias --format json)")
    .action((taskId: string | undefined, opts: TaskLogOptions) =>
      friendly(async () => taskLog(await cliService(), taskId, opts)),
    );

  program
    .command("brief")
    .description("Orchestrator: ringkasan sesi hemat token (ready/blocked/next ask)")
    .option("--verbose", "Teks blocker lebih panjang")
    .option(
      "--test-scoped",
      "Jalankan test_scoped di SHA handoff untuk kartu NEEDS_REVIEW dan cetak kartu approval",
    )
    .option("--no-setup", "Lewati instalasi dependensi saat --test-scoped")
    .option("--json", "Keluaran JSON (ringkas satu baris)")
    .option("--pretty", "Format JSON dengan indentasi (bersama --json)")
    .action(
      (opts: {
        verbose?: boolean;
        testScoped?: boolean;
        setup?: boolean;
        json?: boolean;
        pretty?: boolean;
      }) =>
        friendly(async () => {
          const service = await cliService();
          const res = await service.callTool("session_brief", {
            verbose: Boolean(opts.verbose),
          });
          if (opts.testScoped) {
            const reviewTargets = res.pending_approvals.filter((c) => c.status === "NEEDS_REVIEW");
            const selected = opts.verbose ? reviewTargets : reviewTargets.slice(0, 1);
            const reports = [];
            for (const card of selected) {
              reports.push(
                await service.reviewTestScoped(card.task_id, {
                  ...(opts.setup !== undefined ? { setup: opts.setup } : {}),
                }),
              );
            }
            if (reports.some((r) => !r.result.test.ok)) process.exitCode = 1;
            if (opts.json) {
              const payload = { ...res, test_scoped_cards: reports };
              return console.log(
                opts.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload),
              );
            }
            console.log(
              `ready=${res.ready_count} blocked=${res.blocked_count} draft=${res.draft_count}`,
            );
            for (const line of res.lines) console.log(`[${line.kind}] ${line.text}`);
            for (const report of reports) {
              console.log("");
              console.log(report.approval_card.join("\n"));
            }
            return;
          }
          if (opts.json) {
            return console.log(opts.pretty ? JSON.stringify(res, null, 2) : JSON.stringify(res));
          }
          console.log(
            `ready=${res.ready_count} blocked=${res.blocked_count} draft=${res.draft_count}`,
          );
          for (const line of res.lines) console.log(`[${line.kind}] ${line.text}`);
        }),
    );

  program
    .command("watch")
    .description(
      "Monitor board, lease/worktree, persetujuan manusia, dan task_events (read-only, polling)",
    )
    .option(
      "--interval <ms>",
      "Interval polling dalam milidetik (default: 2000)",
      (value: string) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 250) {
          throw new InvalidArgumentError("--interval minimal 250 ms");
        }
        return Math.floor(n);
      },
      2000,
    )
    .option("--once", "Cetak satu snapshot lalu keluar")
    .option("--epic <id>", "Filter board/lease/approval/event untuk epic ini")
    .option("--json", "Keluaran JSON")
    .action((opts: { interval: number; once?: boolean; epic?: string; json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot(true);
        const config = await readConfig(root);
        await runWatch({
          root,
          config,
          intervalMs: opts.interval,
          once: Boolean(opts.once),
          epic: opts.epic,
          json: Boolean(opts.json),
        });
      }),
    );
}
