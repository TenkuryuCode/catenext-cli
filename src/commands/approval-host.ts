import { spawnSync } from "node:child_process";

/**
 * Agent-host detection for the approve gate (approval_requires_human).
 *
 * Policy: `catenext task|review approve` only approves from a human's own interactive terminal.
 * When the process runs under an AI agent host (Claude Code Bash tool, its terminal panel,
 * persona subagents) it refuses regardless of how it was invoked (`catenext`, `npx catenext`,
 * `pnpm exec catenext`, `node …/dist/index.js`) and regardless of `permissions.ask` rules —
 * command-string permission rules only match one spelling, and a pseudo-terminal (`script`,
 * `expect`) lets an agent fake a TTY and type "y" itself.
 *
 * Limits (same-user processes cannot be fully distinguished): an agent that clears these env
 * markers AND detaches from the agent process tree (reparented to init/launchd) is not
 * detected. Claude Code user-level settings (`~/.claude/settings.json`) and a session started
 * in bypass-permissions mode are not visible to this process either, which is why the gate does
 * not trust host permission prompts at all.
 */

/** Env markers set by agent hosts for their tool subprocesses (observed in Claude Code). */
export const AGENT_HOST_ENV_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "AI_AGENT",
] as const;

/** Executable basenames (case-insensitive) of agent hosts in the process ancestry. */
const AGENT_HOST_PROCESS_NAMES = new Set(["claude", "claude.exe"]);

const MAX_ANCESTRY = 64;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
}

/** First agent env marker that is set (any non-empty value), else undefined. */
export function agentEnvMarker(env: NodeJS.ProcessEnv): string | undefined {
  return AGENT_HOST_ENV_MARKERS.find((name) => (env[name] ?? "") !== "");
}

/** Parse `ps -A -o pid=,ppid=,comm=` output; `comm` may contain spaces (macOS full paths). */
export function parsePsTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match?.[1] && match[2] && match[3]) {
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), comm: match[3] });
    }
  }
  return rows;
}

const basename = (comm: string) => (comm.split(/[\\/]/).pop() ?? comm).toLowerCase();

/** Walk from `pid` up the parent chain; return the first agent-host ancestor's name. */
export function agentAncestor(rows: readonly ProcessRow[], pid: number): string | undefined {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const seen = new Set<number>();
  let current = byPid.get(pid);
  for (let hop = 0; current && hop < MAX_ANCESTRY && !seen.has(current.pid); hop++) {
    seen.add(current.pid);
    const name = basename(current.comm);
    if (AGENT_HOST_PROCESS_NAMES.has(name)) return name;
    if (current.ppid <= 1) break;
    current = byPid.get(current.ppid);
  }
  return undefined;
}

/** Snapshot of the process table; undefined where `ps` is unavailable (e.g. Windows). */
function readProcessTable(): ProcessRow[] | undefined {
  if (process.platform === "win32") return undefined;
  const res = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return undefined;
  return parsePsTable(res.stdout);
}

/**
 * Why this process looks agent-driven (`env:<NAME>` or `process:<name>`), else undefined.
 * Env markers are checked first; process ancestry catches `env -u`/`env -i` launches.
 */
export function detectAgentHost(
  env: NodeJS.ProcessEnv = process.env,
  table: () => readonly ProcessRow[] | undefined = readProcessTable,
  pid: number = process.pid,
): string | undefined {
  const marker = agentEnvMarker(env);
  if (marker) return `env:${marker}`;
  const rows = table();
  const ancestor = rows ? agentAncestor(rows, pid) : undefined;
  return ancestor ? `process:${ancestor}` : undefined;
}
