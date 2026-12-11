import { type Command, InvalidArgumentError } from "commander";
import { requireRoot } from "../cli/handlers/planning-context.js";
import { readConfig } from "../core/config.js";
import {
  DEFAULT_UI_HOST,
  DEFAULT_UI_INTERVAL_MS,
  DEFAULT_UI_PORT,
  isLoopbackHost,
  runUi,
} from "../web/index.js";
import { friendly } from "./shared.js";

/** Register `catenext ui` (local web dashboard with safe human approvals). */
export function registerUiCommand(program: Command): void {
  program
    .command("ui")
    .description(
      "Local web dashboard (board, task details, agent logs, snapshot-verified approvals)",
    )
    .option(
      "--port <number>",
      `Local HTTP port (default: ${DEFAULT_UI_PORT}, 0 for random)`,
      (value: string) => {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
          throw new InvalidArgumentError("--port must be an integer in 0..65535");
        }
        return n;
      },
      DEFAULT_UI_PORT,
    )
    .option(
      "--host <host>",
      `Local loopback host (default: ${DEFAULT_UI_HOST})`,
      (value: string) => {
        if (!isLoopbackHost(value)) {
          throw new InvalidArgumentError(
            "--host must be a loopback address (127.0.0.1, localhost, ::1)",
          );
        }
        return value.trim();
      },
      DEFAULT_UI_HOST,
    )
    .option(
      "--interval <ms>",
      `SSE refresh interval in ms (default: ${DEFAULT_UI_INTERVAL_MS})`,
      (value: string) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 250) {
          throw new InvalidArgumentError("--interval must be at least 250 ms");
        }
        return Math.floor(n);
      },
      DEFAULT_UI_INTERVAL_MS,
    )
    .option("--epic <id>", "Initial epic filter")
    .option("--open", "Open dashboard URL in default browser")
    .option("--no-open", "Do not open browser automatically")
    .action(
      (opts: { port: number; host: string; interval: number; epic?: string; open?: boolean }) =>
        friendly(async () => {
          const root = await requireRoot(true);
          const config = await readConfig(root);
          await runUi({
            root,
            config,
            host: opts.host,
            port: opts.port,
            intervalMs: opts.interval,
            epic: opts.epic,
            open: Boolean(opts.open),
          });
        }),
    );
}
