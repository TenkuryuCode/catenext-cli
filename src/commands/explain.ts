import type { Command } from "commander";
import { type ExplainOptions, explainShow } from "../cli/handlers/explain.js";
import { friendly } from "./shared.js";

/** Register `catenext explain [topic]` command. */
export function registerExplainCommand(program: Command): void {
  program
    .command("explain")
    .description("Explain CLI error codes or core Catenext terms with remediation steps")
    .argument("[topic]", "Error code (e.g. snapshot_changed) or term (e.g. worktree, lease)")
    .option("-l, --list", "List all terms and error codes")
    .option("--json", "Compact single-line JSON output")
    .option("--pretty", "Pretty-print JSON (with --json)")
    .option("--no-color", "Disable ANSI colors")
    .action((topic: string | undefined, opts: ExplainOptions) =>
      friendly(async () => {
        explainShow(topic, opts);
      }),
    );
}
