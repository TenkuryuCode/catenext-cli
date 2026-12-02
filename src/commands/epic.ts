import { type Command, InvalidArgumentError } from "commander";
import { formatEpicRunOutput } from "../cli/handlers/epic-run-format.js";
import { cliService, PlanningInputError } from "../cli/handlers/planning-context.js";
import {
  epicArchive,
  epicArchiveDone,
  epicCreate,
  epicDelete,
  epicList,
  epicRestore,
  epicSummary,
  epicTemplates,
  epicUpdate,
} from "../cli/handlers/planning-epic.js";
import { LocalServiceError } from "../service/index.js";
import { confirm, friendly } from "./shared.js";

export { formatEpicRunOutput };

/** Register `epic` and its `run` subcommands. */
export function registerEpicCommands(program: Command) {
  const epic = program.command("epic").description("Kelola epic proyek ini dari terminal");
  const epicRun = epic
    .command("run")
    .description("Bounded local run; needs a human or trusted host to drive each step");
  const runOutput = (result: unknown, asJson?: boolean) =>
    console.log(asJson ? JSON.stringify(result, null, 2) : formatEpicRunOutput(result));

  for (const action of ["preview", "start"] as const) {
    const cmd = epicRun
      .command(action)
      .argument("<epic_id>")
      .requiredOption("--base <local-branch>")
      .requiredOption(
        "--check <command>",
        "Trusted host's final verification command (not executed by Catenext)",
      )
      .option("--json", "Keluaran JSON");
    if (action === "start")
      cmd.requiredOption("--if-snapshot <sha256>", "Digest from exact preview shown to human");
    cmd.action(
      (id: string, opts: { base: string; check: string; ifSnapshot: string; json?: boolean }) =>
        friendly(async () => {
          const service = await cliService();
          const { base, check } = opts;
          const preview = await service.epicRun(id, { action: "preview", base, check });
          if (action === "preview") return runOutput(preview, opts.json);
          if (!("max_worktrees" in preview) || preview.snapshot !== opts.ifSnapshot) {
            throw new LocalServiceError(
              "stale_approval",
              "Plan changed since preview; inspect it and ask for new confirmation.",
            );
          }
          console.error(
            opts.json ? JSON.stringify(preview, null, 2) : formatEpicRunOutput(preview),
          );
          if (!(await confirm(`Authorize this exact local run (${opts.ifSnapshot})? [y/N] `))) {
            throw new LocalServiceError(
              "human_approval_required",
              "Start requires interactive human confirmation; no non-interactive override.",
            );
          }
          runOutput(
            await service.epicRun(id, { action: "start", base, check, snapshot: opts.ifSnapshot }),
            opts.json,
          );
        }),
    );
  }

  for (const action of ["resume", "close"] as const) {
    epicRun
      .command(action)
      .argument("<epic_id>")
      .option("--json", "Keluaran JSON")
      .description(
        action === "resume"
          ? "Reconcile local progress and show eligible steps; does not dispatch workers"
          : "End run governance; preserve tasks, branches and journal",
      )
      .action((id: string, opts: { json?: boolean }) =>
        friendly(async () =>
          runOutput(await (await cliService()).epicRun(id, { action }), opts.json),
        ),
      );
  }

  epicRun
    .command("pause")
    .argument("<epic_id>")
    .requiredOption("--reason <text>")
    .option("--json", "Keluaran JSON")
    .action((id: string, { reason, json }: { reason: string; json?: boolean }) =>
      friendly(async () =>
        runOutput(await (await cliService()).epicRun(id, { action: "pause", reason }), json),
      ),
    );

  epicRun
    .command("review")
    .argument("<epic_id>")
    .requiredOption("--task <uuid>")
    .requiredOption("--head <sha>")
    .requiredOption("--reviewer <alias>")
    .requiredOption("--decision <accept|request_changes>")
    .requiredOption("--feedback <text>")
    .option("--json", "Keluaran JSON")
    .description("Record trusted host's delegated review result; not human approval")
    .action(
      (
        id: string,
        opts: {
          task: string;
          head: string;
          reviewer: string;
          decision: "accept" | "request_changes";
          feedback: string;
          json?: boolean;
        },
      ) =>
        friendly(async () => {
          const { json, ...reviewOpts } = opts;
          runOutput(
            await (await cliService()).epicRun(id, { action: "review", ...reviewOpts }),
            json,
          );
        }),
    );

  epicRun
    .command("verify")
    .argument("<epic_id>")
    .requiredOption("--head <sha>")
    .requiredOption("--path <absolute-checkout>")
    .requiredOption("--attempt <uuid>")
    .requiredOption("--result <pass|fail>")
    .option("--json", "Keluaran JSON")
    .description("Record trusted host's observed final check result at exact Git HEAD")
    .action(
      (
        id: string,
        opts: {
          head: string;
          path: string;
          attempt: string;
          result: "pass" | "fail";
          json?: boolean;
        },
      ) =>
        friendly(async () => {
          const { json, ...verifyOpts } = opts;
          runOutput(
            await (await cliService()).epicRun(id, { action: "verify", ...verifyOpts }),
            json,
          );
        }),
    );

  epic
    .command("list")
    .description("Daftar epic beserta jumlah task per status")
    .option("--include-archived")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean; includeArchived?: boolean }) =>
      friendly(async () => epicList(await cliService(), Boolean(opts.json), opts)),
    );

  epic
    .command("templates")
    .description("Daftar template epic bawaan")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean }) => friendly(async () => epicTemplates(Boolean(opts.json))));

  epic
    .command("create")
    .description("Buat epic baru (opsional dari --template)")
    .argument("[title]", 'Judul epic, mis. "Fitur login" (wajib tanpa --template)')
    .option("-d, --description <text>", "Deskripsi / kriteria selesai")
    .option(
      "-t, --template <id>",
      "Buat epic + draft task dari template (mis. fitur-login, crud-api)",
    )
    .option("--json", "Keluaran JSON")
    .action(
      (
        title: string | undefined,
        opts: { description?: string; template?: string; json?: boolean },
      ) => friendly(async () => epicCreate(await cliService(), title, opts)),
    );

  epic
    .command("update")
    .description("Perbarui judul atau deskripsi epic")
    .argument("<epic_id>", "ID epic yang ingin diperbarui")
    .option("--title <text>", "Judul baru")
    .option("-d, --description <text>", "Deskripsi baru")
    .option("--json", "Keluaran JSON")
    .action((epicId: string, opts: { title?: string; description?: string; json?: boolean }) =>
      friendly(async () => epicUpdate(await cliService(), epicId, opts)),
    );

  epic
    .command("delete")
    .description("Hapus epic kosong tanpa riwayat epic run")
    .argument("<epic_id>", "ID epic yang ingin dihapus")
    .option("--json", "Keluaran JSON")
    .action((epicId: string, opts: { json?: boolean }) =>
      friendly(async () => epicDelete(await cliService(), epicId, opts)),
    );

  epic
    .command("summary <id>")
    .option("--refresh")
    .option("--overview <text>")
    .option("--expected-version <n>")
    .option("--json")
    .action((id, opts) => friendly(async () => epicSummary(await cliService(), id, opts)));

  epic
    .command("archive [id]")
    .description("Arsipkan satu epic atau semua epic DONE (--done)")
    .option("--done", "Arsipkan semua epic yang sudah 100% DONE (menyisakan N terbaru)")
    .option("--keep <n>", "Jumlah epic DONE terbaru yang tetap disimpan", (value: string) => {
      if (!/^\d+$/.test(value.trim())) {
        throw new InvalidArgumentError("--keep harus bilangan bulat >= 0");
      }
      return Number.parseInt(value.trim(), 10);
    })
    .option("--dry-run", "Pratinjau tanpa menulis ke database")
    .option("--json", "Keluaran JSON")
    .option("--pretty", "Format JSON dengan indentasi")
    .action(
      (
        id: string | undefined,
        opts: { done?: boolean; keep?: number; dryRun?: boolean; json?: boolean; pretty?: boolean },
      ) =>
        friendly(async () => {
          if (opts.done) {
            if (id) {
              throw new PlanningInputError("Jangan gabungkan <id> dengan --done.");
            }
            return epicArchiveDone(await cliService(), {
              keep: opts.keep,
              dryRun: opts.dryRun,
              json: opts.json,
              pretty: opts.pretty,
            });
          }
          if (!id) {
            throw new PlanningInputError("Berikan <id> epic atau gunakan --done.");
          }
          return epicArchive(await cliService(), id, opts);
        }),
    );

  epic
    .command("restore <id>")
    .option("--json")
    .action((id, opts) => friendly(async () => epicRestore(await cliService(), id, opts)));
}
