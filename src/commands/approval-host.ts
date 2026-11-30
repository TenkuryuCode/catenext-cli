import { spawnSync } from "node:child_process";
import path from "node:path";

/**
 * Agent-host detection for the approve gate (approval_requires_human).
 *
 * Policy: `catenext task|review approve` only approves from a human's own interactive terminal.
 * When the process runs under an AI agent host (Claude Code Bash tool, its `!` input, its
 * terminal panel, persona subagents) it refuses regardless of how it was invoked (`catenext`,
 * `npx catenext`, `pnpm exec catenext`, `node …/dist/index.js`) and regardless of
 * `permissions.ask` rules — command-string permission rules only match one spelling, and a
 * pseudo-terminal (`script`, `expect`) lets an agent fake a TTY and type "y" itself.
 *
 * Terminal multiplexers (tmux, GNU screen, zellij) are refused too, even with no agent marker:
 * `tmux send-keys` / `screen -X stuff` / `zellij action write-chars` let any same-user process
 * (an agent included) type "y" into the human's pane, and `capture-pane` / `hardcopy` let it
 * read the card. Detected by env (`$TMUX`, `$STY`, `$ZELLIJ`) or by a multiplexer ancestor
 * (catches `env -u TMUX`). The human approves from a plain terminal window instead.
 *
 * Claude Code desktop on macOS (observed 2026-11, Claude Code 2.1.331): agent Bash and `!`
 * commands run under `…/claude-code/<ver>/…/claude.app/Contents/MacOS/claude` →
 * `/Applications/Claude.app/Contents/Helpers/disclaimer` → `…/Claude.app/Contents/MacOS/Claude`;
 * Terminal-panel shells run under `…/Claude Helper.app/Contents/MacOS/Claude Helper` →
 * `…/Claude.app/Contents/MacOS/Claude`. Both trees match by name (`claude`, `claude helper*`), so
 * the panel is refused even if it exports no env marker.
 *
 * Windows: there is no `ps`, so the table comes from a constant CIM `Win32_Process` query run by
 * `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive
 * -EncodedCommand …` via `spawnSync` with no shell (never resolved from cwd/PATH). Claude Code
 * (`claude.exe`) and the desktop app with its Electron helpers (`Claude.exe`) match by name as on
 * macOS, which also catches stripped-env new-console launches (`start`, `Start-Process`) whose
 * parent chain still leads back to the agent. If that read fails, times out, or does not contain
 * this process, the gate fails closed (`process-table:unreadable`) instead of trusting env +
 * isTTY alone. Windows never reparents orphans, so a parent PID whose process is newer than its
 * child (PID reuse) ends the walk.
 *
 * Limits (same-user processes cannot be fully distinguished): an agent that clears these env
 * markers AND detaches from the agent process tree (reparented to init/launchd; on Windows a
 * chain broken by an exited intermediate parent, or a process spawned by Task Scheduler
 * (`schtasks`) / WMI whose ancestry no longer leads to the agent) is not detected. On Windows a
 * same-user process can also inject input into the human's console (`WriteConsoleInput`,
 * `SendInput` to the console window) or point this process's `%SystemRoot%` at a fake
 * `powershell.exe`; both remain known limits. Terminal-emulator scripting (Terminal.app/iTerm
 * AppleScript, WezTerm `cli send-text`, kitty remote control) is outside this check; on macOS,
 * AppleScript control of another app needs a TCC Automation grant the human sees. Claude Code
 * user-level settings (`~/.claude/settings.json`) and a session started in bypass-permissions
 * mode are not visible to this process either, which is why the gate does not trust host
 * permission prompts at all.
 */

/** Env markers set by agent hosts for their tool subprocesses (observed in Claude Code). */
export const AGENT_HOST_ENV_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "AI_AGENT",
] as const;

/**
 * Env markers set inside terminal multiplexers whose panes other same-user processes can type
 * into (`send-keys` / `stuff` / `write-chars`) and read (`capture-pane` / `hardcopy`).
 */
export const MULTIPLEXER_ENV_MARKERS = ["TMUX", "STY", "ZELLIJ"] as const;

/**
 * Agent hosts by normalized basename: the Claude Code CLI (`claude`), the desktop app (`Claude`)
 * and its Electron helpers hosting the Terminal panel (`Claude Helper`, `Claude Helper
 * (Renderer)`, …).
 */
const isAgentHostName = (name: string) => name === "claude" || name.startsWith("claude helper");

/** Multiplexers: `tmux` (or a `tmux: server` title), `screen` / `SCREEN` / `screen-5.0.0`, `zellij`. */
const isMultiplexerName = (name: string) =>
  name === "tmux" ||
  name.startsWith("tmux:") ||
  name === "screen" ||
  /^screen-\d[\d.]*$/.test(name) ||
  name === "zellij";

