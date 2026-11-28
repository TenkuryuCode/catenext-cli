import type { Command } from "commander";
import { LocalServiceError } from "../local-service.js";
import {
  cliService,
  epicArchive,
  epicCreate,
  epicList,
  epicRestore,
  epicSummary,
  epicTemplates,
  epicUpdate,
} from "../planning.js";
import { createStyler, renderTable, type Styler, statusBadge } from "../ui/index.js";
import { confirm, friendly } from "./shared.js";

type EpicRunPreviewShape = {
  plan: {
    epic_id: string;
    repo: string;
    base: string;
    base_sha: string;
    check: string;
    tasks: Array<{ id: string; persona: string; scope: string[]; check: string }>;
  };
  snapshot: string;
  integration_branch: string;
  max_worktrees: number;
  max_revisions_per_task: number;
};

type EpicRunViewShape = {
  status: string;
  snapshot: string;
  integration_branch: string;
  eligible: string[];
  paused_reason?: string | null;
  last_error?: string | null;
  plan: {
    epic_id: string;
    repo: string;
    base: string;
    check: string;
  };
  tasks: Array<{
    id: string;
    status: string | null;
    revision: number | null;
    branch: string;
    head: string | null;
  }>;
};

function isPreviewResult(result: unknown): result is EpicRunPreviewShape {
  return (
    typeof result === "object" &&
    result !== null &&
    "max_worktrees" in result &&
    "plan" in result &&
    "snapshot" in result
  );
}

function isRunViewResult(result: unknown): result is EpicRunViewShape {
  return (
    typeof result === "object" &&
    result !== null &&
    "status" in result &&
    "tasks" in result &&
    "plan" in result
  );
}

/** Format `catenext epic run` output for terminal display. */
export function formatEpicRunOutput(result: unknown, opts: { styler?: Styler } = {}): string {
  const styler = opts.styler ?? createStyler();
  if (isPreviewResult(result)) {
    const lines = [
      styler.bold("Epic run preview"),
      `  epic:     ${result.plan.epic_id}`,
      `  base:     ${result.plan.base} (${styler.dim(result.plan.base_sha.slice(0, 7))})`,
      `  branch:   ${result.integration_branch}`,
      `  check:    ${result.plan.check}`,
      `  limits:   max_worktrees=${result.max_worktrees}, max_revisions=${result.max_revisions_per_task}`,
      `  snapshot: ${styler.cyan(result.snapshot)}`,
    ];
    if (result.plan.tasks.length > 0) {
      lines.push("");
      lines.push(
        renderTable(
          [
            { key: "id", label: "TASK" },
            { key: "persona", label: "PERSONA" },
            { key: "scope", label: "SCOPE", maxWidth: 40 },
            { key: "check", label: "CHECK", maxWidth: 36 },
          ],
          result.plan.tasks.map((t) => ({
            id: t.id.slice(0, 8),
            persona: `@${t.persona}`,
            scope: t.scope.join(", "),
            check: t.check,
          })),
          { styler },
        ),
      );
    }
    return lines.join("\n");
  }

  if (isRunViewResult(result)) {
    const eligible = result.eligible.length
      ? result.eligible.map((id) => id.slice(0, 8)).join(", ")
      : styler.dim("(none)");
    const lines = [
      `${styler.bold("Epic run")}  ${statusBadge(result.status, styler)}`,
      `  epic:     ${result.plan.epic_id}`,
      `  base:     ${result.plan.base}`,
      `  branch:   ${result.integration_branch}`,
      `  eligible: ${eligible}`,
      `  snapshot: ${styler.dim(result.snapshot.slice(0, 12))}`,
    ];
    if (result.paused_reason) {
      lines.push(`  paused:   ${styler.yellow(result.paused_reason)}`);
    }
    if (result.last_error) {
      lines.push(`  error:    ${styler.red(result.last_error)}`);
    }
    if (result.tasks.length > 0) {
      lines.push("");
      lines.push(
        renderTable(
          [
            { key: "status", label: "STATUS" },
            { key: "id", label: "TASK" },
            { key: "rev", label: "REV", align: "right" },
            { key: "branch", label: "BRANCH" },
            { key: "head", label: "HEAD" },
          ],
          result.tasks.map((t) => ({
            status: statusBadge(t.status ?? "UNKNOWN", styler),
            id: t.id.slice(0, 8),
            rev: t.revision ?? "-",
            branch: t.branch,
            head: t.head ? t.head.slice(0, 7) : "-",
          })),
          { styler },
        ),
      );
    }
    return lines.join("\n");
  }

  return JSON.stringify(result, null, 2);
}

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
    .command("summary <id>")
    .option("--refresh")
    .option("--overview <text>")
    .option("--expected-version <n>")
    .option("--json")
    .action((id, opts) => friendly(async () => epicSummary(await cliService(), id, opts)));

  epic
    .command("archive <id>")
    .option("--dry-run")
    .option("--json")
    .action((id, opts) => friendly(async () => epicArchive(await cliService(), id, opts)));

  epic
    .command("restore <id>")
    .option("--json")
    .action((id, opts) => friendly(async () => epicRestore(await cliService(), id, opts)));
}
