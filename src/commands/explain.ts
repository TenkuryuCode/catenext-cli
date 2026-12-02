import type { Command } from "commander";
import { type ExplainOptions, explainShow } from "../cli/handlers/explain.js";
import { friendly } from "./shared.js";

/** Register `catenext explain [topic]` command. */
export function registerExplainCommand(program: Command): void {
  program
    .command("explain")
    .description("Jelaskan kode error CLI atau istilah inti Catenext beserta langkah perbaikan")
    .argument("[topic]", "Kode error (mis. snapshot_changed) atau istilah (mis. worktree, lease)")
    .option("-l, --list", "Tampilkan semua daftar istilah dan kode error")
    .option("--json", "Keluaran JSON (ringkas satu baris)")
    .option("--pretty", "Format JSON dengan indentasi (bersama --json)")
    .option("--no-color", "Nonaktifkan warna ANSI pada keluaran")
    .action((topic: string | undefined, opts: ExplainOptions) =>
      friendly(async () => {
        explainShow(topic, opts);
      }),
    );
}
