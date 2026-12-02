import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MASTER_MARKER, MASTER_PROMPT_FILE } from "../agents/entry-pointers.js";
import { BLOCK_END, BLOCK_START } from "../init/agents-md.js";
import { testAcl } from "../test-helpers/acl-probe.js";
import { doctorProbes } from "../test-helpers/doctor-probe.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  agentsReferences,
  checkAgentsReferences,
  checkHooks,
  checkThirdPartyMcp,
  type DeepProbe,
  type PingResult,
  pingHttpServer,
  pingStdioServer,
  shellQuote,
} from "./deep.js";
import { formatDoctorReport, runDoctor } from "./index.js";

let root: string;

type Calls = { stdio: string[]; http: string[] };

function fakeProbe(
  opts: {
    stdio?: PingResult;
    http?: PingResult;
    symbols?: Record<string, boolean | null>;
    onPath?: string[];
  } = {},
): DeepProbe & { calls: Calls } {
  const calls: Calls = { stdio: [], http: [] };
  return {
    calls,
    pingStdio: async (server) => {
      calls.stdio.push(server.command);
      return opts.stdio ?? { ok: true };
    },
    pingHttp: async (url) => {
      calls.http.push(url);
      return opts.http ?? { ok: true };
    },
    which: (program) =>
      (opts.onPath ?? ["node", "npx", "uvx"]).includes(program) ? `/usr/bin/${program}` : null,
    hasSymbol: async (_root, name) => opts.symbols?.[name] ?? null,
  };
}

async function project(agents = "# Fixture\n"): Promise<void> {
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(
    join(root, ".catenext/config.yaml"),
    JSON.stringify({ project_id: randomUUID(), repo_name: "fixture", schema_version: 1 }),
  );
  await writeFile(join(root, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nfixture master\n`);
  await writeFile(
    join(root, "AGENTS.md"),
    `${agents}\n${BLOCK_START}\nSee \`.catenext/skills/\` and \`GhostManaged\`.\n${BLOCK_END}\n`,
  );
}

async function mcpJson(servers: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
}

describe("doctor --deep", () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-deep-")));
  });

  afterEach(async () => {
    await rmTemp(root);
  });

  it("warns when a third-party MCP server fails to connect and AGENTS.md cites a missing class", async () => {
    await project(
      "# Fixture\n\nServices live in `src/services/` and `OrderService` handles orders.\n",
    );
    await mkdir(join(root, "src/services"), { recursive: true });
    await mcpJson({
      catenext: { command: "node", args: ["x"] },
      "code-review-graph": { command: "uvx", args: ["code-review-graph", "serve"] },
    });
    const probe = fakeProbe({
      stdio: { ok: false, reason: "exited (code 1) before answering" },
      symbols: { OrderService: false },
    });
    const run = (fix: boolean) =>
      runDoctor({
        cwd: root,
        version: "0.10.0",
        deep: true,
        fix,
        deepProbe: probe,
        ...testAcl,
        ...doctorProbes,
      });

    const report = await run(false);
    expect(report.ok).toBe(false);
    const graph = report.checks.find(({ id }) => id === "deep.mcp.code-review-graph");
    expect(graph).toMatchObject({ status: "warning", path: ".mcp.json" });
    expect(graph?.message).toContain("failed to connect");
    expect(graph?.fix).toBeUndefined();
    // Catenext's own entry is left to checkMcp, never spawned here.
    expect(probe.calls.stdio).toEqual(["/usr/bin/uvx"]);
    const agents = report.checks.filter(({ id }) => id === "deep.agents");
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ status: "warning", path: "AGENTS.md" });
    expect(agents[0]?.message).toContain('class "OrderService"');

    const fixed = await run(true);
    expect(fixed.checks.find(({ id }) => id === "deep.mcp.code-review-graph")?.fix).toBe(
      "claude mcp remove code-review-graph -s project",
    );
    const text = formatDoctorReport(fixed);
    expect(text).toContain("Copy-paste fixes");
    expect(text).toContain("git grep -n -F -- OrderService AGENTS.md");
  });

  it("skips deep probes unless --deep is passed", async () => {
    await project();
    await mcpJson({ broken: { command: "missing-binary" } });
    const probe = fakeProbe();
    const report = await runDoctor({
      cwd: root,
      version: "0.10.0",
      fix: true,
      deepProbe: probe,
      ...testAcl,
      ...doctorProbes,
    });
    expect(report.checks.some(({ id }) => id.startsWith("deep."))).toBe(false);
    expect(report.checks.some((check) => check.fix)).toBe(false);
    expect(probe.calls.stdio).toEqual([]);
  });

  it("classifies third-party MCP entries without spawning broken ones", async () => {
    await mcpJson({
      healthy: { command: "npx", args: ["-y", "server"] },
      missing: { command: "not-installed" },
      local: { command: "./bin/server.sh" },
      malformed: { command: 42 },
      off: { command: "npx", disabled: true },
      remote: { type: "http", url: "https://mcp.example.test/mcp" },
      badurl: { url: "ftp://x" },
      "it's": "nope",
    });
    const probe = fakeProbe({ http: { ok: false, reason: "connection failed" } });
    const byId = Object.fromEntries(
      (await checkThirdPartyMcp(root, probe)).map((f) => [f.id.slice("deep.mcp.".length), f]),
    );
    expect(byId.healthy?.status).toBe("ok");
    expect(byId.missing).toMatchObject({ status: "warning" });
    expect(byId.missing?.message).toContain('"not-installed" was not found');
    expect(byId.local?.status).toBe("warning");
    expect(byId.malformed?.status).toBe("warning");
    expect(byId.off?.status).toBe("skipped");
    expect(byId.remote?.message).toContain("unreachable over HTTP");
    expect(byId.badurl?.message).toContain("invalid http(s) url");
    expect(byId["it's"]?.fix).toBe(`claude mcp remove 'it'\\''s' -s project`);
    expect(probe.calls.stdio).toEqual(["/usr/bin/npx"]);
    expect(probe.calls.http).toEqual(["https://mcp.example.test/mcp"]);
  });

  it("reports unparsable or absent .mcp.json without echoing content", async () => {
    expect((await checkThirdPartyMcp(root, fakeProbe()))[0]?.status).toBe("skipped");
    await writeFile(join(root, ".mcp.json"), '{"mcpServers": {"x": "SECRET_TOKEN"');
    const [f] = await checkThirdPartyMcp(root, fakeProbe());
    expect(f?.status).toBe("warning");
    expect(f?.message).not.toContain("SECRET");
  });

  it("flags hooks whose program or script is missing", async () => {
    await mkdir(join(root, ".claude/hooks"), { recursive: true });
    await writeFile(join(root, ".claude/hooks/ok.sh"), "#!/bin/sh\n");
    await writeFile(
      join(root, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/ok.sh' },
                { type: "command", command: "node .claude/hooks/gone.js --flag" },
                { type: "command", command: "ghost-linter --check" },
              ],
            },
          ],
        },
      }),
    );
    const findings = await checkHooks(root, fakeProbe());
    expect(findings.map((f) => f.status)).toEqual(["warning", "warning"]);
    expect(findings[0]?.message).toContain(".claude/hooks/gone.js");
    expect(findings[1]?.message).toContain("ghost-linter");
    expect(findings[0]?.fix).toBe("git grep -n -F -- .claude/hooks/gone.js .claude/settings.json");
  });

  it("checks only user-authored AGENTS.md references", async () => {
    const md = [
      "Read `docs/guide.md`, `README.md`, `apps/**` and `catenext task approve <id>`.",
      "Classes: `UserService`, `README`, `NEEDS_REVIEW`.",
      "```",
      "`fenced/ignored.ts` `FencedClass`",
      "```",
      BLOCK_START,
      "`.catenext/skills/` `ManagedClass`",
      BLOCK_END,
    ].join("\n");
    expect(agentsReferences(md)).toEqual({
      paths: ["docs/guide.md", "README.md"],
      classes: ["UserService"],
    });

    await writeFile(join(root, "AGENTS.md"), md);
    await writeFile(join(root, "README.md"), "x");
    const findings = await checkAgentsReferences(
      root,
      fakeProbe({ symbols: { UserService: true } }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('path "docs/guide.md"');
  });

  it("treats unsearchable symbols as unknown, not missing", async () => {
    await writeFile(join(root, "AGENTS.md"), "Uses `PaymentGateway`.\n");
    const [f] = await checkAgentsReferences(root, fakeProbe());
    expect(f?.status).toBe("ok");
    expect(f?.message).toContain("1 not searchable");
  });

  it("quotes shell values only when needed", () => {
    expect(shellQuote("code-review-graph")).toBe("code-review-graph");
    expect(shellQuote("a b")).toBe("'a b'");
  });
});

