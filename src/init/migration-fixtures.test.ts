import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

/**
 * Migration fixtures: a repo set up by an OLDER catenext is rewritten to look like that old
 * setup, then upgraded with `sync --yes`. Each fixture asserts (a) dry-run preview lists exactly
 * the files that the real run writes, (b) the expected upgraded content, (c) user-owned content
 * survives, and (d) a second sync is a no-op.
 */
const h = createStdioHarness("catenext-migrate-");

beforeAll(() => h.setupAll({ withGitTemplate: true }));
beforeEach(() => h.setupEach({ cloneGitTemplate: true }));
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

const P = ["--platform", "claude-code"];
const MCP = ".mcp.json";
const SHARED = ".claude/settings.json";
const LOCAL = ".claude/settings.local.json";
const BE = ".claude/agents/be.md";
const ORCH = ".claude/agents/orchestrator.md";

const abs = (path: string) => join(h.root, path);
const read = (path: string) => readFile(abs(path), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: test helper reads arbitrary JSON shapes
const readJson = async (path: string) => JSON.parse(await read(path)) as Record<string, any>;
const write = async (path: string, text: string) => {
  await mkdir(dirname(abs(path)), { recursive: true });
  await writeFile(abs(path), text);
};
const writeJson = (path: string, value: unknown) =>
  write(path, `${JSON.stringify(value, null, 2)}\n`);

interface SyncReport {
  ok: boolean;
  applied: boolean;
  files: { path: string; action?: string }[];
}
const report = (args: string[]) => {
  const result = h.runCli(["sync", ...P, ...args, "--json"]);
  return { status: result.status, report: JSON.parse(result.stdout) as SyncReport };
};
const paths = (r: SyncReport) => r.files.map((f) => f.path).sort();

async function snapshot() {
  const out: Record<string, string> = {};
  for (const p of [MCP, SHARED, LOCAL, BE, ORCH, "AGENTS.md", "CLAUDE.md", "CATENEXT.md"]) {
    out[p] = await read(p).catch(() => "<missing>");
  }
  return out;
}

/** Run the upgrade and assert preview == applied, no write on dry-run, idempotent afterwards. */
async function upgrade(args: string[] = []) {
  const before = await snapshot();
  const dry = report(["--dry-run", ...args]);
  expect(await snapshot()).toEqual(before); // dry-run never writes
  expect(dry.report.applied).toBe(false);
  expect(paths(dry.report).length).toBeGreaterThan(0);

  const real = report(["--yes", ...args]);
  expect(real.report.applied).toBe(true);
  expect(paths(real.report)).toEqual(paths(dry.report));

  const settled = await snapshot();
  const again = report(["--yes", ...args]);
  expect(again.report.applied).toBe(false);
  expect(again.report.files).toEqual([]);
  expect(await snapshot()).toEqual(settled);
  return { dry, real, after: settled, before };
}

const verifyOutput = () => h.runCli(["verify", ...P]);

beforeEach(() => {
  h.cli(["init", "--yes", ...P]);
});

describe("migration fixtures: old setups upgrade via sync --yes", () => {
  it("baseline: a fresh setup is already settled", () => {
    const r = report(["--yes"]);
    expect(r.report.files).toEqual([]);
    expect(verifyOutput().status).toBe(0);
  });

  it("stubs without model: and version marker are regenerated", async () => {
    const stub = await read(BE);
    expect(stub).toMatch(/^model: /m);
    expect(stub).toMatch(/^<!-- catenext:version \S+ body:[0-9a-f]{12} -->$/m);
    const old = stub
      .split("\n")
      .filter((l) => !l.startsWith("model:") && !l.startsWith("<!-- catenext:version"))
      .join("\n");
    await write(BE, old);
    const stale = verifyOutput();
    expect(stale.stdout).toMatch(/penanda versi|model/);

    const { after, real } = await upgrade();
    expect(paths(real.report)).toContain(BE);
    expect(after[BE]).toMatch(/^model: /m);
    expect(after[BE]).toMatch(/^<!-- catenext:version \S+ body:[0-9a-f]{12} -->$/m);
    expect(after[BE]).toBe(stub);
    expect(verifyOutput().status).toBe(0);
  });

  it("an orchestrator stub missing its marker/model is upgraded too", async () => {
    const stub = await read(ORCH);
    await write(
      ORCH,
      stub
        .split("\n")
        .filter((l) => !l.startsWith("model:") && !l.startsWith("<!-- catenext:version"))
        .join("\n"),
    );
    const { after } = await upgrade();
    expect(after[ORCH]).toBe(stub);
  });

  it(".mcp.json missing catenext-worker is repaired; unrelated user servers survive", async () => {
    const mcp = await readJson(MCP);
    const user = { command: "uvx", args: ["my-tool", "--flag"], env: { TOKEN_NAME: "x" } };
    mcp.mcpServers = { mine: user, catenext: mcp.mcpServers.catenext };
    await writeJson(MCP, mcp);

    const { after } = await upgrade(["--fix"]);
    const next = JSON.parse(after[MCP] as string);
    expect(Object.keys(next.mcpServers).sort()).toEqual(["catenext", "catenext-worker", "mine"]);
    expect(next.mcpServers.mine).toEqual(user);
    expect(next.mcpServers["catenext-worker"].args).toContain("worker");
    expect(next.mcpServers["catenext-worker"].args).toContain("claude-code");
    expect(verifyOutput().status).toBe(0);
  });

  it("orchestrator/worker entries missing --platform: verify warns, plain sync leaves, --fix repairs", async () => {
    const mcp = await readJson(MCP);
    const user = { command: "node", args: ["server.js"] };
    for (const name of ["catenext", "catenext-worker"]) {
      const args: string[] = mcp.mcpServers[name].args;
      const i = args.indexOf("--platform");
      expect(i).toBeGreaterThan(-1);
      args.splice(i, 2);
    }
    mcp.mcpServers.other = user;
    await writeJson(MCP, mcp);
    const legacy = await read(MCP);
    const legacyArgs = {
      catenext: mcp.mcpServers.catenext.args as string[],
      worker: mcp.mcpServers["catenext-worker"].args as string[],
    };

    // verify warns but passes.
    const warned = verifyOutput();
    expect(warned.status).toBe(0);
    expect(warned.stdout).toContain("--platform");

    // Plain sync --yes (no --fix) leaves .mcp.json unchanged.
    report(["--yes"]);
    expect(await read(MCP)).toBe(legacy);

    // dry-run --fix lists exactly what --yes --fix writes, and writes nothing.
    const before = await snapshot();
    const dry = report(["--dry-run", "--fix"]);
    expect(await snapshot()).toEqual(before);
    expect(dry.report.applied).toBe(false);
    expect(paths(dry.report)).toContain(MCP);
    const real = report(["--yes", "--fix"]);
    expect(real.report.applied).toBe(true);
    expect(paths(real.report)).toEqual(paths(dry.report));

    // --platform added; other args and user servers untouched.
    const next = await readJson(MCP);
    const platformPair = (args: string[]) =>
      args.slice(args.indexOf("--platform"), args.indexOf("--platform") + 2);
    expect(platformPair(next.mcpServers.catenext.args)).toEqual(["--platform", "claude-code"]);
    expect(platformPair(next.mcpServers["catenext-worker"].args)).toEqual([
      "--platform",
      "claude-code",
    ]);
    const stripped = (args: string[]) => {
      const i = args.indexOf("--platform");
      return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
    };
    expect(stripped(next.mcpServers.catenext.args)).toEqual(legacyArgs.catenext);
    expect(stripped(next.mcpServers["catenext-worker"].args)).toEqual(legacyArgs.worker);
    expect(next.mcpServers.other).toEqual(user);

    // Second sync is a no-op; verify passes without the warning.
    const settled = await snapshot();
    expect(report(["--yes", "--fix"]).report.files).toEqual([]);
    expect(report(["--yes"]).report.files).toEqual([]);
    expect(await snapshot()).toEqual(settled);
    const clean = verifyOutput();
    expect(clean.status).toBe(0);
    expect(clean.stdout).not.toMatch(/tanpa --platform/);
  });

  it("retired Bash approve rules are pruned from deny and kept in ask; user wildcard rules survive", async () => {
    const shared = await readJson(SHARED);
    shared.permissions.deny.push(
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
      "Bash(npm run *)",
    );
    shared.permissions.ask = [
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
      "Bash(git push *)",
    ];
    shared.permissions.allow = ["Bash(pnpm *)", "mcp__github__*"];
    shared.model = "opus";
    await writeJson(SHARED, shared);

    const local = await readJson(LOCAL);
    local.permissions.ask.push("Bash(catenext task approve *)", "WebFetch(domain:*.example.com)");
    local.permissions.allow.push("Read(./docs/**)");
    await writeJson(LOCAL, local);

    const { after } = await upgrade(["--fix"]);
    const s = JSON.parse(after[SHARED] as string);
    expect(s.permissions.deny).not.toContain("Bash(catenext task approve *)");
    expect(s.permissions.deny).not.toContain("Bash(catenext review approve *)");
    expect(s.permissions.deny).toContain("Bash(npm run *)");
    expect(s.permissions.deny).toContain("Bash(catenext epic run start *)");
    expect(s.permissions.ask).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
      "Bash(git push *)",
    ]);
    expect(s.permissions.allow).toEqual(["Bash(pnpm *)", "mcp__github__*"]);
    expect(s.model).toBe("opus");

    const l = JSON.parse(after[LOCAL] as string);
    expect(l.permissions.ask).toContain("Bash(catenext task approve *)");
    expect(l.permissions.ask).toContain("Bash(catenext review approve *)");
    expect(l.permissions.ask).toContain("WebFetch(domain:*.example.com)");
    expect(l.permissions.ask).toContain("mcp__catenext__manage_task");
    expect(l.permissions.allow).toContain("Read(./docs/**)");
    expect(verifyOutput().status).toBe(0);
  });

  it("missing shared ask list is restored with Bash approve rules", async () => {
    const shared = await readJson(SHARED);
    delete shared.permissions.ask;
    await writeJson(SHARED, shared);
    const { after } = await upgrade(["--fix"]);
    const s = JSON.parse(after[SHARED] as string);
    expect(s.permissions.ask).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
    ]);
    expect(s.permissions.deny).toContain("Edit(/.mcp.json)");
  });

  it("everything old at once: one transaction, expected files only, all user content kept", async () => {
    const mcp = await readJson(MCP);
    mcp.mcpServers = {
      keep: { command: "keep", args: ["--x"] },
      catenext: {
        ...mcp.mcpServers.catenext,
        args: mcp.mcpServers.catenext.args.filter(
          (a: string, i: number, all: string[]) =>
            a !== "--platform" && all[i - 1] !== "--platform",
        ),
      },
    };
    await writeJson(MCP, mcp);
    const shared = await readJson(SHARED);
    shared.permissions.ask = ["Bash(catenext task approve *)", "Bash(ls *)"];
    await writeJson(SHARED, shared);
    await write(
      BE,
      (await read(BE))
        .split("\n")
        .filter((l) => !l.startsWith("model:") && !l.startsWith("<!-- catenext:version"))
        .join("\n"),
    );
    const userNote = "\n# My own notes\n\nkeep this paragraph.\n";
    await write("AGENTS.md", `${userNote}${await read("AGENTS.md")}`);

    const { real, after } = await upgrade(["--fix"]);
    expect(paths(real.report)).toEqual([BE, MCP, SHARED].sort());
    const next = JSON.parse(after[MCP] as string);
    expect(next.mcpServers.keep).toEqual({ command: "keep", args: ["--x"] });
    expect(next.mcpServers["catenext-worker"]).toBeDefined();
    expect(JSON.parse(after[SHARED] as string).permissions.ask).toEqual([
      "Bash(ls *)",
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
    ]);
    expect(after["AGENTS.md"]).toContain("keep this paragraph.");
    expect(verifyOutput().status).toBe(0);
  });

  it("non-TTY sync without --yes writes nothing and exits 1", async () => {
    const mcp = await readJson(MCP);
    delete mcp.mcpServers["catenext-worker"];
    await writeJson(MCP, mcp);
    const before = await snapshot();
    const result = h.runCli(["sync", ...P, "--fix"]);
    expect(result.status).toBe(1);
    expect(await snapshot()).toEqual(before);
  });
});
