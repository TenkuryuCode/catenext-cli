import { type Command, Option } from "commander";
import {
  type ReviewTestScopedCliOptions,
  taskReview,
  taskReviewTestScoped,
} from "../cli/handlers/fallback-index.js";
import { cliService } from "../cli/handlers/planning-context.js";
import { TEST_SCOPED_DEFAULT_TIMEOUT_S } from "../review/test-scoped.js";
import { approveWithHumanGate, friendly, parseIntRange } from "./shared.js";

/** Register `review` subcommands. */
export function registerReviewCommands(program: Command) {
  const review = program
    .command("review")
    .description("Antrean dan keputusan review PR lokal; tidak memeriksa status merge");

  review
    .command("approve")
    .description(
      "Catat persetujuan akhir lokal (NEEDS_REVIEW menjadi DONE); langsung dijalankan dengan --if-snapshot; tidak memverifikasi merge PR",
    )
    .argument("<task_id>")
    .requiredOption(
      "--if-snapshot <sha256>",
      "approval_snapshot dari kartu catenext brief; ditolak bila task sudah berubah",
    )
    .option("-y, --yes", "No-op; persetujuan langsung dijalankan tanpa prompt")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: { json?: boolean; ifSnapshot: string; yes?: boolean }) =>
      friendly(async () => approveWithHumanGate(await cliService(), "approve", taskId, opts)),
    );

  review
    .command("list")
    .option("-n, --limit <n>", "Jumlah maksimal", Number, 10)
    .option("--json")
    .action((opts: { limit: number; json?: boolean }) =>
      friendly(async () =>
        taskReview(await cliService(), { action: "list", limit: opts.limit }, Boolean(opts.json)),
      ),
    );

  review
    .command("claim")
    .argument("<task_id>")
    .option("--as <alias>", "Persona reviewer")
    .option("--sha <sha>", "Pastikan head SHA handoff masih cocok")
    .option("--include-context", "Sertakan review_context_pack terikat batas byte")
    .option("--compact", "Ringkas konteks dan catatan review")
    .option("--json")
    .action(
      (
        taskId: string,
        opts: {
          as?: string;
          sha?: string;
          includeContext?: boolean;
          compact?: boolean;
          json?: boolean;
        },
      ) =>
        friendly(async () =>
          taskReview(
            await cliService(),
            {
              action: "claim",
              task_id: taskId,
              agent_alias: opts.as,
              ...(opts.sha !== undefined ? { head_sha: opts.sha } : {}),
              ...(opts.includeContext !== undefined
                ? { include_context: opts.includeContext }
                : {}),
              ...(opts.compact !== undefined ? { compact: opts.compact } : {}),
            },
            Boolean(opts.json),
          ),
        ),
    );

  review
    .command("refresh")
    .description("Baca informasi PR yang tercatat lokal; tidak meminta status dari host Git")
    .argument("<task_id>")
    .option("--sha <sha>", "Pastikan head SHA handoff masih cocok")
    .option("--include-context", "Sertakan review_context_pack terikat batas byte")
    .option("--compact", "Ringkas konteks dan catatan review")
    .option("--json")
    .action(
      (
        taskId: string,
        opts: {
          sha?: string;
          includeContext?: boolean;
          compact?: boolean;
          json?: boolean;
        },
      ) =>
        friendly(async () =>
          taskReview(
            await cliService(),
            {
              action: "refresh",
              task_id: taskId,
              ...(opts.sha !== undefined ? { head_sha: opts.sha } : {}),
              ...(opts.includeContext !== undefined
                ? { include_context: opts.includeContext }
                : {}),
              ...(opts.compact !== undefined ? { compact: opts.compact } : {}),
            },
            Boolean(opts.json),
          ),
        ),
    );

  review
    .command("submit")
    .description("Catat rekomendasi reviewer lokal atau minta revisi; bukan persetujuan akhir")
    .argument("<task_id>")
    .requiredOption("--lease <id>")
    .requiredOption("--sha <sha>")
    .addOption(
      new Option("--decision <approve|request_changes>")
        .choices(["approve", "request_changes"])
        .makeOptionMandatory(),
    )
    .requiredOption("--feedback <text>")
    .option("--json")
    .action(
      (
        taskId: string,
        opts: {
          lease: string;
          sha: string;
          decision: string;
          feedback: string;
          json?: boolean;
        },
      ) =>
        friendly(async () =>
          taskReview(
            await cliService(),
            {
              action: "submit",
              task_id: taskId,
              lease_id: opts.lease,
              head_sha: opts.sha,
              decision: opts.decision,
              feedback: opts.feedback,
            },
            Boolean(opts.json),
          ),
        ),
    );

  review
    .command("test-scoped")
    .description(
      "Orchestrator: jalankan test terarah di SHA handoff pada worktree bersih dan cetak kartu approval",
    )
    .argument("<task_id>")
    .option("--sha <sha>", "Pastikan SHA handoff masih cocok")
    .option("--base <branch>", "Base branch pembanding diff")
    .option("--cmd <argv...>", "Timpa perintah test_scoped (argv)")
    .option("--no-setup", "Lewati instalasi dependensi di worktree bersih")
    .option(
      "--timeout <detik>",
      `Batas waktu eksekusi test dalam detik (default: ${TEST_SCOPED_DEFAULT_TIMEOUT_S})`,
      parseIntRange("--timeout", 1, 3600),
    )
    .option("--keep", "Pertahankan worktree sementara untuk inspeksi")
    .option("--json", "Keluaran JSON")
    .action((taskId: string, opts: ReviewTestScopedCliOptions) =>
      friendly(async () => {
        await taskReviewTestScoped(await cliService(), taskId, opts);
      }),
    );
}