describe("deep pingers (local only)", () => {
  const node = process.execPath;

  it("accepts a stdio server that answers initialize", async () => {
    const script =
      "process.stdin.once('data',()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{}})+'\\n'));setInterval(()=>{},1000)";
    expect(
      await pingStdioServer({ command: node, args: ["-e", script], env: {}, cwd: tmpdir() }, 5000),
    ).toEqual({ ok: true });
  });

  it("times out a silent stdio server and reports an early exit", async () => {
    const silent = await pingStdioServer(
      { command: node, args: ["-e", "setInterval(()=>{},1000)"], env: {}, cwd: tmpdir() },
      200,
    );
    expect(silent).toEqual({ ok: false, reason: "no initialize reply within 200 ms" });
    const exited = await pingStdioServer(
      { command: node, args: ["-e", "process.exit(3)"], env: {}, cwd: tmpdir() },
      5000,
    );
    expect(exited).toEqual({ ok: false, reason: "exited (code 3) before answering" });
    const missing = await pingStdioServer(
      { command: join(tmpdir(), `nope-${randomUUID()}`), args: [], env: {}, cwd: tmpdir() },
      5000,
    );
    expect(missing.ok).toBe(false);
  });

  it("treats non-5xx HTTP answers as reachable", async () => {
    let status = 401;
    const server = createServer((_req, res) => {
      res.statusCode = status;
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    try {
      expect(await pingHttpServer(url, 2000)).toEqual({ ok: true });
      status = 503;
      expect(await pingHttpServer(url, 2000)).toEqual({ ok: false, reason: "HTTP 503" });
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
});
