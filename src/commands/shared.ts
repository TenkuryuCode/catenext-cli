import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { IdSchema, type PlatformId, PlatformIdSchema, SUPPORTED_PLATFORMS } from "@catenext/shared";
import { InvalidArgumentError } from "commander";
import { taskManage } from "../cli/handlers/fallback-index.js";
import { PlanningInputError } from "../cli/handlers/planning-context.js";
import {
  APPROVAL_TRANSITIONS,
  type ApprovalAction,
  ApprovalSnapshotSchema,
} from "../core/approval-policy.js";
import { ConfigError } from "../core/config.js";
import { GitError } from "../core/git-types.js";
import { nodeLauncherWarning, stableNodeCommand } from "../core/node-command.js";
import { BackupError } from "../db/backup.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import { LocalStore } from "../db/store.js";
import { isAutoReindexDisabled } from "../graph/auto-reindex.js";
import { McpConfigError } from "../init/mcp-config.js";
import { AUTO_REINDEX_LOCK_TIMEOUT_MS, autoReindexStaleGraph } from "../service/brief-hints.js";
import { type LocalService, LocalServiceError } from "../service/index.js";
import { SkillError } from "../skills/index.js";
import { TemplateBundleError } from "../skills/template-bundle.js";
import { getGlyphs } from "../ui/color.js";
import { approvalHostHint, detectAgentHost } from "./approval-host.js";

/** Human-friendly errors: print without stack trace. */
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
      err instanceof GitError ||
      err instanceof BackupError
    ) {
      console.error(`${getGlyphs().cross} ${err.message}`);
      process.exitCode = 1;
      return;
    }
    if (err instanceof LocalServiceError) {
      const detail = err.details ? `\n  ${JSON.stringify(err.details)}` : "";
      console.error(`${getGlyphs().cross} ${err.message} [${err.code}]${detail}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

/** Default MCP entry command: node (from PATH when available) + absolute path to this CLI build. */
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
      `! ${entry} not found. Run \`pnpm --filter catenext build\` so IDEs can start the MCP server.`,
    );
  }
  const command = stableNodeCommand(process.execPath, process.env.PATH);
  const warning = nodeLauncherWarning(command);
  if (warning) console.error(warning);
  return { command, args: [entry] };
}

export const PLATFORM_OPT = [
  "--platform <id[,id...]>",
  `MCP platforms (repeatable): ${SUPPORTED_PLATFORMS.join(", ")}`,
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
      throw new InvalidArgumentError(`${flag} must be an integer in ${min}..${max}.`);
    }
    const n = Number.parseInt(value, 10);
    if (n < min || n > max) {
      throw new InvalidArgumentError(`${flag} must be between ${min} and ${max}.`);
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
  /** Why this process looks agent-driven (see approval-host.ts), else undefined. */
  agentHost?(): string | undefined;
  /** Optional single-keypress read (queue); implementations without it fall back to `ask`. */
  key?(question: string): Promise<string>;
  /**
   * Optional non-blocking keypress listener (watch mode idle). Returns a disposer that restores
   * the terminal; Ctrl-C is delivered as "q". Implementations without it cannot idle-wait.
   */
  onKey?(cb: (key: string) => void): () => void;
}

/**
 * Split a raw stdin chunk into logical keys. `\r`, `\n` and `\r\n` are one Enter ("\n"),
 * Ctrl-C (`\u0003`) is "q", and escape sequences (arrows, function keys) are dropped.
 */
export function parseKeys(chunk: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < chunk.length; ) {
    const ch = chunk[i] as string;
    if (ch === "\u001b") {
      const m = /^(?:\[[0-9;?]*[ -/]*[@-~]|O.|.)/.exec(chunk.slice(i + 1));
      i += 1 + (m ? m[0].length : 0);
    } else if (ch === "\r") {
      keys.push("\n");
      i += chunk[i + 1] === "\n" ? 2 : 1;
    } else if (ch === "\u0003") {
      keys.push("q");
      i++;
    } else {
      const cp = chunk.codePointAt(i) as number;
      const len = cp > 0xffff ? 2 : 1;
      keys.push(chunk.slice(i, i + len));
      i += len;
    }
  }
  return keys;
}

