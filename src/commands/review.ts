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
    .description("Local PR review queue and decisions; does not check merge status");

  review
    .command("approve")
    .description(
      "Record final local approval (NEEDS_REVIEW -> DONE); executes directly with --if-snapshot; does not verify PR merge",
    )
    .argument("<task_id>")
    .requiredOption(
      "--if-snapshot <sha256>",
      "approval_snapshot from catenext brief; rejected if task changed",
    )
    .option("-y, --yes", "No-op; executes without prompt")
    .option("--json", "JSON output")
    .action((taskId: string, opts: { json?: boolean; ifSnapshot: string; yes?: boolean }) =>
      friendly(async () => approveWithHumanGate(await cliService(), "approve", taskId, opts)),
    );

  review
    .command("list")
    .option("-n, --limit <n>", "Max results", Number, 10)
    .option("--json")
    .action((opts: { limit: number; json?: boolean }) =>
      friendly(async () =>
        taskReview(await cliService(), { action: "list", limit: opts.limit }, Boolean(opts.json)),
      ),
    );

  review
    .command("claim")
    .argument("<task_id>")
    .option("--as <alias>", "Reviewer persona")
    .option("--sha <sha>", "Verify handoff head SHA matches")
    .option("--include-context", "Include byte-bounded review_context_pack")
    .option("--compact", "Compact review context and notes")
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
    .description("Read locally recorded PR info; does not query Git host")
    .argument("<task_id>")
    .option("--sha <sha>", "Verify handoff head SHA matches")
    .option("--include-context", "Include byte-bounded review_context_pack")
    .option("--compact", "Compact review context and notes")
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
    .description("Record local reviewer recommendation or request changes; not final approval")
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
      "Orchestrator: run scoped tests at handoff SHA in a clean worktree and print approval card",
    )
    .argument("<task_id>")
    .option("--sha <sha>", "Verify handoff SHA matches")
    .option("--base <branch>", "Base branch for diff")
    .option("--cmd <argv...>", "Override test_scoped command (argv)")
    .option("--no-setup", "Skip dependency install in clean worktree")
    .option(
      "--timeout <seconds>",
      `Test execution timeout in seconds (default: ${TEST_SCOPED_DEFAULT_TIMEOUT_S})`,
      parseIntRange("--timeout", 1, 3600),
    )
    .option("--keep", "Keep temporary worktree for inspection")
    .option("--json", "JSON output")
    .action((taskId: string, opts: ReviewTestScopedCliOptions) =>
      friendly(async () => {
        await taskReviewTestScoped(await cliService(), taskId, opts);
      }),
    );
}
