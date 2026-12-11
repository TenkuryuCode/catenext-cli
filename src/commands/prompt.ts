import { InitLocaleSchema, renderBootstrap } from "@catenext/shared";
import type { Command } from "commander";
import { ConfigError } from "../core/config.js";
import { friendly } from "./shared.js";

/** Emit the shared bootstrap text only; safe to pipe or paste into an agent. */
export function registerPromptCommands(program: Command): void {
  program
    .command("prompt")
    .description("Print a Catenext prompt (read-only)")
    .command("bootstrap")
    .description("Print agent setup instructions before MCP is configured")
    .option("--lang <code>", "Chat language hint (e.g. en, id, pt-BR)")
    .action((opts: { lang?: string }) =>
      friendly(async () => {
        if (opts.lang !== undefined && !InitLocaleSchema.safeParse(opts.lang).success) {
          throw new ConfigError("Invalid bootstrap language code. Use e.g. en, id, or pt-BR.");
        }
        process.stdout.write(`${renderBootstrap(opts.lang)}\n`);
      }),
    );
}