const MAX_ANCESTRY = 64;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  /** Creation time (any monotonic unit, e.g. Windows FILETIME); used to detect PID reuse. */
  readonly started?: number;
}

/**
 * Returned by a process-table reader when ancestry could not be read on a platform where the
 * gate requires it (win32): detection fails closed with {@link UNREADABLE_REASON}.
 */
export const PROCESS_TABLE_UNREADABLE: unique symbol = Symbol("process-table-unreadable");

export type ProcessTableResult =
  | readonly ProcessRow[]
  | undefined
  | typeof PROCESS_TABLE_UNREADABLE;

/** Reason reported when the win32 ancestry read failed (fail closed). */
export const UNREADABLE_REASON = "process-table:unreadable";

const firstSet = (env: NodeJS.ProcessEnv, names: readonly string[]) =>
  names.find((name) => (env[name] ?? "") !== "");

/** First agent env marker that is set (any non-empty value), else undefined. */
export function agentEnvMarker(env: NodeJS.ProcessEnv): string | undefined {
  return firstSet(env, AGENT_HOST_ENV_MARKERS);
}

/** First multiplexer env marker that is set (any non-empty value), else undefined. */
export function multiplexerEnvMarker(env: NodeJS.ProcessEnv): string | undefined {
  return firstSet(env, MULTIPLEXER_ENV_MARKERS);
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

/** Lowercased executable basename without a trailing `.exe`. */
const basename = (comm: string) =>
  (comm.split(/[\\/]/).pop() ?? comm).toLowerCase().replace(/\.exe$/, "");

/**
 * Walk from `pid` (itself included) up the parent chain; return the normalized name of the first
 * agent-host or multiplexer ancestor, else undefined.
 */
export function agentAncestor(rows: readonly ProcessRow[], pid: number): string | undefined {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const seen = new Set<number>();
  let current = byPid.get(pid);
  for (let hop = 0; current && hop < MAX_ANCESTRY && !seen.has(current.pid); hop++) {
    seen.add(current.pid);
    const name = basename(current.comm);
    if (isAgentHostName(name) || isMultiplexerName(name)) return name;
    if (current.ppid <= 1) break;
    const parent = byPid.get(current.ppid);
    // Stale parent PID reused by a newer process (Windows does not reparent orphans).
    if (
      parent?.started !== undefined &&
      current.started !== undefined &&
      parent.started > current.started
    )
      break;
    current = parent;
  }
  return undefined;
}

/** Snapshot via `ps`; undefined where it is unavailable or fails (non-win32 only). */
function readPsTable(): ProcessRow[] | undefined {
  const res = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return undefined;
  return parsePsTable(res.stdout);
}

/**
 * Constant PowerShell script: every process as compact JSON `[{P,PP,N,X,C}]` (PID, parent PID,
 * Name, ExecutablePath, CreationDate as FILETIME UTC). Nothing is interpolated into it.
 */
export const WIN32_PROCESS_QUERY = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "@(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate" +
    " | ForEach-Object { [pscustomobject]@{P=[int64]$_.ProcessId;PP=[int64]$_.ParentProcessId;N=$_.Name;X=$_.ExecutablePath;" +
    "C=$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { $null })} }) | ConvertTo-Json -Compress",
].join("; ");

/**
 * Absolute `powershell.exe` under `%SystemRoot%` (never cwd/PATH). Undefined when SystemRoot is
 * not a plain drive-rooted path (relative, UNC, `..`, or odd characters).
 */
