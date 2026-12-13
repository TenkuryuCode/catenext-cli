import type { Command } from "commander";
import { taskReview } from "../cli/handlers/fallback-index.js";
import { cliService } from "../cli/handlers/planning-context.js";
import { approveWithHumanGate, friendly } from "./shared.js";

/** Register `review` subcommands. */
export function registerReviewCommands(program: Command) {
  const review = program
    .command("review")
    .description("Orchestrator: list handoffs awaiting review and record final human approval");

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
}
