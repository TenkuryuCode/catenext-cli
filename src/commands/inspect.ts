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
    .option("--all", "Include 100% DONE epics")
    .option("--verbose", "Show full payload/text (non-compact)")
    .description("Orchestrator: cross-repo project board (status, filters, --watch, next steps)")
    .option("--epic <id>", "Filter to one epic")
    .option("--task <id>", "Filter to one task")
    .option(
      "--status <status>",
      "Filter status, repeatable or comma-separated (e.g. todo,needs_review)",
      collect,
      [] as string[],
    )
    .option(
      "--persona <alias>",
      "Filter persona (be or @be), repeatable or comma-separated",
      collect,
      [] as string[],
    )
    .option(
      "--repo <name>",
      "Filter target repo, repeatable or comma-separated",
      collect,
      [] as string[],
    )
    .option("--watch", "Redraw board periodically until Ctrl+C (--json: one JSON per line)")
    .option(
      "--interval <ms>",
      "Watch interval in ms (default: 2000, min: 250)",
      (value: string) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 250) {
          throw new InvalidArgumentError("--interval minimal 250 ms");
        }
        return Math.floor(n);
      },
    )
    .option("--no-color", "Disable ANSI colors (NO_COLOR and non-TTY also disable color)")
    .option("--json", "Compact single-line JSON output")
    .option("--pretty", "Pretty-print JSON (with --json)")
    .addHelpText(
      "after",
      `
Status colors: DRAFT dim, TODO blue, IN_PROGRESS cyan, NEEDS_REVIEW yellow,
REVISION_REQUESTED magenta, BLOCKED red, DONE green. Disabled automatically for
--json, NO_COLOR, FORCE_COLOR=0, TERM=dumb, or non-TTY output.

--persona/--repo only filter the task list; --json shape stays identical.
The "Langkah berikut" line suggests upcoming actions (approval, delegation, blockers, archive).

Examples:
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
    .description("Show local task audit event log")
    .argument("[task_id]", "Filter by task ID (optional)")
    .option("-n, --limit <n>", "Max events", Number, 20)
    .option("--event <type>", "Filter event type (exact match)")
    .option("--actor <actor>", "Filter actor (exact match)")
    .option(
      "--since <iso-or-relative>",
      "Since ISO timestamp with timezone or duration (24h, 7d, 30m)",
    )
    .option("--format <table|json|csv>", "Output format (default: table)")
    .option("--json", "JSON output (alias for --format json)")
    .action((taskId: string | undefined, opts: TaskLogOptions) =>
      friendly(async () => taskLog(await cliService(), taskId, opts)),
    );

  program
    .command("brief")
    .description("Orchestrator: token-efficient session summary (ready/blocked/next ask)")
    .option("--verbose", "Longer blocker text")
    .option(
      "--test-scoped",
      "Run test_scoped at handoff SHA for NEEDS_REVIEW cards and print approval card",
    )
    .option("--no-setup", "Skip dependency install during --test-scoped")
    .option("--json", "Compact single-line JSON output")
    .option("--pretty", "Pretty-print JSON (with --json)")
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
    .description("Monitor board, leases/worktrees, approvals, and task_events (read-only polling)")
    .option(
      "--interval <ms>",
      "Polling interval in ms (default: 2000)",
      (value: string) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 250) {
          throw new InvalidArgumentError("--interval minimal 250 ms");
        }
        return Math.floor(n);
      },
      2000,
    )
    .option("--once", "Print one snapshot and exit")
    .option("--epic <id>", "Filter board/leases/approvals/events to this epic")
    .option("--json", "JSON output")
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
