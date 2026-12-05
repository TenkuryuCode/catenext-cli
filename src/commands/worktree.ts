import { resolveIsolationMode } from "@catenext/shared";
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
      entry.merged && entry.branch !== null && "merged",
      entry.current && "current",
      entry.managed && "managed",
      entry.locked && "locked",
      entry.prunable && "missing/prunable",
      entry.dirty && "dirty",
      entry.eligible && "eligible",
    ].filter(Boolean);
    console.log(
      `${entry.status}  ${JSON.stringify(entry.path)}  ${entry.branch === null ? "(detached)" : JSON.stringify(entry.branch)}${flags.length ? `  [${flags.join(", ")}]` : ""}`,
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
        const config = await readConfig(root);
        const worktrees = await readWorktreeInventory({ root, config });
        if (opts.json) console.log(JSON.stringify({ worktrees }, null, 2));
        else {
          const isolation = resolveIsolationMode(config);
          console.log(`Isolasi claim (default proyek): ${isolation}`);
          if (isolation === "inplace") {
            console.log(
              "Mode inplace: worker bekerja langsung di checkout root pada branch saat ini tanpa worktree.",
            );
          }
          printWorktrees(worktrees);
          const prunable = await countPrunableWorktrees({
            root,
            config,
          }).catch(() => 0);
          if (prunable > 0)
            console.log(
              `Petunjuk: ${prunable} checkout kandidat pembersihan — pratinjau dengan \`catenext worktree prune --merged\`.`,
            );
        }
      }),
    );

  worktree
    .command("status")
    .description("Lihat jenis checkout, lease, status dirty, dan overlap file (read-only)")
    .option(
      "--planned",
      "Tambahkan overlap scope_files terencana (TODO/REVISION_REQUESTED/IN_PROGRESS)",
    )
    .option("--json", "Keluaran JSON; worktrees[].kind: epic atau task untuk checkout terkelola")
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
    .option(
      "--merged",
      "Mode task: sertakan checkout bersih yang branch-nya sudah merge ke branch default",
    )
    .option(
      "--delete-branch",
      "Bersama --apply: hapus branch task yang sudah merged; mode epic mempertahankan branch integrasi",
    )
    .addHelpText(
      "after",
      "\nMode epic: checkout idle detached; pembersihan butuh semua task DONE, handoff terintegrasi, dan checkout bersih tanpa lease. verify.integrate dijalankan bila dikonfigurasi. Hanya cleanup.after: integrate mengaktifkan pembersihan otomatis. --merged memeriksa branch default untuk mode task; mode epic memeriksa branch integrasi. Mode inplace bekerja langsung di checkout root tanpa membuat worktree terkelola.",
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
