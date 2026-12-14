import { BLOCKER_CATEGORIES } from "@catenext/shared";
import type { Command } from "commander";
import {
  type RecordOptions,
  taskBlock,
  taskManage,
  taskRecord,
  taskReset,
  taskStart,
} from "../cli/handlers/fallback-index.js";
import { cliService, requireRoot } from "../cli/handlers/planning-context.js";
import {
  taskBrief,
  taskCancel,
  taskCreate,
  taskDeps,
  taskTemplates,
  taskUpdate,
} from "../cli/handlers/planning-task.js";
import { readConfig } from "../core/config.js";
import { approveWithHumanGate, collect, friendly } from "./shared.js";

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
    .description("Compile the execution packet the orchestrator sends to a subagent")
    .argument("<task_id>")
    .option(
      "--max-bytes <n>",
      "Trim graph/contract rows to fit (default 3000)",
      (v) => Number.parseInt(v, 10),
      3000,
    )
    .option("--delta", "Compact revision brief for a resumed subagent (requires revision feedback)")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { json?: boolean; maxBytes?: number; delta?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot();
        const config = await readConfig(root);
        return taskBrief(root, config, taskId, opts);
      }),
    );

  task
    .command("start")
    .description("Orchestrator: mark a ready task delegated (IN_PROGRESS) before sending its brief")
    .argument("<task_id>")
    .option("--as <alias>", "Persona the brief is sent to (default: task owner)")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { as?: string; json?: boolean }) =>
      friendly(async () => taskStart(await cliService(), taskId, opts)),
    );

  task
    .command("record")
    .description("Orchestrator: record the subagent report as a handoff (-> NEEDS_REVIEW)")
    .argument("<task_id>")
    .option("--commit <sha>", "Commit reported by the subagent (default: HEAD)")
    .option("--branch <branch>", "Branch holding the commit (default: current branch)")
    .option("--base <ref>", "Diff base for files_modified (default: files of the commit only)")
    .option("--notes <text>", "Summary for the next task (max 500 chars)")
    .option("--decision <text>", "Key decision (repeatable, max 5)", collect, [] as string[])
    .option("--file <path>", "Changed file (repeatable; defaults to git)", collect, [] as string[])
    .option(
      "--verify <text>",
      "Verify command + real output from the report, e.g. 'pnpm test: 42 passed, 0 failed'",
    )
    .option("--pr <url>", "Pull/merge request URL (requires --pr-base)")
    .option("--pr-base <branch>", "PR target branch (requires --pr)")
    .option("--handoff <file>", "Full handoff_summary JSON file, or '-' for stdin")
    .option("--json", "JSON output")
    .action((taskId: string, opts: RecordOptions) =>
      friendly(async () => taskRecord(await cliService(), taskId, opts)),
    );

  task
    .command("block")
    .description("Orchestrator: mark a delegated task BLOCKED with the subagent's ASK")
    .argument("<task_id>")
    .requiredOption("--category <category>", `One of: ${BLOCKER_CATEGORIES.join(", ")}`)
    .requiredOption("--reason <text>", "Specific reason (min 10 chars)")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { category: string; reason: string; json?: boolean }) =>
      friendly(async () => taskBlock(await cliService(), taskId, opts)),
    );

  task
    .command("reset")
    .description("Orchestrator: cancel a delegation and return the task to the queue")
    .argument("<task_id>")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { json?: boolean }) =>
      friendly(async () => taskReset(await cliService(), taskId, opts)),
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

/** Register orchestrator `revise` and `assign` commands. */
export function registerHandoffCommands(program: Command) {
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
