import type { Command } from "commander";
import { requireRoot } from "../cli/handlers/planning-context.js";
import { readConfig } from "../core/config.js";
import {
  countPrunableWorktrees,
  formatWorktreeStatus,
  pruneWorktrees,
  readPlannedScopeOverlaps,
  readWorktreeInventory,
  readWorktreeStatus,
  type WorktreeEntry,
} from "../worktrees/index.js";
import { friendly } from "./shared.js";

function printWorktrees(entries: WorktreeEntry[], withReasons = false) {
  for (const entry of entries) {
    const flags = [
      entry.merged && "merged",
      entry.current && "current",
      entry.managed && "managed",
      entry.locked && "locked",
      entry.prunable && "missing/prunable",
      entry.dirty && "dirty",
      entry.eligible && "eligible",
    ].filter(Boolean);
    console.log(
      `${entry.status}  ${JSON.stringify(entry.path)}  ${JSON.stringify(entry.branch)}${flags.length ? `  [${flags.join(", ")}]` : ""}`,
    );
    if (withReasons && entry.reason) console.log(`    tidak dihapus: ${entry.reason}`);
  }
}

/** Register `worktree` subcommands. */
export function registerWorktreeCommands(program: Command) {
  const worktree = program
    .command("worktree")
    .description("Periksa dan bersihkan checkout kerja lokal");

  worktree
    .command("list")
    .description("Lihat worktree Git beserta status lease SQLite (tanpa perubahan)")
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot(true);
        const worktrees = await readWorktreeInventory({ root, config: await readConfig(root) });
        if (opts.json) console.log(JSON.stringify({ worktrees }, null, 2));
        else {
          printWorktrees(worktrees);
          const prunable = await countPrunableWorktrees({
            root,
            config: await readConfig(root),
          }).catch(() => 0);
          if (prunable > 0)
            console.log(
              `Petunjuk: ${prunable} worktree bersih dan merged dapat dibersihkan — jalankan \`catenext worktree prune --merged\`.`,
            );
        }
      }),
    );

  worktree
    .command("status")
    .description("Lihat status dirty dan potensi konflik file antar worktree Git (read-only)")
    .option(
      "--planned",
      "Tambahkan overlap scope_files terencana (TODO/REVISION_REQUESTED/IN_PROGRESS)",
    )
    .option("--json", "Keluaran JSON")
    .action((opts: { json?: boolean; planned?: boolean }) =>
      friendly(async () => {
        const cwd = process.cwd();
        const plannedOverlaps = opts.planned ? await readPlannedScopeOverlaps(cwd) : undefined;
        const result = await readWorktreeStatus(cwd, {
          ...(plannedOverlaps ? { plannedOverlaps } : {}),
        });
        if (opts.json) console.log(JSON.stringify(result, null, 2));
        else console.log(formatWorktreeStatus(result));
      }),
    );

  worktree
    .command("prune")
    .description("Pratinjau penghapusan worktree Catenext yang bersih dan tidak aktif")
    .option("--apply", "Hapus checkout yang memenuhi syarat; branch tidak dihapus")
    .option("--merged", "Sertakan worktree bersih yang branch-nya sudah merge ke branch default")
    .option(
      "--delete-branch",
      "Setelah --apply, hapus branch worktree yang sudah merge ke branch default (hanya bila merged)",
    )
    .option("--json", "Keluaran JSON")
    .action((opts: { apply?: boolean; merged?: boolean; deleteBranch?: boolean; json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot(true);
        const result = await pruneWorktrees(
          { root, config: await readConfig(root) },
          {
            apply: Boolean(opts.apply),
            merged: Boolean(opts.merged),
            deleteBranch: Boolean(opts.deleteBranch),
          },
        );
        if (opts.json) console.log(JSON.stringify(result, null, 2));
        else {
          printWorktrees(result.worktrees, true);
          if (opts.deleteBranch && !opts.apply)
            console.log("--delete-branch hanya berlaku bersama --apply.");
          if (!opts.apply)
            console.log(
              "Pratinjau saja. Gunakan --apply untuk menghapus checkout berlabel eligible.",
            );
          for (const path of result.removed) console.log(`Dihapus: ${JSON.stringify(path)}`);
          for (const branch of result.branches_deleted)
            console.log(`Branch dihapus: ${JSON.stringify(branch)}`);
          for (const kept of result.branches_kept)
            console.error(`Branch dipertahankan: ${JSON.stringify(kept.branch)} (${kept.reason})`);
          for (const path of result.skipped) {
            const reason = result.skip_reasons.find((item) => item.path === path)?.reason;
            console.error(`Tidak dihapus: ${JSON.stringify(path)}${reason ? ` (${reason})` : ""}`);
          }
        }
        if (result.skipped.length) process.exitCode = 1;
      }),
    );
}
