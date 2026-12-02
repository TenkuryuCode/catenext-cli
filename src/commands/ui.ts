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
      "Dashboard web lokal (kanban board, detail task, log agen, serta aksi approve/revise terverifikasi snapshot)",
    )
    .option(
      "--port <number>",
      `Port HTTP lokal (default: ${DEFAULT_UI_PORT}, 0 untuk port acak)`,
      (value: string) => {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
          throw new InvalidArgumentError("--port harus bilangan bulat 0..65535");
        }
        return n;
      },
      DEFAULT_UI_PORT,
    )
    .option(
      "--host <host>",
      `Host loopback lokal (default: ${DEFAULT_UI_HOST})`,
      (value: string) => {
        if (!isLoopbackHost(value)) {
          throw new InvalidArgumentError(
            "--host hanya boleh alamat loopback (127.0.0.1, localhost, ::1)",
          );
        }
        return value.trim();
      },
      DEFAULT_UI_HOST,
    )
    .option(
      "--interval <ms>",
      `Interval pembaruan SSE dalam milidetik (default: ${DEFAULT_UI_INTERVAL_MS})`,
      (value: string) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 250) {
          throw new InvalidArgumentError("--interval minimal 250 ms");
        }
        return Math.floor(n);
      },
      DEFAULT_UI_INTERVAL_MS,
    )
    .option("--epic <id>", "Filter awal untuk epic tertentu")
    .option("--open", "Buka URL dashboard di browser default")
    .option("--no-open", "Jangan buka browser secara otomatis")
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
