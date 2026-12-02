import { execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { resolveBin } from "../core/bin-resolve.js";
import { AGENTS_MD, BLOCK_END, BLOCK_START } from "../init/agents-md.js";
import { MCP_SERVER_KEYS } from "../init/mcp-entry.js";
import { readRepoFile } from "../init/repo-files.js";
import { type Finding, finding } from "./format.js";

/**
 * `doctor --deep`: probes beyond Catenext's own artifacts. Third-party MCP servers in `.mcp.json`
 * are pinged (MCP `initialize`), third-party Claude Code hooks are checked for missing programs or
 * scripts, and paths/classes cited in AGENTS.md are checked to still exist. Every probe is bounded
 * by a short timeout and nothing is ever written. Findings carry a copy-ready `fix` command that
 * `runDoctor` keeps only with `--fix`.
 */

export const MCP_JSON = ".mcp.json";
export const DEEP_TIMEOUT_MS = 5000;
const CLAUDE_SETTINGS = [".claude/settings.json", ".claude/settings.local.json"] as const;
const MAX_AGENTS_REFS = 60;

export type PingResult = { ok: true } | { ok: false; reason: string };

export type StdioServer = {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
};

/** Host probes for deep checks; injectable so tests never spawn or fetch real servers. */
export type DeepProbe = {
  pingStdio: (server: StdioServer, timeoutMs: number) => Promise<PingResult>;
  pingHttp: (url: string, timeoutMs: number) => Promise<PingResult>;
  /** Absolute path of a bare program on PATH (repo never searched), or null. */
  which: (program: string, root: string) => string | null;
  /** True/false when a type declaration was searched; null when search is unavailable. */
  hasSymbol: (root: string, name: string) => Promise<boolean | null>;
  timeoutMs?: number;
};

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "catenext-doctor", version: "0" },
  },
};

/** Spawn a stdio MCP server, send `initialize`, wait for the reply; always kills the child. */
export function pingStdioServer(server: StdioServer, timeoutMs: number): Promise<PingResult> {
  return new Promise((done) => {
    let settled = false;
    let buffer = "";
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (result: PingResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill();
      } catch {
        // already gone
      }
      done(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, reason: `no initialize reply within ${timeoutMs} ms` }),
      timeoutMs,
    );
    try {
      child = spawn(server.command, server.args, {
        cwd: server.cwd,
        env: { ...process.env, ...server.env },
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      finish({ ok: false, reason: "cannot start the server command" });
      return;
    }
    child.on("error", () => finish({ ok: false, reason: "cannot start the server command" }));
    child.on("close", (code) =>
      finish({ ok: false, reason: `exited (code ${code ?? "signal"}) before answering` }),
    );
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1_000_000) buffer = buffer.slice(-100_000);
      for (const line of buffer.split("\n")) {
        try {
          const msg = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
          if (msg && msg.id === 1) {
            finish(
              msg.error === undefined
                ? { ok: true }
                : { ok: false, reason: "initialize returned a JSON-RPC error" },
            );
            return;
          }
        } catch {
          // partial line or log noise
        }
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.write(`${JSON.stringify(INITIALIZE)}\n`);
  });
}

/** POST `initialize` to an HTTP/SSE MCP endpoint; any non-5xx answer means reachable. */
export async function pingHttpServer(url: string, timeoutMs: number): Promise<PingResult> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(INITIALIZE),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    return res.status >= 500 ? { ok: false, reason: `HTTP ${res.status}` } : { ok: true };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return {
      ok: false,
      reason: timedOut ? `no answer within ${timeoutMs} ms` : "connection failed",
    };
  }
}

