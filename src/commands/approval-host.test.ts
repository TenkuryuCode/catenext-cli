import { describe, expect, it } from "vitest";
import {
  agentAncestor,
  agentEnvMarker,
  approvalHostHint,
  detectAgentHost,
  isMultiplexerReason,
  multiplexerEnvMarker,
  PROCESS_TABLE_UNREADABLE,
  parsePsTable,
  parseWin32ProcessTable,
  readProcessTable,
  readWin32ProcessTable,
  UNREADABLE_REASON,
  WIN32_PROCESS_QUERY,
  type Win32Exec,
  win32PowerShellArgs,
  win32PowerShellPath,
} from "./approval-host.js";

const none = () => undefined;

describe("agent-host detection (approval_requires_human)", () => {
  it("flags any non-empty agent env marker, whatever its value", () => {
    expect(agentEnvMarker({})).toBeUndefined();
    expect(agentEnvMarker({ CLAUDECODE: "" })).toBeUndefined();
    expect(agentEnvMarker({ CLAUDECODE: "1" })).toBe("CLAUDECODE");
    expect(agentEnvMarker({ CLAUDECODE: "true" })).toBe("CLAUDECODE");
    expect(agentEnvMarker({ CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe("CLAUDE_CODE_ENTRYPOINT");
    expect(agentEnvMarker({ AI_AGENT: "x" })).toBe("AI_AGENT");
    expect(detectAgentHost({ CLAUDECODE: "1" }, none)).toBe("env:CLAUDECODE");
  });

  it("ignores npm/npx/pnpm launcher env on its own (invocation spelling is irrelevant)", () => {
    const launcher = { npm_command: "exec", npm_execpath: "/x/npx-cli.js", PNPM_HOME: "/p" };
    expect(detectAgentHost(launcher, none)).toBeUndefined();
    expect(detectAgentHost({ ...launcher, CLAUDECODE: "1" }, none)).toBe("env:CLAUDECODE");
  });

  it("finds a Claude ancestor even when env markers were stripped (env -u / env -i)", () => {
    const table = parsePsTable(
      [
        "    1     0 /sbin/launchd",
        "  500     1 /Applications/Claude.app/Contents/MacOS/Claude",
        "  600   500 /Users/u/Library/Application Support/Claude/claude-code/claude.app/Contents/MacOS/claude",
        "  700   600 /bin/zsh",
        "  800   700 node",
        "  900   800 /usr/local/bin/node",
      ].join("\n"),
    );
    expect(table).toHaveLength(6);
    expect(agentAncestor(table, 900)).toBe("claude");
    expect(detectAgentHost({}, () => table, 900)).toBe("process:claude");
  });

  it("does not flag a human terminal tree, and survives cycles or a missing ps", () => {
    const human = parsePsTable(
      [
        "  1   0 /sbin/launchd",
        "  2   1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
        "  3   2 login",
        "  4   3 -zsh",
        "  5   4 node",
      ].join("\n"),
    );
    expect(detectAgentHost({}, () => human, 5)).toBeUndefined();
    const cycle = [
      { pid: 10, ppid: 11, comm: "node" },
      { pid: 11, ppid: 10, comm: "sh" },
    ];
    expect(agentAncestor(cycle, 10)).toBeUndefined();
    expect(detectAgentHost({}, none)).toBeUndefined();
  });

  it("does not flag plain Terminal.app or iTerm2 with typical terminal env (legit human path)", () => {
    const termEnv = {
      TERM_PROGRAM: "Apple_Terminal",
      TERM: "xterm-256color",
      TERM_SESSION_ID: "w0t0p0:abc",
      SHELL: "/bin/zsh",
    };
    const terminal = parsePsTable(
      [
        "    1     0 /sbin/launchd",
        "  210     1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
        "  211   210 login",
        "  212   211 -zsh",
        "  213   212 /opt/homebrew/bin/node",
      ].join("\n"),
    );
    expect(detectAgentHost(termEnv, () => terminal, 213)).toBeUndefined();
    const iterm = parsePsTable(
      [
        "    1     0 /sbin/launchd",
        "  300     1 /Applications/iTerm.app/Contents/MacOS/iTerm2",
        "  301   300 /Applications/iTerm.app/Contents/MacOS/iTermServer-3.5.0",
        "  302   301 /usr/bin/login",
        "  303   302 -zsh",
        "  304   303 node",
      ].join("\n"),
    );
    expect(detectAgentHost({ TERM_PROGRAM: "iTerm.app" }, () => iterm, 304)).toBeUndefined();
    // A tmux *client* elsewhere in the same Terminal.app window tree is not an ancestor.
    const withClient = [...terminal, { pid: 220, ppid: 212, comm: "tmux" }];
    expect(detectAgentHost(termEnv, () => withClient, 213)).toBeUndefined();
  });
});

describe("terminal multiplexers (send-keys / capture-pane injection)", () => {
  it("refuses when $TMUX is set (tmux pane), any non-empty value", () => {
    expect(multiplexerEnvMarker({ TMUX: "" })).toBeUndefined();
    expect(multiplexerEnvMarker({ TMUX: "/private/tmp/tmux-501/default,4242,0" })).toBe("TMUX");
    const reason = detectAgentHost({ TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3" }, none);
    expect(reason).toBe("env:TMUX");
    expect(isMultiplexerReason("env:TMUX")).toBe(true);
  });

  it("refuses when $STY is set (GNU screen session)", () => {
    expect(multiplexerEnvMarker({ STY: "12345.ttys004.host" })).toBe("STY");
    expect(detectAgentHost({ STY: "12345.ttys004.host", WINDOW: "0" }, none)).toBe("env:STY");
    expect(detectAgentHost({ ZELLIJ: "0" }, none)).toBe("env:ZELLIJ");
  });

  it("agent markers win over multiplexer markers in the reported reason", () => {
    expect(detectAgentHost({ TMUX: "/t,1,0", CLAUDECODE: "1" }, none)).toBe("env:CLAUDECODE");
  });

  it("finds a tmux server ancestor when $TMUX was stripped (env -u TMUX)", () => {
    const table = parsePsTable(
      [
        "    1     0 /sbin/launchd",
        "  400     1 /opt/homebrew/bin/tmux",
        "  401   400 -zsh",
        "  402   401 node",
      ].join("\n"),
    );
    expect(agentAncestor(table, 402)).toBe("tmux");
    const reason = detectAgentHost({}, () => table, 402);
    expect(reason).toBe("process:tmux");
    expect(isMultiplexerReason(reason ?? "")).toBe(true);
    // Linux tmux server title and GNU screen server spellings.
    const linux = [
      { pid: 2, ppid: 1, comm: "tmux: server" },
      { pid: 3, ppid: 2, comm: "bash" },
    ];
    expect(agentAncestor(linux, 3)).toBe("tmux: server");
    for (const comm of ["SCREEN", "/usr/bin/screen", "/opt/homebrew/bin/screen-5.0.0", "zellij"]) {
      const rows = [
        { pid: 2, ppid: 1, comm },
        { pid: 3, ppid: 2, comm: "bash" },
        { pid: 4, ppid: 3, comm: "node" },
      ];
      expect(isMultiplexerReason(detectAgentHost({}, () => rows, 4) ?? "")).toBe(true);
    }
    // Names that merely contain "screen"/"tmux" are not multiplexers.
    const lookalike = [
      { pid: 2, ppid: 1, comm: "/usr/sbin/screencapture" },
      { pid: 3, ppid: 2, comm: "tmuxinator-helper" },
      { pid: 4, ppid: 3, comm: "node" },
    ];
    expect(detectAgentHost({}, () => lookalike, 4)).toBeUndefined();
  });

  it("explains how to approve from a plain terminal window instead", () => {
    for (const reason of ["env:TMUX", "env:STY", "process:tmux", "process:screen"]) {
      const hint = approvalHostHint(reason);
      expect(hint).toContain("tmux/screen");
      expect(hint).toContain("send-keys");
      expect(hint).toMatch(/jendela terminal biasa \(Terminal\.app\/iTerm/);
    }
    expect(approvalHostHint("env:CLAUDECODE")).toContain("terminal panel Claude Code");
    expect(isMultiplexerReason("process:claude")).toBe(false);
  });
});

describe("Claude Code desktop (macOS) process trees", () => {
  // Observed 2026-11 with `ps -A -o pid=,ppid=,comm=` on Claude Code desktop 2.1.331.
  const desktop = [
    "    1     0 /sbin/launchd",
    "89711     1 /Applications/Claude.app/Contents/MacOS/Claude",
    "90267 89711 /Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper",
    "14997 90267 /bin/zsh",
    "15100 14997 node",
    "14974 89711 /Applications/Claude.app/Contents/Helpers/disclaimer",
    "14975 14974 /Users/u/Library/Application Support/Claude/claude-code/2.1.331/5cdc5c10ac5c/claude.app/Contents/MacOS/claude",
    "24180 14975 /bin/zsh",
    "24181 24180 node",
  ].join("\n");

  it("refuses a Terminal-panel shell (zsh → Claude Helper → Claude) without env markers", () => {
    const rows = parsePsTable(desktop);
    expect(agentAncestor(rows, 15100)).toBe("claude helper");
    expect(detectAgentHost({ TERM: "xterm-256color" }, () => rows, 15100)).toBe(
      "process:claude helper",
    );
    // Still caught via the app itself if the helper row is missing from the snapshot.
    const noHelper = rows.filter((row) => row.pid !== 90267);
    const orphan = noHelper.map((row) => (row.pid === 14997 ? { ...row, ppid: 89711 } : row));
    expect(detectAgentHost({}, () => orphan, 15100)).toBe("process:claude");
  });

  it("refuses agent Bash / `!` input (… → claude → disclaimer → Claude) without env markers", () => {
    const rows = parsePsTable(desktop);
    expect(detectAgentHost({}, () => rows, 24181)).toBe("process:claude");
    expect(approvalHostHint("process:claude")).toContain("input `!`");
  });

  it("matches Electron helper variants and Windows .exe names", () => {
    for (const comm of [
      "Claude Helper (Renderer)",
      "Claude Helper (GPU)",
      "C:\\Program Files\\Claude\\Claude.exe",
      "claude.exe",
    ]) {
      const rows = [
        { pid: 2, ppid: 1, comm },
        { pid: 3, ppid: 2, comm: "node" },
      ];
      expect(detectAgentHost({}, () => rows, 3)).toMatch(/^process:claude/);
    }
  });
});

describe("Windows process ancestry (CIM Win32_Process, fail closed)", () => {
  const SELF = 7100;
  const cim = (rows: Array<Record<string, unknown>>) => JSON.stringify(rows);
  // Shaped like the WIN32_PROCESS_QUERY output (P, PP, N, X, C = FILETIME UTC).
  const desktopAgent = cim([
    { P: 4, PP: 0, N: "System", X: null, C: null },
    { P: 1200, PP: 1100, N: "explorer.exe", X: "C:\\Windows\\explorer.exe", C: 100 },
    {
      P: 5000,
      PP: 1200,
      N: "Claude.exe",
      X: "C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1.0.0\\Claude.exe",
      C: 200,
    },
    { P: 5100, PP: 5000, N: "claude.exe", X: "C:\\Users\\u\\.local\\bin\\claude.exe", C: 300 },
    { P: 6000, PP: 5100, N: "pwsh.exe", X: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", C: 400 },
    // `start` / Start-Process: new console, env stripped, parent chain intact.
    { P: 6500, PP: 6000, N: "cmd.exe", X: "C:\\Windows\\System32\\cmd.exe", C: 500 },
    { P: SELF, PP: 6500, N: "node.exe", X: "C:\\Program Files\\nodejs\\node.exe", C: 600 },
  ]);
  const humanConsole = cim([
    { P: 1200, PP: 1100, N: "explorer.exe", X: "C:\\Windows\\explorer.exe", C: 100 },
    { P: 3000, PP: 1200, N: "WindowsTerminal.exe", X: null, C: 200 },
    { P: 3100, PP: 3000, N: "OpenConsole.exe", X: null, C: 300 },
    {
      P: 3200,
      PP: 3000,
      N: "powershell.exe",
      X: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      C: 310,
    },
    { P: SELF, PP: 3200, N: "node.exe", X: "C:\\Program Files\\nodejs\\node.exe", C: 400 },
    // An unrelated Claude Code elsewhere on the desktop is not an ancestor.
    { P: 5100, PP: 1200, N: "claude.exe", X: null, C: 150 },
  ]);
  const ok =
    (stdout: string): Win32Exec =>
    () => ({ status: 0, stdout });

  it("parses CIM JSON (array or lone object, BOM, Name fallback, junk rows skipped)", () => {
    const rows = parseWin32ProcessTable(`\uFEFF${desktopAgent}\r\n`);
    expect(rows).toHaveLength(7);
    expect(rows?.find((r) => r.pid === 4)).toEqual({ pid: 4, ppid: 0, comm: "System" });
    expect(rows?.find((r) => r.pid === 5000)?.started).toBe(200);
    expect(parseWin32ProcessTable('{"P":9,"PP":1,"N":"node.exe","X":null,"C":5}')).toEqual([
      { pid: 9, ppid: 1, comm: "node.exe", started: 5 },
    ]);
    const junk = cim([
      { P: "9", PP: 1, N: "x" },
      { P: 9, PP: 1 },
      { P: 9, PP: 1, N: "" },
    ]);
    expect(parseWin32ProcessTable(junk)).toEqual([]);
    expect(parseWin32ProcessTable("not json")).toBeUndefined();
    expect(parseWin32ProcessTable("")).toBeUndefined();
    expect(parseWin32ProcessTable("42")).toBeUndefined();
  });

  it("refuses an agent ancestor (claude.exe / Claude.exe) even from a stripped-env new console", () => {
    const table = readWin32ProcessTable(ok(desktopAgent), {}, SELF);
    expect(table).not.toBe(PROCESS_TABLE_UNREADABLE);
    expect(detectAgentHost({}, () => table, SELF)).toBe("process:claude");
    // Terminal panel: shell directly under the desktop app's Electron process.
    const panel = cim([
      { P: 5000, PP: 1, N: "Claude.exe", X: "C:\\Program Files\\Claude\\Claude.exe", C: 1 },
      { P: 5200, PP: 5000, N: "powershell.exe", X: null, C: 2 },
      { P: SELF, PP: 5200, N: "node.exe", X: null, C: 3 },
    ]);
    const panelTable = () => readWin32ProcessTable(ok(panel), {}, SELF);
    expect(detectAgentHost({}, panelTable, SELF)).toBe("process:claude");
  });

  it("allows a clean Windows Terminal / PowerShell console ancestor", () => {
    const table = readWin32ProcessTable(ok(humanConsole), {}, SELF);
    expect(detectAgentHost({ WT_SESSION: "abc" }, () => table, SELF)).toBeUndefined();
  });

  it("stops at a reused parent PID (parent newer than child) instead of walking into it", () => {
    const reused = cim([
      { P: 5100, PP: 1, N: "claude.exe", X: null, C: 900 },
      { P: SELF, PP: 5100, N: "node.exe", X: null, C: 600 },
    ]);
    const table = () => readWin32ProcessTable(ok(reused), {}, SELF);
    expect(detectAgentHost({}, table, SELF)).toBeUndefined();
  });

  it("fails closed when the ancestry read fails, times out, or is implausible", () => {
    const failures: Win32Exec[] = [
      () => ({ status: 1, stdout: "" }),
      () => ({
        status: null,
        stdout: null,
        error: new Error("spawnSync powershell.exe ETIMEDOUT"),
      }),
      () => {
        throw new Error("ENOENT");
      },
      ok("garbage"),
      ok(cim([{ P: 1, PP: 0, N: "x.exe" }])), // own PID missing from the snapshot
    ];
    for (const exec of failures) {
      const table = readWin32ProcessTable(exec, {}, SELF);
      expect(table).toBe(PROCESS_TABLE_UNREADABLE);
      expect(detectAgentHost({}, () => table, SELF)).toBe(UNREADABLE_REASON);
    }
    // Env markers are still reported first when present.
    expect(detectAgentHost({ CLAUDECODE: "1" }, () => PROCESS_TABLE_UNREADABLE)).toBe(
      "env:CLAUDECODE",
    );
    const hint = approvalHostHint(UNREADABLE_REASON);
    expect(hint).toContain("Get-CimInstance");
    expect(hint).toContain("terminal panel Claude Code");
    expect(isMultiplexerReason(UNREADABLE_REASON)).toBe(false);
  });

  it("runs only %SystemRoot%\\...\\powershell.exe with fixed no-profile args (never PATH/cwd)", () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const spy: Win32Exec = (file, args) => {
      calls.push({ file, args });
      return { status: 0, stdout: humanConsole };
    };
    readWin32ProcessTable(spy, { SystemRoot: "D:\\WINDOWS", PATH: ".;C:\\evil" }, SELF);
    readWin32ProcessTable(spy, {}, SELF);
    expect(calls.map((c) => c.file)).toEqual([
      "D:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ]);
    const args = calls[0]?.args ?? [];
    expect(args).toEqual(win32PowerShellArgs());
    expect(args).toContain("-NoProfile");
    expect(args).toContain("-NonInteractive");
    const encoded = args[args.indexOf("-EncodedCommand") + 1] ?? "";
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(WIN32_PROCESS_QUERY);
    expect(WIN32_PROCESS_QUERY).toContain("Get-CimInstance -ClassName Win32_Process");
    // Unusable SystemRoot (relative, UNC, traversal, quoting) → no exec, fail closed.
    const bad = ["Windows", ".\\Windows", "\\\\host\\share", "C:\\x\\..\\evil", 'C:\\W"&calc'];
    for (const SystemRoot of bad) {
      expect(win32PowerShellPath({ SystemRoot })).toBeUndefined();
      const before = calls.length;
      expect(readWin32ProcessTable(spy, { SystemRoot }, SELF)).toBe(PROCESS_TABLE_UNREADABLE);
      expect(calls).toHaveLength(before);
    }
  });

  it("keeps non-win32 behaviour: a missing ps table is not a refusal", () => {
    expect(detectAgentHost({}, () => undefined)).toBeUndefined();
    if (process.platform !== "win32") {
      expect(readProcessTable("linux")).not.toBe(PROCESS_TABLE_UNREADABLE);
    }
  });
});
