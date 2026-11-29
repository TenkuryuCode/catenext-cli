import type { Command } from "commander";
import { taskManage } from "../cli/handlers/fallback-index.js";
import { cliService } from "../cli/handlers/planning-context.js";
import {
  APPROVAL_TRANSITIONS,
  sanitizeDisplayText,
  sanitizePromptTitle,
} from "../core/approval-policy.js";
import type { PendingApprovalCard } from "../service/brief.js";
import { type LocalService, LocalServiceError } from "../service/index.js";
import {
  type ApprovalTty,
  approveWithHumanGate,
  assertHumanTty,
  currentApprovalTty,
  friendly,
} from "./shared.js";

export interface ApprovalQueueDeps {
  /** Loads the current pending cards. A later `--watch` mode can swap in a pushing source. */
  load: () => Promise<PendingApprovalCard[]>;
  service: LocalService;
  tty: ApprovalTty;
  out: (line: string) => void;
  /**
   * Called when every pending card was handled or skipped. Return true to reload and keep going
   * (watch mode: wait for new cards); default quits.
   */
  onIdle?: (skipped: ReadonlySet<string>) => Promise<boolean>;
}

export interface ApprovalQueueResult {
  approved: number;
  revised: number;
  skipped: number;
}

const HELP = "[a]pprove  [r]evise  [s]kip  [v]iew  [q]uit > ";

function renderCard(card: PendingApprovalCard, index: number, total: number): string[] {
  const { kind, from, to } = APPROVAL_TRANSITIONS[card.action];
  return [
    "",
    `Kartu ${index}/${total}  ${kind} ${card.task_id.slice(0, 8)}  ${from}->${to}`,
    `  "${sanitizePromptTitle(card.title)}"`,
    `  ${sanitizeDisplayText(card.summary, 160)}`,
    `  snapshot ${card.snapshot.slice(0, 12)}`,
  ];
}

function renderDetails(card: PendingApprovalCard): string[] {
  const lines = [`  id: ${card.task_id}`, `  ringkasan: ${sanitizeDisplayText(card.summary)}`];
  if (card.verify_command) lines.push(`  verify: ${sanitizeDisplayText(card.verify_command, 300)}`);
  if (card.handoff) {
    const h = card.handoff;
    lines.push(
      `  branch: ${sanitizeDisplayText(h.branch, 200)}  commit: ${sanitizeDisplayText(h.commit, 64)}`,
      `  handoff verify: ${sanitizeDisplayText(h.verification_command ?? "-", 300)}`,
      `  catatan: ${sanitizeDisplayText(h.notes)}`,
      `  file: ${h.files_modified.map((f) => sanitizeDisplayText(f, 120)).join(", ") || "-"}`,
    );
  }
  return lines;
}

const cardKey = (c: PendingApprovalCard) => `${c.task_id}:${c.snapshot}`;

/**
 * Interactive queue over all pending cards. Every approval goes through the same human gate as
 * `task|review approve` (agent host / non-TTY refusal, snapshot re-check inside the write). The
 * keypress is the confirmation, so the per-card [y/N] is skipped; nothing here is bypassable.
 */