/** `setRawMode` can be missing (non-TTY, some Windows hosts) or throw; never fatal. */
export function trySetRawMode(input: NodeJS.ReadStream, mode: boolean): boolean {
  if (typeof input.setRawMode !== "function") return false;
  try {
    input.setRawMode(mode);
    return true;
  } catch {
    return false;
  }
}

const processApprovalTty: ApprovalTty = {
  get isTTY() {
    return process.stdin.isTTY === true;
  },
  agentHost: () => detectAgentHost(),
  key(question) {
    return new Promise((res) => {
      const input = process.stdin;
      process.stderr.write(question);
      trySetRawMode(input, true);
      input.resume();
      const handler = (buf: Buffer) => {
        const [first] = parseKeys(buf.toString("utf8"));
        if (first === undefined) return; // escape sequence only: keep waiting
        input.off("data", handler);
        trySetRawMode(input, false);
        input.pause();
        process.stderr.write("\n");
        res(first);
      };
      input.on("data", handler);
    });
  },
  onKey(cb) {
    const input = process.stdin;
    const handler = (buf: Buffer) => {
      for (const k of parseKeys(buf.toString("utf8"))) cb(k);
    };
    trySetRawMode(input, true);
    input.resume();
    input.on("data", handler);
    return () => {
      input.off("data", handler);
      trySetRawMode(input, false);
      input.pause();
    };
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
 * is still no non-interactive way to approve from a shell. An injected tty without `agentHost`
 * skips agent-host detection (tests may run under an agent). Pass `undefined` to restore stdin.
 */
export function injectApprovalTty(tty: ApprovalTty | undefined): void {
  approvalTtyOverride = tty;
}

/** The tty in effect (injected in tests, else the process stdin). */
export function currentApprovalTty(): ApprovalTty {
  return approvalTtyOverride ?? processApprovalTty;
}

/** Human gate for `approval mode` and `unlock`: refuse under an agent host or without an interactive stdin. */
export function assertHumanTty(tty: ApprovalTty): void {
  const agent = tty.agentHost?.();
  if (agent)
    gateError(
      "approval_requires_human",
      `Human approval required: running under an agent-controlled host (${agent}). ${approvalHostHint(agent)} Status unchanged.`,
    );
  if (!tty.isTTY)
    gateError(
      "approval_requires_human",
      "Persetujuan butuh manusia: stdin bukan terminal interaktif. Jalankan ulang perintah ini (`approval mode` atau `unlock`) di terminal Anda sendiri. Status tidak berubah.",
    );
}

function gateError(code: string, message: string): never {
  throw new LocalServiceError(code, message);
}

const EPIC_COMPLETED_NEXT_STEPS = [
  "Summarize the completed epic in `sync-board`.",
  "Delegate a quick docs/`CHANGELOG.md` audit to `@scribe`.",
  "Start a fresh chat session before the next epic.",
] as const;

function readHandoffFreshnessHints(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): { filesModified: string[]; commitSha?: string } {
  const row = db
    .prepare("SELECT handoff_json FROM tasks WHERE project_id = ? AND id = ?")
    .get(projectId, taskId) as { handoff_json: string | null } | undefined;
  if (!row?.handoff_json) return { filesModified: [] };
  try {
    const parsed = JSON.parse(row.handoff_json) as {
      files_modified?: unknown;
      last_commit_hash?: unknown;
    };
    const filesModified = Array.isArray(parsed.files_modified)
      ? parsed.files_modified.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
        )
      : [];
    const commitSha =
      typeof parsed.last_commit_hash === "string" && parsed.last_commit_hash.trim().length > 0
        ? parsed.last_commit_hash.trim()
        : undefined;
    return { filesModified, commitSha };
  } catch {
    return { filesModified: [] };
  }
}

async function tryAutoReindexAfterApprove(service: LocalService, taskId: string): Promise<void> {
  if (!existsSync(service.stateFile)) return;
  try {
    const config = service.getConfig();
    const projectId = config.project_id;
    const store = new LocalStore(service.stateFile, {
      lockTimeoutMs: AUTO_REINDEX_LOCK_TIMEOUT_MS,
    });
    const check = await store.inspect((db) => {
      db.exec("PRAGMA busy_timeout = 0");
      const indexed = db.prepare("SELECT 1 FROM files WHERE project_id = ? LIMIT 1").get(projectId);
      if (!indexed) return undefined;
      const rootRows = db
        .prepare("SELECT id, path FROM workspace_roots WHERE project_id = ? ORDER BY path, id")
        .all(projectId) as Array<{ id: string; path: string }>;
      const graphRoots = [
        { rootId: null, dir: service.getRepoRoot() },
        ...rootRows.map((r) => ({ rootId: r.id, dir: r.path })),
      ];
      const hints = readHandoffFreshnessHints(db, projectId, taskId);
      return {
        graphRoots,
        freshness: checkGraphFreshness(db, projectId, graphRoots, {
          ttlMs: 0,
          candidateFiles: hints.filesModified,
          commitSha: hints.commitSha,
        }),
      };
    });
    if (check?.freshness.stale) {
      await autoReindexStaleGraph(
        { config, store, stateFile: service.stateFile },
        check.graphRoots,
        check.freshness,
      );
    }
  } catch {
    // Best-effort post-approval reindex: never fail an already-committed approval.
  }
}

/**
 * Validate -> snapshot_changed -> write with snapshot re-checked inside the transaction.
 * Runs directly in both TTY and non-TTY without `--yes` or a `[y/N]` prompt.
 */
export async function approveWithHumanGate(
  service: LocalService,
  action: ApprovalAction,
  taskId: string,
  opts: { ifSnapshot?: string; json?: boolean; yes?: boolean },
): Promise<void> {
  try {
    if (!IdSchema.safeParse(taskId).success)
      gateError("invalid_input", "task_id must be the task UUID shown on the approval card.");
    const snapshot = opts.ifSnapshot;
    if (snapshot === undefined || !ApprovalSnapshotSchema.safeParse(snapshot).success)
      gateError(
        "invalid_input",
        "--if-snapshot required: 64-char lowercase hex from approval_snapshot in `catenext brief --json`.",
      );
    const card = await service.approvalPreview(taskId, action);
    if (card.stale || card.snapshot !== snapshot)
      gateError(
        "snapshot_changed",
        "Task changed since card was shown. Review the latest card and request fresh approval.",
      );
    if (card.archived) gateError("already_archived", "Restore epic before editing archived task.");
    const { from } = APPROVAL_TRANSITIONS[action];
    if (card.status !== from)
      gateError("invalid_transition", `Action ${action} is not valid for status ${card.status}.`);
    if (action !== "approve") {
      await taskManage(service, { action, task_id: taskId }, Boolean(opts.json), snapshot);
      return;
    }
    const res = await service.callTool(
      "manage_task",
      { action, task_id: taskId },
      { approvalSnapshot: snapshot },
    );
    if (!isAutoReindexDisabled()) {
      await tryAutoReindexAfterApprove(service, taskId);
    }
    const nextSteps = res.epic_completed ? [...EPIC_COMPLETED_NEXT_STEPS] : undefined;
    if (opts.json) {
      console.log(JSON.stringify(nextSteps ? { ...res, next_steps: nextSteps } : res));
      return;
    }
    if (res.cleanup_warning) console.error(res.cleanup_warning);
    console.log(`OK ${res.task_id} (${res.status})`);
    console.log("  Approved locally; PR merge status not verified.");
    if (nextSteps) {
      console.log(`  Epic completed${res.epic_id ? ` (${res.epic_id})` : ""}. Next steps:`);
      for (const step of nextSteps) console.log(`  - ${step}`);
    }
  } catch (err) {
    if (opts.json && err instanceof LocalServiceError) {
      console.log(JSON.stringify({ error: { code: err.code, message: err.message } }, null, 2));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}
