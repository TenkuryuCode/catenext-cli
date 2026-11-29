import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { IdSchema, type PlatformId, PlatformIdSchema, SUPPORTED_PLATFORMS } from "@catenext/shared";
import { InvalidArgumentError } from "commander";
import { taskManage } from "../cli/handlers/fallback-index.js";
import { PlanningInputError } from "../cli/handlers/planning-context.js";
import {
  APPROVAL_TRANSITIONS,
  type ApprovalAction,
  ApprovalSnapshotSchema,
  approvalPrompt,
} from "../core/approval-policy.js";
import { ConfigError } from "../core/config.js";
import { nodeLauncherWarning, stableNodeCommand } from "../core/node-command.js";
import { BackupError } from "../db/backup.js";
import { McpConfigError } from "../init/mcp-config.js";
import { type LocalService, LocalServiceError } from "../service/index.js";
import { SkillError } from "../skills/index.js";
import { TemplateBundleError } from "../skills/template-bundle.js";
import { WorktreeError } from "../worktrees/index.js";

/** Error yang ditulis untuk manusia: cetak tanpa stack trace. */
export async function friendly(fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    if (
      err instanceof ConfigError ||
      err instanceof McpConfigError ||
      err instanceof SkillError ||
      err instanceof PlanningInputError ||
      err instanceof TemplateBundleError ||
      err instanceof WorktreeError ||
      err instanceof BackupError
    ) {
      console.error(`✗ ${err.message}`);
      process.exitCode = 1;
      return;
    }
    if (err instanceof LocalServiceError) {
      const detail = err.details ? `\n  ${JSON.stringify(err.details)}` : "";
      console.error(`✗ ${err.message} [${err.code}]${detail}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

/** Perintah default untuk entri MCP: node (dari PATH bila bisa) + path absolut build CLI ini. */
export function defaultMcpCommand(): { command: string; args: string[] } {
  const self = fileURLToPath(import.meta.url);
  const entry = self.endsWith(".ts") ? resolve(dirname(self), "../../dist/index.js") : self;
  if (/[\\/]_npx[\\/]/.test(entry)) {
    console.error(
      "! CLI berjalan dari cache npx. Entri MCP memakai path lokal ini; pasang CLI di lokasi tetap lalu jalankan init lagi agar pembersihan cache tidak memutus MCP.",
    );
  }
  if (!existsSync(entry)) {
    console.error(
      `! ${entry} belum ada. Jalankan \`pnpm --filter catenext build\` agar IDE bisa menjalankan server MCP.`,
    );
  }
  const command = stableNodeCommand(process.execPath, process.env.PATH);
  const warning = nodeLauncherWarning(command);
  if (warning) console.error(warning);
  return { command, args: [entry] };
}

export const PLATFORM_OPT = [
  "--platform <id[,id...]>",
  `Platform MCP (boleh diulang): ${SUPPORTED_PLATFORMS.join(", ")}`,
  (values: string, previous: PlatformId[] = []) => {
    const ids = values.split(",").map((value) => {
      const parsed = PlatformIdSchema.safeParse(value.trim());
      if (!parsed.success) {
        throw new InvalidArgumentError(
          `Platform tidak didukung: ${JSON.stringify(value.trim())}. Pilih: ${SUPPORTED_PLATFORMS.join(", ")}.`,
        );
      }
      return parsed.data;
    });
    return [...new Set([...previous, ...ids])];
  },
] as const;

export type PlatformOptions = { platform?: PlatformId[] };

export function parseIntRange(flag: string, min: number, max: number) {
  return (value: string): number => {
    if (!/^\d+$/.test(value.trim())) {
      throw new InvalidArgumentError(`${flag} harus bilangan bulat ${min}..${max}.`);
    }
    const n = Number.parseInt(value, 10);
    if (n < min || n > max) {
      throw new InvalidArgumentError(`${flag} harus antara ${min} dan ${max}.`);
    }
    return n;
  };
}

export function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((res) => {
    rl.once("close", () => res(false));
    rl.question(question, (a) => {
      res(/^(y|ya|yes)$/i.test(a.trim()));
      rl.close();
    });
  });
}

export const collect = (v: string, prev: string[]) => [...prev, v];

/** Human terminal used by the approve gate. Only replaceable in-process (tests), never by env/flag. */
export interface ApprovalTty {
  readonly isTTY: boolean;
  /** Print `question` on stderr and resolve with the typed line ("" when input closes). */
  ask(question: string): Promise<string>;
}

const processApprovalTty: ApprovalTty = {
  get isTTY() {
    return process.stdin.isTTY === true;
  },
  ask(question) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    return new Promise((res) => {
      let answered = false;
      rl.once("close", () => {
        if (!answered) res("");
      });
      rl.question(question, (answer) => {
        answered = true;
        res(answer);
        rl.close();
      });
    });
  },
};

let approvalTtyOverride: ApprovalTty | undefined;

/**
 * In-process test seam for `approveWithHumanGate`. A child process cannot reach it, so there
 * is still no non-interactive way to approve from a shell. Pass `undefined` to restore stdin.
 */
export function injectApprovalTty(tty: ApprovalTty | undefined): void {
  approvalTtyOverride = tty;
}

function gateError(code: string, message: string): never {
  throw new LocalServiceError(code, message);
}

/**
 * ADR claude-permissions-adr v3 §4: validate → snapshot_changed (no prompt) →
 * stderr [y/N] on TTY (approval_declined) or proceed on non-TTY (e.g. Claude Code Bash
 * permission prompt) → write with the snapshot re-checked inside the transaction.
 */
export async function approveWithHumanGate(
  service: LocalService,
  action: ApprovalAction,
  taskId: string,
  opts: { ifSnapshot?: string; json?: boolean },
): Promise<void> {
  try {
    if (!IdSchema.safeParse(taskId).success)
      gateError("invalid_input", "task_id harus UUID task yang ditampilkan di kartu persetujuan.");
    const snapshot = opts.ifSnapshot;
    if (snapshot === undefined || !ApprovalSnapshotSchema.safeParse(snapshot).success)
      gateError(
        "invalid_input",
        "--if-snapshot wajib: 64 hex huruf kecil dari approval_snapshot kartu `catenext brief --json`.",
      );
    const card = await service.approvalPreview(taskId, action);
    if (card.stale || card.snapshot !== snapshot)
      gateError(
        "snapshot_changed",
        "Task berubah sejak kartu ditampilkan. Tinjau ulang kartu terbaru dan minta persetujuan baru.",
      );
    if (card.archived) gateError("already_archived", "Restore epic before editing archived task.");
    const { from } = APPROVAL_TRANSITIONS[action];
    if (card.status !== from)
      gateError("invalid_transition", `Aksi ${action} tidak berlaku untuk status ${card.status}.`);
    const tty = approvalTtyOverride ?? processApprovalTty;
    if (tty.isTTY) {
      const answer = await tty.ask(approvalPrompt({ action, ...card, snapshot }));
      if (!/^(y|ya|yes)$/i.test(answer.trim()))
        gateError("approval_declined", "Persetujuan dibatalkan; status task tidak berubah.");
    }
    await taskManage(service, { action, task_id: taskId }, Boolean(opts.json), snapshot);
  } catch (err) {
    if (opts.json && err instanceof LocalServiceError) {
      console.log(JSON.stringify({ error: { code: err.code, message: err.message } }, null, 2));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}
