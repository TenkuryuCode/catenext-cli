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
  const task = program.command("task").description("Propose and manage task plans (DRAFT)");
  task
    .command("templates")
    .description("List built-in task templates")
    .option("--json", "JSON output")
    .action((opts: { json?: boolean }) => friendly(async () => taskTemplates(Boolean(opts.json))));

  task
    .command("create")
    .description(
      "Create tasks from JSON file (--file / '-' stdin), --template <name>, or inline (--title & --prompt)",
    )
    .requiredOption("--epic <id>", "Target epic_id (see `catenext epic list`)")
    .option("-f, --file <path>", "JSON plan file, or '-' for stdin")
    .option(
      "-t, --template <name>",
      "Create DRAFT task from template (migration, crud-endpoint, permission, page-component)",
    )
    .option("--title <text>", "Task title (inline or template override)")
    .option("--prompt <text>", "Task instruction (inline or template override)")
    .option("--ref <ref>", "Local task ref for inline/template (default: t1 / template id)")
    .option("--persona <alias>", "Owner persona alias (inline/template)")
    .option("--role <role>", "Task role (inline/template)")
    .option("--repo <name>", "Target repo (inline/template)")
    .option("--depends-on <ids...>", "Dependency UUIDs (inline/template)")
    .option("--requires-approval", "Require approval (inline/template)")
    .option("--json", "JSON output")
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
    .description("Update task fields (title, prompt, persona, role, repo, or clear stale)")
    .argument("<task_id>")
    .option("--title <text>", "New title")
    .option("--prompt <text>", "New instruction")
    .option("--persona <alias>", "New persona alias")
    .option("--role <role>", "New role")
    .option("--repo <name>", "New target repo")
    .option("--clear-stale", "Clear stale flag (is_stale=false)")
    .option("--scope-files <paths...>", "Replace scope_files list (max 20 paths)")
    .option("--clear-scope-files", "Clear scope_files (incompatible with --scope-files)")
    .option("--verify <cmd>", "Replace verify_command (1-300 chars)")
    .option("--clear-verify", "Clear verify_command (incompatible with --verify)")
    .option("--doc-refs <refs...>", "Replace doc_refs list (max 10 refs)")
    .option("--clear-doc-refs", "Clear doc_refs (incompatible with --doc-refs)")
    .option("--json", "JSON output")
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
    .description("Cancel (delete) an unlocked task with no dependents")
    .argument("<task_id>")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { json?: boolean }) =>
      friendly(async () => taskCancel(await cliService(), taskId, opts)),
    );

  task
    .command("deps")
    .description("Replace task dependency UUIDs (validates existence & DAG cycles)")
    .argument("<task_id>")
    .argument("[dep_ids...]", "New dependency UUIDs (omit to clear all)")
    .option("--json", "JSON output")
    .action((taskId: string, depIds: string[], opts: { json?: boolean }) =>
      friendly(async () => taskDeps(await cliService(), taskId, depIds, opts)),
    );

  task
    .command("approve")
    .description("Approve local task plan (DRAFT -> TODO); executes directly with --if-snapshot")
    .argument("<task_id>")
    .requiredOption(
      "--if-snapshot <sha256>",
      "approval_snapshot from catenext brief; rejected if task changed",
    )
    .option("-y, --yes", "No-op; executes without prompt")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { json?: boolean; ifSnapshot: string; yes?: boolean }) =>
      friendly(async () => approveWithHumanGate(await cliService(), "approve_plan", taskId, opts)),
    );

  task
    .command("brief")
    .description("Generate copy-ready delegation brief for a task (goal, scope, graph, verify)")
    .argument("<task_id>")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot(true);
        const config = await readConfig(root);
        return taskBrief(root, config, taskId, opts);
      }),
    );

  program
    .command("unblock")
    .description("Reopen a BLOCKED task after blocker is resolved")
    .argument("<task_id>")
    .option("--json", "JSON output")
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
    .description("List ready tasks for this repo (equivalent to get_ready_tasks)")
    .option("-n, --limit <n>", "Max results", (v) => Number.parseInt(v, 10), 10)
    .option("--as <alias>", "Act as persona: only its tasks (e.g. be)")
    .option("--lease <id>", "Renew active worktree lease")
    .option("--json", "JSON output")
    .action((opts: { limit: number; as?: string; json?: boolean; lease?: string }) =>
      friendly(async () => taskNext(await cliService(), opts)),
    );

  program
    .command("claim")
    .description("Lock task and print instructions + dependency handoffs (claim_task)")
    .argument("<task_id>")
    .option("--as <alias>", "Act as persona; rejects tasks owned by another persona")
    .addOption(
      new Option("--isolation <mode>", "Override project isolation mode for this claim").choices([
        ...ISOLATION_MODES,
      ]),
    )
    .option("--worktree", "Task mode: reserve checkout branch and session lease")
    .option(
      "--create-worktree",
      "Task mode: create per-task checkout; epic mode: managed automatically",
    )
    .option("--branch <branch>", "New branch for --create-worktree (default: catenext/<task_id>)")
    .option("--path <path>", "New checkout path for --create-worktree (relative to main root)")
    .option("--base <branch>", "Base branch for --worktree or --create-worktree")
    .option("--json", "JSON output")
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
    .description("Complete task with structured handoff (complete_handoff)")
    .argument("<task_id>")
    .option("--notes <text>", "Summary for next agent (max 500 chars)")
    .option("--decision <text>", "Key decision (repeatable, max 5)", collect, [] as string[])
    .option("--file <path>", "Changed file (repeatable; defaults to git)", collect, [] as string[])
    .option(
      "--verify <cmd>",
      "Verify command + real test output, e.g. 'pnpm test: 42 passed, 0 failed' (default: latest passing `catenext run` on the same code)",
    )
    .option("--pr <url>", "Pull/merge request URL (optional, requires --base)")
    .option("--base <branch>", "PR target branch (optional, requires --pr)")
    .option("--lease <id>", "Worktree lease from claim")
    .option("--handoff <file>", "Full handoff_summary JSON file, or '-' for stdin")
    .option("--json", "JSON output")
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
    .description("Release lock and mark task BLOCKED (report_blocker)")
    .argument("<task_id>")
    .requiredOption("--category <category>", `One of: ${BLOCKER_CATEGORIES.join(", ")}`)
    .requiredOption("--reason <text>", "Specific reason (min 10 chars)")
    .option("--lease <id>", "Worktree lease from claim")
    .option("--json", "JSON output")
    .action(
      (
        taskId: string,
        opts: { category: string; reason: string; json?: boolean; lease?: string },
      ) => friendly(async () => taskBlock(await cliService(), taskId, opts)),
    );

  program
    .command("release")
    .description("Release task for another session (--stale: dead lease; --force: active lease)")
    .argument("<task_id>")
    .option("--lease <id>", "Worktree lease from claim")
    .option(
      "--stale",
      "Release expired lease / missing worktree without token (human/orchestrator)",
    )
    .option("--force", "Force-release active lease without token (human/orchestrator)")
    .option("--yes", "Skip y/N prompt (only with --stale or --force)")
    .option("--json", "JSON output (only with --stale or --force)")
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
    .description("Orchestrator: return NEEDS_REVIEW/DONE task to Revision (manage_task)")
    .argument("<task_id>")
    .requiredOption("--feedback <text>", "What needs fixing (min 5 chars)")
    .option("--to <alias>", "Reassign revision to persona")
    .option("--json", "JSON output")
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
    .description("Orchestrator: assign persona or role to task (manage_task)")
    .argument("<task_id>")
    .option("--to <alias>", "Owner persona")
    .option("--role <role>", "Task role without specific persona")
    .option("--unassign", "Unassign persona (claimed by role)")
    .option("--json", "JSON output")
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