function gitHasSymbol(root: string, name: string): Promise<boolean | null> {
  const git = resolveBin("git", { cwd: root, exclude: [root] });
  if (!git) return Promise.resolve(null);
  const pattern = `(class|interface|struct|enum|trait|record|object|type|protocol)[[:space:]]+${name}([^A-Za-z0-9_]|$)`;
  return new Promise((done) =>
    execFile(
      git,
      ["grep", "-q", "-E", "-e", pattern, "--", "."],
      { cwd: root, timeout: DEEP_TIMEOUT_MS, windowsHide: true },
      (error) => {
        if (!error) return done(true);
        // git grep exits 1 for "no match"; anything else (not a repo, timeout) is unknown.
        done((error as { code?: unknown }).code === 1 ? false : null);
      },
    ),
  );
}

export const defaultDeepProbe: DeepProbe = {
  pingStdio: pingStdioServer,
  pingHttp: pingHttpServer,
  which: (program, root) => resolveBin(program, { cwd: root, exclude: [root] }),
  hasSymbol: gitHasSymbol,
};

/** POSIX single-quote a value for copy-paste commands. */
export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function withFix(f: Finding, fix: string): Finding {
  return { ...f, fix };
}

/** Repo-relative path inside root, or null for absolute/escaping paths. */
function insideRoot(root: string, path: string): string | null {
  if (isAbsolute(path)) return null;
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return target;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isPathLike = (program: string) => program.includes("/") || program.includes("\\");

/** Ping every third-party server in `.mcp.json`; Catenext's own entries are checked by `checkMcp`. */
export async function checkThirdPartyMcp(root: string, probe: DeepProbe): Promise<Finding[]> {
  const timeoutMs = probe.timeoutMs ?? DEEP_TIMEOUT_MS;
  let source: string | null;
  try {
    source = await readRepoFile(root, MCP_JSON);
  } catch {
    return [finding("deep.mcp", "warning", "Cannot read .mcp.json. Review it manually.", MCP_JSON)];
  }
  if (source === null) return [finding("deep.mcp", "skipped", "No .mcp.json in this project.")];
  let servers: unknown;
  try {
    servers = (JSON.parse(source) as { mcpServers?: unknown })?.mcpServers;
  } catch {
    // Never echo parser errors: configs may contain credentials.
    return [
      finding("deep.mcp", "warning", "Cannot parse .mcp.json. Review it manually.", MCP_JSON),
    ];
  }
  if (!isRecord(servers)) return [finding("deep.mcp", "skipped", "No servers in .mcp.json.")];
  const managed = new Set<string>(Object.values(MCP_SERVER_KEYS));
  const names = Object.keys(servers).filter((name) => !managed.has(name));
  if (!names.length)
    return [finding("deep.mcp", "ok", "No third-party MCP servers in .mcp.json.", MCP_JSON)];

  return Promise.all(
    names.map(async (name): Promise<Finding> => {
      const id = `deep.mcp.${name}`;
      const entry = servers[name];
      const removeFix = `claude mcp remove ${shellQuote(name)} -s project`;
      const warn = (message: string) =>
        withFix(finding(id, "warning", message, MCP_JSON), removeFix);
      if (!isRecord(entry))
        return warn(`MCP server "${name}" is not an object; clients cannot load it.`);
      if (entry.disabled === true)
        return finding(id, "skipped", `MCP server "${name}" is disabled.`, MCP_JSON);
      if (typeof entry.url === "string") {
        let url: URL;
        try {
          url = new URL(entry.url);
          if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
        } catch {
          return warn(`MCP server "${name}" has an invalid http(s) url.`);
        }
        const ping = await probe.pingHttp(url.href, timeoutMs);
        return ping.ok
          ? finding(id, "ok", `MCP server "${name}" answered over HTTP.`, MCP_JSON)
          : warn(`MCP server "${name}" is unreachable over HTTP (${ping.reason}).`);
      }
      const { command, args = [], env = {} } = entry;
      if (
        typeof command !== "string" ||
        !command.trim() ||
        !Array.isArray(args) ||
        !args.every((a) => typeof a === "string") ||
        !isRecord(env) ||
        !Object.values(env).every((v) => typeof v === "string")
      ) {
        return warn(
          `MCP server "${name}" has no valid command/args/env or url; clients cannot start it.`,
        );
      }
      let program: string | null;
      if (isAbsolute(command)) program = (await exists(command)) ? command : null;
      else if (isPathLike(command)) {
        const local = insideRoot(root, command);
        program = local && (await exists(local)) ? local : null;
      } else program = probe.which(command, root);
      if (!program) return warn(`MCP server "${name}" command "${command}" was not found.`);
      const ping = await probe.pingStdio(
        { command: program, args: args as string[], env: env as Record<string, string>, cwd: root },
        timeoutMs,
      );
      return ping.ok
        ? finding(id, "ok", `MCP server "${name}" answered initialize.`, MCP_JSON)
        : warn(`MCP server "${name}" failed to connect (${ping.reason}).`);
    }),
  );
}

const SCRIPT_EXT = /\.(?:[cm]?js|ts|py|sh|bash|rb|pl|ps1)$/i;

function hookTokens(command: string, root: string): string[] {
  return command
    .replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, root)
    .split(/\s+/)
    .map((t) => t.replace(/["']/g, ""))
    .filter(Boolean);
}

/** Hook commands from a Claude settings `hooks` object (event → matchers → hooks). */
function hookCommands(hooks: unknown): string[] {
  const out: string[] = [];
  if (!isRecord(hooks)) return out;
  for (const matchers of Object.values(hooks)) {
    if (!Array.isArray(matchers)) continue;
    for (const matcher of matchers) {
      if (!isRecord(matcher) || !Array.isArray(matcher.hooks)) continue;
      for (const hook of matcher.hooks)
        if (isRecord(hook) && typeof hook.command === "string") out.push(hook.command);
    }
  }
  return out;
}

async function missingHookPart(
  command: string,
  root: string,
  probe: DeepProbe,
): Promise<string | null> {
  const tokens = hookTokens(command, root);
  // Skip leading VAR=value assignments.
  const start = tokens.findIndex((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
  if (start === -1) return null;
  const [program, ...rest] = tokens.slice(start);
  if (!program || /[$`|&;<>()*]/.test(program)) return null;
  if (isPathLike(program)) {
    const target = isAbsolute(program) ? program : insideRoot(root, program);
    if (target && !(await exists(target))) return program;
  } else if (!probe.which(program, root)) return program;
  for (const token of rest) {
    if (!SCRIPT_EXT.test(token) || /[$`*]/.test(token)) continue;
    const target = isAbsolute(token) ? token : insideRoot(root, token);
    if (target && !(await exists(target))) return token;
  }
  return null;
}

/** Report hooks in Claude Code settings whose program or script no longer exists. */
export async function checkHooks(root: string, probe: DeepProbe): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const path of CLAUDE_SETTINGS) {
    let parsed: unknown;
    try {
      const source = await readRepoFile(root, path);
      if (source === null) continue;
      parsed = JSON.parse(source);
    } catch {
      continue; // parse/read errors are reported by the settings checks
    }
    const commands = hookCommands(isRecord(parsed) ? parsed.hooks : undefined);
    let broken = 0;
    for (const command of commands) {
      const missing = await missingHookPart(command, root, probe);
      if (!missing) continue;
      broken++;
      const shown = missing.startsWith(root) ? relative(root, missing) : missing;
      out.push(
        withFix(
          finding(
            "deep.hooks",
            "warning",
            `Hook references "${shown}", which was not found; the hook will fail.`,
            path,
          ),
          `git grep -n -F -- ${shellQuote(shown)} ${path}`,
        ),
      );
    }
    if (commands.length && !broken)
      out.push(finding("deep.hooks", "ok", `${commands.length} hook command(s) resolve.`, path));
  }
  return out.length ? out : [finding("deep.hooks", "skipped", "No Claude Code hooks configured.")];
}

const FILE_EXT =
  /\.(?:md|mdx|txt|[cm]?[jt]sx?|json|ya?ml|toml|py|go|rs|java|kt|kts|cs|php|rb|swift|dart|sh|sql|css|scss|html|vue|svelte|prisma|proto|gradle|xml|lock)$/i;
const CLASS_NAME = /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+$/;

/** Inline code spans from user-authored AGENTS.md text (Catenext block and fences removed). */
export function agentsReferences(markdown: string): { paths: string[]; classes: string[] } {
  const blockStart = markdown.indexOf(BLOCK_START);
  const blockEnd = markdown.indexOf(BLOCK_END, blockStart);
  const user =
    blockStart !== -1 && blockEnd !== -1
      ? markdown.slice(0, blockStart) + markdown.slice(blockEnd + BLOCK_END.length)
      : markdown;
  const text = user.replace(/^(```|~~~)[\s\S]*?^\1/gm, "");
  const paths = new Set<string>();
  const classes = new Set<string>();
  for (const [, raw] of text.matchAll(/`([^`\n]+)`/g)) {
    const token = (raw ?? "").trim().replace(/^\.\//, "");
    if (!token || /[\s<>*?{}[\]|$~]|:\/\/|^-/.test(token)) continue;
    if (CLASS_NAME.test(token)) classes.add(token);
    else if ((token.includes("/") && /^[\w.@/-]+$/.test(token)) || FILE_EXT.test(token))
      paths.add(token.replace(/\/$/, ""));
  }
  return { paths: [...paths], classes: [...classes] };
}

/** Report paths and class names cited in AGENTS.md that no longer exist in the repo. */
export async function checkAgentsReferences(root: string, probe: DeepProbe): Promise<Finding[]> {
  let source: string | null;
  try {
    source = await readRepoFile(root, AGENTS_MD);
  } catch {
    return [finding("deep.agents", "skipped", "Cannot read AGENTS.md.", AGENTS_MD)];
  }
  if (source === null) return [finding("deep.agents", "skipped", "No AGENTS.md in this project.")];
  const { paths, classes } = agentsReferences(source);
  const refs = [
    ...paths.map((p) => ({ kind: "path" as const, value: p })),
    ...classes.map((c) => ({ kind: "class" as const, value: c })),
  ].slice(0, MAX_AGENTS_REFS);
  const out: Finding[] = [];
  let unknown = 0;
  for (const { kind, value } of refs) {
    let present: boolean | null;
    if (kind === "path") {
      const target = insideRoot(root, value);
      present = target ? await exists(target) : null;
    } else present = await probe.hasSymbol(root, value);
    if (present === null) unknown++;
    if (present !== false) continue;
    out.push(
      withFix(
        finding(
          "deep.agents",
          "warning",
          kind === "path"
            ? `AGENTS.md cites path "${value}", which does not exist.`
            : `AGENTS.md cites class "${value}", which is not declared in the repo.`,
          AGENTS_MD,
        ),
        `git grep -n -F -- ${shellQuote(value)} ${AGENTS_MD}`,
      ),
    );
  }
  if (out.length) return out;
  if (!refs.length)
    return [finding("deep.agents", "ok", "AGENTS.md cites no repo paths or classes.", AGENTS_MD)];
  return [
    finding(
      "deep.agents",
      "ok",
      `AGENTS.md references resolve (${refs.length - unknown} checked${unknown ? `, ${unknown} not searchable` : ""}).`,
      AGENTS_MD,
    ),
  ];
}

export async function checkDeep(
  root: string,
  probe: DeepProbe = defaultDeepProbe,
): Promise<Finding[]> {
  const [mcp, hooks, agents] = await Promise.all([
    checkThirdPartyMcp(root, probe),
    checkHooks(root, probe),
    checkAgentsReferences(root, probe),
  ]);
  return [...mcp, ...hooks, ...agents];
}