export function win32PowerShellPath(env: NodeJS.ProcessEnv): string | undefined {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "C:\\Windows";
  if (!/^[A-Za-z]:\\[^"*?<>|:/\r\n]*$/.test(root)) return undefined;
  if (root.split("\\").some((part) => part === "..")) return undefined;
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Arguments for the fixed CIM query; `-EncodedCommand` avoids any command-line quoting. */
export function win32PowerShellArgs(): string[] {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(WIN32_PROCESS_QUERY, "utf16le").toString("base64"),
  ];
}

const finiteNumber = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const nonEmpty = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

/**
 * Parse the JSON printed by {@link WIN32_PROCESS_QUERY} (array, or a lone object). Rows without
 * numeric PID / parent PID or any name are skipped; `comm` is ExecutablePath when known, else
 * Name. Undefined on malformed JSON.
 */
export function parseWin32ProcessTable(output: string): ProcessRow[] | undefined {
  let data: unknown;
  try {
    data = JSON.parse(output.replace(/^\uFEFF/, "").trim());
  } catch {
    return undefined;
  }
  const items: unknown[] | undefined = Array.isArray(data)
    ? data
    : data !== null && typeof data === "object"
      ? [data]
      : undefined;
  if (!items) return undefined;
  const rows: ProcessRow[] = [];
  for (const item of items) {
    if (item === null || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const pid = finiteNumber(rec.P);
    const ppid = finiteNumber(rec.PP);
    const comm = nonEmpty(rec.X) ?? nonEmpty(rec.N);
    if (pid === undefined || ppid === undefined || comm === undefined) continue;
    const started = finiteNumber(rec.C);
    rows.push(started === undefined ? { pid, ppid, comm } : { pid, ppid, comm, started });
  }
  return rows;
}

/** Minimal `spawnSync` surface used by the win32 reader (injectable in tests). */
export type Win32Exec = (
  file: string,
  args: readonly string[],
) => { status: number | null; stdout?: string | null; error?: Error };

const defaultWin32Exec: Win32Exec = (file, args) =>
  spawnSync(file, [...args], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

/**
 * Win32 process table via the fixed CIM query. Fails closed ({@link PROCESS_TABLE_UNREADABLE})
 * when SystemRoot is unusable, the binary errors / exits non-zero / times out, the JSON is
 * malformed, or the snapshot does not contain `pid` itself.
 */
export function readWin32ProcessTable(
  exec: Win32Exec = defaultWin32Exec,
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
): readonly ProcessRow[] | typeof PROCESS_TABLE_UNREADABLE {
  const file = win32PowerShellPath(env);
  if (!file) return PROCESS_TABLE_UNREADABLE;
  let res: ReturnType<Win32Exec>;
  try {
    res = exec(file, win32PowerShellArgs());
  } catch {
    return PROCESS_TABLE_UNREADABLE;
  }
  if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
    return PROCESS_TABLE_UNREADABLE;
  }
  const rows = parseWin32ProcessTable(res.stdout);
  if (!rows?.some((row) => row.pid === pid)) return PROCESS_TABLE_UNREADABLE;
  return rows;
}

/** Platform process table: CIM on win32 (fails closed), `ps` elsewhere (undefined if missing). */
export function readProcessTable(platform: NodeJS.Platform = process.platform): ProcessTableResult {
  return platform === "win32" ? readWin32ProcessTable() : readPsTable();
}

/**
 * Why this process cannot count as a human's own terminal (`env:<NAME>` or `process:<name>`),
 * else undefined. Agent env markers first, then multiplexer env markers; process ancestry
 * (agent hosts and multiplexers) catches `env -u` / `env -i` launches. A reader result of
 * {@link PROCESS_TABLE_UNREADABLE} (win32 read failure) is refused as {@link UNREADABLE_REASON}.
 */
export function detectAgentHost(
  env: NodeJS.ProcessEnv = process.env,
  table: () => ProcessTableResult = readProcessTable,
  pid: number = process.pid,
): string | undefined {
  const marker = agentEnvMarker(env) ?? multiplexerEnvMarker(env);
  if (marker) return `env:${marker}`;
  const rows = table();
  if (rows === PROCESS_TABLE_UNREADABLE) return UNREADABLE_REASON;
  const ancestor = rows ? agentAncestor(rows, pid) : undefined;
  return ancestor ? `process:${ancestor}` : undefined;
}

/** True when a `detectAgentHost` reason names a terminal multiplexer rather than an agent host. */
export function isMultiplexerReason(reason: string): boolean {
  if (reason.startsWith("env:"))
    return (MULTIPLEXER_ENV_MARKERS as readonly string[]).includes(reason.slice(4));
  return reason.startsWith("process:") && isMultiplexerName(reason.slice(8));
}

/** Next step for the human after an `approval_requires_human` refusal for `reason`. */
export function approvalHostHint(reason: string): string {
  if (reason === UNREADABLE_REASON) {
    return "Daftar proses Windows tidak bisa dibaca (powershell.exe di %SystemRoot%\\System32\\WindowsPowerShell\\v1.0 dengan Get-CimInstance Win32_Process gagal atau timeout), jadi tidak bisa dipastikan perintah ini bukan dijalankan agent. Pastikan Windows PowerShell dan layanan WMI (winmgmt) aktif, lalu jalankan ulang perintah ini (`approval mode` atau `unlock`) di jendela Windows Terminal/PowerShell Anda sendiri, bukan di Bash, input `!`, atau terminal panel Claude Code.";
  }
  return isMultiplexerReason(reason)
    ? "tmux/screen/zellij tidak diterima karena proses lain (termasuk agent) bisa mengetik ke pane Anda (send-keys/stuff) dan membaca isinya (capture-pane). Buka jendela terminal biasa (Terminal.app/iTerm/Windows Terminal) di luar tmux/screen/zellij, lalu jalankan ulang perintah ini (`approval mode` atau `unlock`) di sana."
    : "Jalankan ulang perintah ini (`approval mode` atau `unlock`) di jendela terminal Anda sendiri (Terminal.app/iTerm/Windows Terminal) di luar tmux/screen, bukan di Bash, input `!`, atau terminal panel Claude Code.";
}