export async function runApprovalQueue(deps: ApprovalQueueDeps): Promise<ApprovalQueueResult> {
  const { service, tty, out } = deps;
  assertHumanTty(tty);
  const readKey = (q: string) => (tty.key ? tty.key(q) : tty.ask(q));
  const result: ApprovalQueueResult = { approved: 0, revised: 0, skipped: 0 };
  const skipped = new Set<string>();
  let cards = await deps.load();
  if (cards.length === 0) out("Tidak ada kartu persetujuan yang menunggu.");

  for (;;) {
    const card = cards.find((c) => !skipped.has(cardKey(c)));
    if (!card) {
      if (cards.length > 0) out(`\nSelesai; ${skipped.size} kartu dilewati.`);
      if (!deps.onIdle || !(await deps.onIdle(new Set(skipped)))) return result;
      cards = await deps.load();
      continue;
    }
    const position = cards.indexOf(card) + 1;
    for (const line of renderCard(card, position, cards.length)) out(line);
    let reload = false;
    while (!reload) {
      const key = (await readKey(HELP)).trim().toLowerCase().slice(0, 1);
      if (key === "q") return result;
      if (key === "s") {
        skipped.add(cardKey(card));
        result.skipped++;
        break;
      }
      if (key === "v") {
        for (const line of renderDetails(card)) out(line);
        continue;
      }
      if (key === "a") {
        try {
          await approveWithHumanGate(service, card.action, card.task_id, {
            ifSnapshot: card.snapshot,
            confirmedByKeypress: true,
          });
          result.approved++;
        } catch (err) {
          if (!(err instanceof LocalServiceError) || err.code === "approval_requires_human")
            throw err;
          out(
            err.code === "snapshot_changed"
              ? "Kartu berubah sejak ditampilkan; memuat ulang kartu terbaru."
              : `Gagal: ${sanitizeDisplayText(err.message, 300)}`,
          );
        }
        reload = true;
        continue;
      }
      if (key === "r") {
        if (card.action !== "approve") {
          out("Revisi hanya untuk kartu review (NEEDS_REVIEW).");
          continue;
        }
        const feedback = (
          await tty.ask("Umpan balik revisi (min 5 karakter, kosong=batal): ")
        ).trim();
        if (feedback === "") continue;
        if (feedback.length < 5) {
          out("Umpan balik minimal 5 karakter.");
          continue;
        }
        try {
          assertHumanTty(tty);
          await taskManage(
            service,
            { action: "request_revision", task_id: card.task_id, feedback },
            false,
          );
          result.revised++;
        } catch (err) {
          if (!(err instanceof LocalServiceError)) throw err;
          out(`Gagal: ${sanitizeDisplayText(err.message, 300)}`);
        }
        reload = true;
        continue;
      }
      out("Tombol tidak dikenal. a=approve r=revise s=skip v=view q=quit");
    }
    if (reload) cards = await deps.load();
  }
}

export const WATCH_INTERVAL_MS = 1500;

export interface WatchDeps {
  load: () => Promise<PendingApprovalCard[]>;
  tty: ApprovalTty;
  out: (line: string) => void;
  /** Poll interval; clamped to >= 1000ms so the local DB is never hammered. */
  intervalMs?: number;
  /** Injected clock for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Ring the terminal bell when new cards show up. */
  bell?: boolean;
}

/**
 * `onIdle` for watch mode: poll `load` until a card that was not skipped appears (resolve true,
 * the queue reloads), or until the human presses q / Ctrl-C or input closes (resolve false).
 */
export function createWatchIdle(
  deps: WatchDeps,
): (skipped: ReadonlySet<string>) => Promise<boolean> {
  const interval = Math.max(1000, deps.intervalMs ?? WATCH_INTERVAL_MS);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (skipped) => {
    if (!deps.tty.onKey) {
      deps.out("Mode --watch butuh terminal interaktif dengan input tombol.");
      return false;
    }
    let quit = false;
    const dispose = deps.tty.onKey((k) => {
      if (k.toLowerCase() === "q" || k === "") quit = true;
    });
    deps.out("\nMenunggu kartu baru... (tekan q atau Ctrl-C untuk keluar)");
    try {
      while (!quit) {
        await sleep(interval);
        if (quit) break;
        let cards: PendingApprovalCard[];
        try {
          cards = await deps.load();
        } catch {
          continue; // transient read error (e.g. busy DB): try again next tick
        }
        const fresh = cards.filter((c) => !skipped.has(cardKey(c)));
        if (fresh.length > 0) {
          if (deps.bell) deps.out("\u0007");
          deps.out(`\n== ${fresh.length} kartu menunggu ==`);
          return true;
        }
      }
      return false;
    } finally {
      dispose();
    }
  };
}

/** Register top-level `catenext approve` (no args): interactive queue for the human terminal. */
export function registerApproveCommand(program: Command) {
  program
    .command("approve")
    .description(
      "Antrean persetujuan interaktif untuk semua kartu pending (DRAFT dan NEEDS_REVIEW); hanya di terminal manusia",
    )
    .option("-w, --watch", "Tetap terbuka; kartu baru muncul otomatis (polling ~1,5 dtk)")
    .option("--bell", "Bunyikan bel terminal saat kartu baru muncul (dengan --watch)")
    .action((opts: { watch?: boolean; bell?: boolean }) =>
      friendly(async () => {
        const service = await cliService();
        const tty = currentApprovalTty();
        const out = (line: string) => console.log(line);
        const load = () => service.pendingApprovals();
        const res = await runApprovalQueue({
          service,
          tty,
          out,
          load,
          onIdle: opts.watch ? createWatchIdle({ load, tty, out, bell: opts.bell }) : undefined,
        });
        console.log(
          `\nDisetujui ${res.approved}, direvisi ${res.revised}, dilewati ${res.skipped}.`,
        );
      }),
    );
}
