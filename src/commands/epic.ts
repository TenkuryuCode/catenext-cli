import { type Command, InvalidArgumentError } from "commander";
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
import { friendly } from "./shared.js";

/** Register `epic` subcommands. */
export function registerEpicCommands(program: Command) {
  const epic = program.command("epic").description("Manage project epics");
  epic
    .command("list")
    .description("List epics with task counts by status")
    .option("--include-archived")
    .option("--json", "JSON output")
    .action((opts: { json?: boolean; includeArchived?: boolean }) =>
      friendly(async () => epicList(await cliService(), Boolean(opts.json), opts)),
    );

  epic
    .command("templates")
    .description("List built-in epic templates")
    .option("--json", "JSON output")
    .action((opts: { json?: boolean }) => friendly(async () => epicTemplates(Boolean(opts.json))));

  epic
    .command("create")
    .description("Create an epic (optionally from --template)")
    .argument("[title]", 'Epic title, e.g. "Login feature" (required without --template)')
    .option("-d, --description <text>", "Description / done criteria")
    .option(
      "-t, --template <id>",
      "Create epic + draft tasks from template (e.g. fitur-login, crud-api)",
    )
    .option("--json", "JSON output")
    .action(
      (
        title: string | undefined,
        opts: { description?: string; template?: string; json?: boolean },
      ) => friendly(async () => epicCreate(await cliService(), title, opts)),
    );

  epic
    .command("update")
    .description("Update epic title or description")
    .argument("<epic_id>", "Epic ID to update")
    .option("--title <text>", "New title")
    .option("-d, --description <text>", "New description")
    .option("--json", "JSON output")
    .action((epicId: string, opts: { title?: string; description?: string; json?: boolean }) =>
      friendly(async () => epicUpdate(await cliService(), epicId, opts)),
    );

  epic
    .command("delete")
    .description("Delete an empty epic with no run history")
    .argument("<epic_id>", "Epic ID to delete")
    .option("--json", "JSON output")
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
    .description("Archive one epic or all DONE epics (--done)")
    .option("--done", "Archive all 100% DONE epics (keeping latest N)")
    .option("--keep <n>", "Number of latest DONE epics to keep", (value: string) => {
      if (!/^\d+$/.test(value.trim())) {
        throw new InvalidArgumentError("--keep harus bilangan bulat >= 0");
      }
      return Number.parseInt(value.trim(), 10);
    })
    .option("--dry-run", "Preview without writing to DB")
    .option("--json", "JSON output")
    .option("--pretty", "Pretty-print JSON")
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
