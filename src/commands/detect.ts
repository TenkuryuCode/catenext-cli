import type { Command } from "commander";
import { detectProject } from "../init/detect.js";

export function registerDetectCommand(program: Command): void {
  program
    .command("detect")
    .description("Inspect repo indicators without writing files or running commands")
    .option("--json", "Output compact JSON")
    .action(async ({ json }: { json?: boolean }) => {
      try {
        const facts = await detectProject(process.cwd());
        console.log(JSON.stringify(facts, null, json ? undefined : 2));
      } catch {
        console.error("Unable to scan the current directory.");
        process.exitCode = 1;
      }
    });
}
