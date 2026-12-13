import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENTRY_MARKER,
  MASTER_MARKER,
  MASTER_PROMPT_FILE,
  renderMasterPrompt,
} from "../agents/entry-pointers.js";
import { generatorVersion, planSubagents, renderOrchestratorStub } from "../agents/subagents.js";
import { PROCESS_TABLE_UNREADABLE } from "../commands/approval-host.js";
import { parseConfig } from "../core/config.js";
import { openDatabaseAt, type WinAclProbe } from "../db/open.js";
import { LocalStore } from "../db/store.js";
import { BLOCK_START } from "../init/agents-md.js";
import { planSync } from "../init/maintenance.js";
import { CURSOR_WORKSPACE_FOLDER } from "../init/mcp-config.js";
import { applyRepoEdits } from "../init/repo-files.js";
import { generateStackPersonas } from "../init/seed.js";
import { seedStackPersonas } from "../service/personas.js";
import { ensureDefaultSkills } from "../skills/seed-skills.js";
import { testAcl } from "../test-helpers/acl-probe.js";
import { doctorProbes } from "../test-helpers/doctor-probe.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { readBoundedUtf8File, walkWorkspaceFiles } from "../workspace/index.js";
import { buildRepoLayoutPlan } from "../workspace/layout.js";
import { checkArchitectureBoundaries, checkCodeSize, checkSourceGuardrails } from "./guardrails.js";
import { checkWin32, formatDoctorReport, runDoctor } from "./index.js";
import { checkMcp } from "./mcp.js";
import { checkSqlite } from "./sqlite.js";

let root: string;
let state: string;

async function config(platforms: string[] = []): Promise<void> {
  await writeFile(
    join(root, ".catenext/config.yaml"),
    JSON.stringify({
      project_id: randomUUID(),
      repo_name: "fixture",
      schema_version: 1,
      platforms,
    }),
  );
  await writeFile(join(root, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nfixture master\n`);
  await writeFile(
    join(root, "AGENTS.md"),
    `# Fixture\n\n${BLOCK_START}\nfixture\n<!-- catenext:end -->\n`,
  );
}

function createState(): DatabaseSync {
  const db = new DatabaseSync(state);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE synthetic (id INTEGER PRIMARY KEY)");
  return db;
}

async function doctor(fix = false) {
  return runDoctor({ cwd: root, version: "0.10.0", fix, ...testAcl, ...doctorProbes });
}

function git(...args: string[]): void {
  execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
}

describe("doctor", () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-fixture-")));
    await mkdir(join(root, ".catenext"));
    state = join(root, ".catenext/catenext.sqlite");
  });

  afterEach(async () => {
    await rmTemp(root);
  });

  it("checks journal-free WAL state without modifying project files", async () => {
    await config();
    createState().close();
    await chmod(state, 0o600);
    const original = await readFile(state);
    const entries = await readdir(join(root, ".catenext"));
    const { mtimeMs } = await lstat(state);
    const report = await doctor();
    expect(report.ok).toBe(true);
    const supportsSnapshot = "deserialize" in DatabaseSync.prototype;
    const status = supportsSnapshot ? "ok" : "skipped";
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "sqlite.wal", status: "ok" }),
        expect.objectContaining({ id: "sqlite.integrity", status }),
        expect.objectContaining({ id: "cli.version", status: "skipped" }),
      ]),
    );
    expect(formatDoctorReport(report)).toContain(`[${status}] sqlite.integrity`);
    expect(await readdir(join(root, ".catenext"))).toEqual(entries);
    expect(await readFile(state)).toEqual(original);
    expect((await lstat(state)).mtimeMs).toBe(mtimeMs);
  });

  it.skipIf(!("deserialize" in DatabaseSync.prototype))(
    "reports corruption beyond the SQLite header without altering state",
    async () => {
      await config();
      createState().close();
      const corrupt = await readFile(state);
      const rawPageSize = corrupt.readUInt16BE(16);
      const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
      corrupt[pageSize] = 0xff; // Invalid B-tree page type on the second page.
      await writeFile(state, corrupt);
      await chmod(state, 0o600);
      expect((await doctor()).checks).toContainEqual(
        expect.objectContaining({ id: "sqlite.integrity", status: "error" }),
      );
      expect(await readFile(state)).toEqual(corrupt);
    },
  );

  it("skips integrity while an SQLite writer has live WAL sidecars", async () => {
    await config();
    const db = createState();
    try {
      db.exec("INSERT INTO synthetic VALUES (1)");
      const suffixes = ["", "-wal", "-shm"];
      if (process.platform !== "win32")
        await Promise.all(suffixes.map((suffix) => chmod(state + suffix, 0o600)));
      const before = await Promise.all(suffixes.map((suffix) => readFile(state + suffix)));
      const findings = (await doctor()).checks;
      expect(findings).toContainEqual(
        expect.objectContaining({
          id: "sqlite.integrity",
          status: "skipped",
          message: expect.stringContaining("checkpointed"),
        }),
      );
      expect(await Promise.all(suffixes.map((suffix) => readFile(state + suffix)))).toEqual(before);
    } finally {
      db.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "only changes the owned SQLite mode with --fix",
    async () => {
      await config();
      createState().close();
      await chmod(state, 0o644);
      const original = await readFile(state);
      expect((await doctor()).checks).toContainEqual(
        expect.objectContaining({ id: "sqlite.permissions", status: "error" }),
      );
      expect((await lstat(state)).mode & 0o777).toBe(0o644);
      expect((await doctor(true)).checks).toContainEqual(
        expect.objectContaining({ id: "sqlite.permissions", status: "fixed" }),
      );
      expect((await lstat(state)).mode & 0o777).toBe(0o600);
      expect(await readFile(state)).toEqual(original);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses linked state and does not change its target",
    async () => {
      await config();
      createState().close();
      await chmod(state, 0o644);
      const target = join(root, "target.sqlite");
      await writeFile(target, await readFile(state), { mode: 0o644 });
      await rm(state);
      await symlink(target, state);
      expect((await doctor(true)).checks).toContainEqual(
        expect.objectContaining({ id: "sqlite.file", status: "error" }),
      );
      expect((await lstat(state)).isSymbolicLink()).toBe(true);
      expect((await lstat(target)).mode & 0o777).toBe(0o644);
    },
  );

  it("reports malformed state and keeps live and stale lock files", async () => {
    await config();
    const lock = `${state}.lock`;
    await writeFile(state, "not SQLite");
    const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
    await writeFile(lock, payload);
    expect((await doctor(true)).checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "sqlite.file", status: "error" }),
        expect.objectContaining({ id: "sqlite.lock", status: "ok" }),
      ]),
    );
    expect(await readFile(lock, "utf8")).toBe(payload);
    // Node accepts this positive PID, which is outside OS-assigned ranges.
    const stale = JSON.stringify({ pid: 0x7fffffff, startedAt: new Date(0).toISOString() });
    await writeFile(lock, stale);
    expect((await doctor(true)).checks).toContainEqual(
      expect.objectContaining({ id: "sqlite.lock", status: "warning" }),
    );
    expect(await readFile(lock, "utf8")).toBe(stale);
    expect(await readFile(state, "utf8")).toBe("not SQLite");
  });

  it("reports unmanaged and malformed MCP files without leaking or updating contents", async () => {
    await config(["claude-code", "cursor", "codex"]);
    await mkdir(join(root, ".cursor"));
    const unmanaged =
      '{"mcpServers":{"catenext":{"command":"fixture","args":["synthetic-secret"]}}}';
    const malformed = '{"env":"synthetic-secret"';
    await writeFile(join(root, ".mcp.json"), unmanaged);
    await writeFile(join(root, ".cursor/mcp.json"), malformed);
    const report = await doctor(true);
    expect(report.ok).toBe(false);
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "mcp.claude-code",
          status: "warning",
          message: expect.stringContaining("Unmanaged"),
        }),
        expect.objectContaining({ id: "mcp.cursor", status: "error" }),
        expect.objectContaining({
          id: "mcp.codex",
          status: "warning",
          message: expect.stringContaining("missing"),
        }),
      ]),
    );
    expect(JSON.stringify(report)).not.toContain("synthetic-secret");
    expect(await readFile(join(root, ".mcp.json"), "utf8")).toBe(unmanaged);
    expect(await readFile(join(root, ".cursor/mcp.json"), "utf8")).toBe(malformed);
  });

  it("reports a prunable synthetic worktree without pruning it", async () => {
    await config();
    git("init", "-q");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    git("worktree", "add", "-qb", "fixture-lane", "fixture-checkout");
    await rm(join(root, "fixture-checkout"), { recursive: true });
    const entries = await readdir(join(root, ".git/worktrees"));
    expect((await doctor(true)).checks).toContainEqual(
      expect.objectContaining({
        id: "git.worktrees",
        status: "warning",
        message: expect.stringContaining("1 prunable worktree registration"),
      }),
    );
    expect(await readdir(join(root, ".git/worktrees"))).toEqual(entries);
  });

  it("warns on missing onboarding artifacts and prints numbered next-fix tips", async () => {
    await writeFile(
      join(root, ".catenext/config.yaml"),
      JSON.stringify({
        project_id: randomUUID(),
        repo_name: "fixture",
        schema_version: 1,
        platforms: ["cursor"],
      }),
    );
    const report = await doctor();
    expect(report.ok).toBe(true);
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "artifacts.master", status: "warning" }),
        expect.objectContaining({ id: "artifacts.agents", status: "warning" }),
        expect.objectContaining({ id: "artifacts.entry.cursor", status: "warning" }),
        expect.objectContaining({
          id: "artifacts.stub.orchestrator.cursor",
          status: "warning",
        }),
      ]),
    );
    const text = formatDoctorReport(report);
    expect(text).toContain("Next steps:");
    expect(text).toMatch(/^1\. /m);
    expect(text).toContain("catenext sync --force");
    expect(text).toContain("catenext verify");
  });

  it("accepts managed CATENEXT.md, AGENTS block, entry pointer, and orchestrator stub", async () => {
    await config(["cursor"]);
    await mkdir(join(root, ".cursor", "agents"), { recursive: true });
    await writeFile(join(root, MASTER_PROMPT_FILE), renderMasterPrompt());
    await writeFile(
      join(root, "AGENTS.md"),
      `# Team\n\n${BLOCK_START}\nblock\n<!-- catenext:end -->\n`,
    );
    await writeFile(join(root, ".cursor/CATENEXT.md"), `${ENTRY_MARKER}\n# pointer\n`);
    await writeFile(
      join(root, ".cursor/agents/orchestrator.md"),
      renderOrchestratorStub({ stack: [], personas: [] }, "cursor"),
    );
    await writeFile(
      join(root, ".cursor/mcp.json"),
      JSON.stringify({
        mcpServers: {
          catenext: { command: "catenext", args: ["mcp", "--root", CURSOR_WORKSPACE_FOLDER] },
        },
      }),
    );
    const report = await doctor();
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "artifacts.master", status: "ok" }),
        expect.objectContaining({ id: "artifacts.agents", status: "ok" }),
        expect.objectContaining({ id: "artifacts.entry.cursor", status: "ok" }),
        expect.objectContaining({ id: "artifacts.stub.orchestrator.cursor", status: "ok" }),
      ]),
    );
    expect(formatDoctorReport(report)).not.toContain("Next steps:");
  });

  it("warns, without touching the file, on an existing bare shim MCP command (win32)", async () => {
    await config(["cursor"]);
    await mkdir(join(root, ".cursor"), { recursive: true });
    const text = JSON.stringify({
      mcpServers: {
        catenext: { command: "catenext", args: ["mcp", "--root", CURSOR_WORKSPACE_FOLDER] },
      },
    });
    await writeFile(join(root, ".cursor/mcp.json"), text);
    const checks = await checkMcp(root, ["cursor"], "win32");
    const shim = checks.find((c) => c.status === "warning" && c.message.includes("shim"));
    expect(shim?.message).toContain("--mcp-command");
    const linux = await checkMcp(root, ["cursor"], "linux");
    expect(linux.some((c) => c.message.includes("shim"))).toBe(false);
    expect(await readFile(join(root, ".cursor/mcp.json"), "utf8")).toBe(text);
  });

  it("warns on invalid local skills with numbered next-fix tips", async () => {
    await config();
    await mkdir(join(root, ".catenext", "skills"), { recursive: true });
    await writeFile(join(root, ".catenext/skills/raw.md"), "No frontmatter");
    const entries = await readdir(join(root, ".catenext"));
    const report = await doctor();
    expect(report.ok).toBe(true);
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        id: "skills.invalid.raw",
        status: "warning",
        message: expect.stringContaining("tidak punya frontmatter"),
        path: join(".catenext", "skills", "raw.md"),
      }),
    );
    const text = formatDoctorReport(report);
    expect(text).toContain("Next steps:");
    expect(text).toContain("catenext skill list");
    expect(text).toContain("catenext verify");
    expect(await readdir(join(root, ".catenext"))).toEqual(entries);
  });

  it.skipIf(!("deserialize" in DatabaseSync.prototype))(
    "warns on missing persona stubs via snapshot without creating SQLite sidecars",
    async () => {
      const projectId = randomUUID();
      await writeFile(
        join(root, ".catenext/config.yaml"),
        JSON.stringify({
          project_id: projectId,
          repo_name: "fixture",
          schema_version: 1,
          platforms: ["cursor"],
        }),
      );
      await writeFile(join(root, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nfixture master\n`);
      await writeFile(
        join(root, "AGENTS.md"),
        `# Fixture\n\n${BLOCK_START}\nfixture\n<!-- catenext:end -->\n`,
      );
      await mkdir(join(root, ".cursor", "agents"), { recursive: true });
      await writeFile(join(root, ".cursor/CATENEXT.md"), `${ENTRY_MARKER}\n# pointer\n`);
      await writeFile(
        join(root, ".cursor/agents/orchestrator.md"),
        renderOrchestratorStub({ stack: [], personas: [] }, "cursor"),
      );
      await writeFile(
        join(root, ".cursor/mcp.json"),
        JSON.stringify({
          mcpServers: {
            catenext: { command: "catenext", args: ["mcp", "--root", CURSOR_WORKSPACE_FOLDER] },
          },
        }),
      );
      const db = openDatabaseAt(state, testAcl);
      try {
        db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
          projectId,
          "2026-01-02T00:00:00.000Z",
        );
        db.prepare(
          "INSERT INTO personas (project_id, alias, role, rules_json) VALUES (?, ?, ?, ?)",
        ).run(projectId, "be", "backend", "[]");
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      await chmod(state, 0o600);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        await rm(state + suffix, { force: true });
      }
      const entries = await readdir(join(root, ".catenext"));
      const report = await doctor();
      expect(report.ok).toBe(true);
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "artifacts.stub.persona.be.cursor",
          status: "warning",
          message: expect.stringContaining("Persona stub is missing"),
        }),
      );
      const text = formatDoctorReport(report);
      expect(text).toContain("Next steps:");
      expect(text).toContain("catenext sync --force");
      expect(text).toContain("catenext verify");
      expect(await readdir(join(root, ".catenext"))).toEqual(entries);
    },
  );

  it("compares the running CLI only with Catenext project release metadata", async () => {
    await config();
    const manifest = join(root, "package.json");
    await writeFile(manifest, JSON.stringify({ name: "unrelated-package", version: "1.2.3" }));
    expect((await doctor()).checks).toContainEqual(
      expect.objectContaining({ id: "cli.version", status: "skipped" }),
    );
    await writeFile(manifest, JSON.stringify({ name: "catenext", version: "0.9.0" }));
    expect((await doctor()).checks).toContainEqual(
      expect.objectContaining({ id: "cli.version", status: "warning" }),
    );
    await writeFile(manifest, JSON.stringify({ name: "catenext", version: "0.10.0" }));
    expect((await doctor()).checks).toContainEqual(
      expect.objectContaining({ id: "cli.version", status: "ok" }),
    );
  });

  it("reports Claude Code settings, retired worker entry, conflicts, trust reminder, and stale stub tools", async () => {
    await config(["claude-code"]);
    await mkdir(join(root, ".claude", "agents"), { recursive: true });
    await writeFile(join(root, ".claude/CLAUDE.md"), `${ENTRY_MARKER}\n# pointer\n`);
    await writeFile(
      join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "catenext",
            args: ["mcp", "--role", "orchestrator", "--root", root],
          },
          "catenext-worker": {
            command: "catenext",
            args: ["mcp", "--role", "worker", "--root", root],
          },
        },
      }),
    );
    await writeFile(
      join(root, ".claude/settings.local.json"),
      JSON.stringify({ enabledMcpjsonServers: [], permissions: { allow: [], ask: [] } }),
    );
    await writeFile(
      join(root, ".claude/settings.json"),
      JSON.stringify({
        permissions: {
          allow: ["mcp__catenext__session_brief"],
          deny: ["Bash(catenext task approve *)"],
        },
      }),
    );
    await writeFile(
      join(root, ".claude/agents/orchestrator.md"),
      `---\nname: orchestrator\ndescription: x\ndisallowedTools: MultiEdit\n---\n<!-- catenext:orchestrator -->\n`,
    );

    const report = await doctor();
    expect(report.ok).toBe(true);
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "mcp.claude-code", status: "ok" }),
        expect.objectContaining({ id: "mcp.claude.worker", status: "warning" }),
        expect.objectContaining({ id: "settings.claude.local", status: "warning" }),
        expect.objectContaining({ id: "settings.claude.shared", status: "warning" }),
        expect.objectContaining({ id: "settings.claude.conflicts", status: "warning" }),
        expect.objectContaining({ id: "stubs.claude.tools", status: "warning" }),
        expect.objectContaining({
          id: "settings.claude.trust",
          status: "ok",
          message: expect.stringContaining("workspace trust"),
        }),
      ]),
    );
    expect(report.nextFix).toContain("catenext sync --fix");
  });
});

describe("doctor win32 diagnostics", () => {
  const GIT = "C:\\Program Files\\Git\\cmd\\git.exe";
  const RG = "C:\\tools\\rg.exe";
  // Simulated Windows PATH: the repo (C:\r) also holds planted git.exe/rg.exe that must be skipped.
  const bin = (installed: string[]) => {
    const files = new Set([...installed, "C:\\r\\git.exe", "C:\\r\\rg.exe"]);
    return {
      env: { Path: "C:\\r;.;C:\\Program Files\\Git\\cmd;C:\\tools" },
      isExecutable: (p: string) => files.has(p),
      processCwd: "C:\\r",
      realpath: (p: string) => p,
    };
  };
  const probe = (answers: Record<string, string | null>, installed: string[] = [GIT, RG]) => {
    const calls: string[] = [];
    return {
      calls,
      nodeVersion: "v22.16.0",
      bin: bin(installed),
      exec: async (file: string, args: string[]) => {
        calls.push(file);
        return answers[`${file} ${args.join(" ")}`] ?? null;
      },
    };
  };

  it("reports nothing on non-Windows platforms", async () => {
    expect(await checkWin32("/r", "linux", probe({}))).toEqual([]);
  });

  it("warns on missing core.longpaths and lack of rg/grep", async () => {
    const checks = await checkWin32(
      "C:/r",
      "win32",
      probe({ [`${GIT} --version`]: "git version 2.45.0" }, [GIT]),
    );
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(byId["win32.degraded"]).toBeUndefined();
    expect(byId["win32.process-table"]).toBeUndefined();
    expect(byId["win32.node"]?.message).toContain("v22.16.0");
    expect(byId["win32.git"]?.message).toBe(`git version 2.45.0 (${GIT})`);
    expect(byId["win32.longpaths"]?.status).toBe("warning");
    expect(byId["win32.search"]?.message).toContain("built-in search fallback");
  });

  it("is ok with longpaths and rg present, and errors without git", async () => {
    const ok = await checkWin32(
      "C:/r",
      "win32",
      probe({
        [`${GIT} --version`]: "git version 2.45.0",
        [`${GIT} config --get core.longpaths`]: "true",
        [`${RG} --version`]: "ripgrep 14",
      }),
    );
    expect(ok.find((c) => c.id === "win32.longpaths")?.status).toBe("ok");
    expect(ok.find((c) => c.id === "win32.search")?.message).toBe(`rg found (${RG}).`);
    const noGitProbe = probe({}, []);
    const noGit = await checkWin32("C:/r", "win32", noGitProbe);
    expect(noGit.find((c) => c.id === "win32.git")).toMatchObject({
      status: "error",
      message: expect.stringContaining("not available on PATH"),
    });
    expect(noGit.some((c) => c.id === "win32.longpaths")).toBe(false);
    // Planted C:\r\git.exe / rg.exe (repo root and '.' on PATH) are never probed.
    expect(noGitProbe.calls).toEqual([]);
  });

  it("warns only when the injected process-table probe is unreadable", async () => {
    const answers = { [`${GIT} --version`]: "git version 2.45.0" };
    const good = await checkWin32("C:/r", "win32", { ...probe(answers), processTable: () => [] });
    expect(good.some((c) => c.id.startsWith("win32.process"))).toBe(false);
    const bad = await checkWin32("C:/r", "win32", {
      ...probe(answers),
      processTable: () => PROCESS_TABLE_UNREADABLE,
    });
    expect(bad.find((c) => c.id === "win32.process-table")?.status).toBe("warning");
  });

  it("probes only absolute PATH binaries, never ones planted in the repo", async () => {
    const p = probe({ [`${GIT} --version`]: "git version 2.45.0" });
    await checkWin32("C:/r", "win32", p);
    expect(p.calls.length).toBeGreaterThan(0);
    expect(p.calls.every((file) => file === GIT || file === RG)).toBe(true);
  });

  it("reports state ACLs broader than user/SYSTEM/Administrators as warnings", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-acl-")));
    try {
      const file = join(dir, "catenext.sqlite");
      const db = new DatabaseSync(file);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE synthetic (id INTEGER PRIMARY KEY)");
      db.close();
      await chmod(file, 0o644);
      // Synthetic principals only.
      const listing = (target: string, aces: string[]) =>
        `${target} ${aces.join(`\r\n${" ".repeat(target.length + 1)}`)}\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
      const aclProbe = (output: (target: string) => string | null) => {
        const calls: string[][] = [];
        const probe: WinAclProbe = {
          icacls(args) {
            calls.push([...args]);
            const out = output(args[0] ?? "");
            if (out === null) throw new Error("icacls timed out");
            return out;
          },
          currentUser: () => ({ name: "dev", domain: "EXAMPLE-PC" }),
          warn: () => undefined,
        };
        return { probe, calls };
      };
      const byId = (checks: Awaited<ReturnType<typeof checkSqlite>>) =>
        Object.fromEntries(checks.map((check) => [check.id, check]));

      const broad = aclProbe((target) =>
        target === file
          ? listing(target, ["EXAMPLE-PC\\dev:(I)(F)", "BUILTIN\\Users:(I)(RX)"])
          : listing(target, [
              "EXAMPLE-PC\\dev:(OI)(CI)(F)",
              "NT AUTHORITY\\Authenticated Users:(OI)(CI)(M)",
            ]),
      );
      const flagged = byId(
        await checkSqlite(file, true, { platform: "win32", aclProbe: broad.probe }),
      );
      expect(flagged["sqlite.permissions"]).toMatchObject({
        status: "warning",
        message: expect.stringContaining(`icacls "${file}" /inheritance:r /grant:r`),
      });
      expect(flagged["sqlite.permissions"]?.message).toContain("BUILTIN\\Users (read)");
      expect(flagged["sqlite.dir_permissions"]).toMatchObject({
        status: "warning",
        message: expect.stringContaining(`icacls "${dir}"`),
      });
      // Warnings do not block integrity checks; doctor --fix never rewrites ACLs.
      expect(flagged["sqlite.integrity"]?.message).not.toContain("permission errors");
      expect(broad.calls.every((args) => args.length === 1)).toBe(true);

      const owner = aclProbe((target) =>
        listing(target, ["EXAMPLE-PC\\dev:(F)", "NT AUTHORITY\\SYSTEM:(F)"]),
      );
      const ok = byId(await checkSqlite(file, false, { platform: "win32", aclProbe: owner.probe }));
      expect(ok["sqlite.permissions"]?.status).toBe("ok");
      expect(ok["sqlite.dir_permissions"]?.status).toBe("ok");

      const failing = aclProbe(() => null);
      const failed = byId(
        await checkSqlite(file, false, { platform: "win32", aclProbe: failing.probe }),
      );
      expect(failed["sqlite.permissions"]).toMatchObject({
        status: "warning",
        message: expect.stringContaining("Could not inspect"),
      });

      if (process.platform !== "win32") {
        const posixProbe = aclProbe(() => null);
        const posix = byId(
          await checkSqlite(file, false, { platform: "linux", aclProbe: posixProbe.probe }),
        );
        expect(posix["sqlite.permissions"]?.status).toBe("error");
        expect(posix["sqlite.dir_permissions"]).toBeUndefined();
        expect(posixProbe.calls).toEqual([]);
      }
    } finally {
      await rmTemp(dir);
    }
  });

  it("is included in runDoctor when platform is injected", async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-win32-")));
    try {
      await mkdir(join(root, ".catenext"));
      await config();
      const db = new DatabaseSync(join(root, ".catenext", "catenext.sqlite"));
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE synthetic (id INTEGER PRIMARY KEY)");
      db.close();
      const icaclsTargets: string[] = [];
      const aclProbe: WinAclProbe = {
        icacls(args) {
          icaclsTargets.push(args[0] ?? "");
          throw new Error("synthetic icacls failure");
        },
        currentUser: () => ({ name: "dev", domain: "EXAMPLE-PC" }),
        warn: () => undefined,
      };
      const report = await runDoctor({
        cwd: root,
        version: "0.10.0",
        platform: "win32",
        probe: probe({ [`${GIT} --version`]: "git version 2.45.0" }),
        aclProbe,
      });
      expect(report.checks.some((c) => c.id === "win32.degraded")).toBe(false);
      expect(report.checks.find((c) => c.id === "win32.git")?.message).toContain(GIT);
      // platform + aclProbe reach checkSqlite: the injected (failing) icacls probe is used.
      expect(icaclsTargets.length).toBeGreaterThan(0);
      expect(report.checks.find((c) => c.id === "sqlite.permissions")).toMatchObject({
        status: "warning",
        message: expect.stringContaining("Could not inspect"),
      });
    } finally {
      await rmTemp(root);
    }
  });
});

describe("approval.chat_mode doctor warning", () => {
  it("emits approval.chat_mode warning when approval.mode === 'chat' and omits when terminal", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-chat-")));
    try {
      await mkdir(join(dir, ".catenext"), { recursive: true });
      const baseCfg = {
        project_id: randomUUID(),
        repo_name: "fixture",
        schema_version: 1,
        platforms: [],
      };
      await writeFile(join(dir, ".catenext/config.yaml"), JSON.stringify(baseCfg));
      const terminalReport = await runDoctor({ cwd: dir, version: "0.10.0" });
      expect(terminalReport.checks.find((c) => c.id === "approval.chat_mode")).toBeUndefined();

      await writeFile(
        join(dir, ".catenext/config.yaml"),
        JSON.stringify({ ...baseCfg, approval: { mode: "chat" } }),
      );
      const chatReport = await runDoctor({ cwd: dir, version: "0.10.0" });
      expect(chatReport.ok).toBe(true);
      expect(chatReport.checks.find((c) => c.id === "approval.chat_mode")).toMatchObject({
        status: "warning",
        message: expect.stringContaining("catenext approval mode terminal"),
      });
    } finally {
      await rmTemp(dir);
    }
  });
});

describe("stack-aware personas, stubs, and folder_map consistency", () => {
  it("passes doctor green after seedStackPersonas replaces unused defaults and syncs stubs", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-stack-")));
    try {
      await mkdir(join(dir, ".catenext"), { recursive: true });
      const projectId = randomUUID();
      const stack = ["nextjs", "hono", "drizzle"];
      const initialPersonas = generateStackPersonas({
        targets: ["web", "api"],
        stack,
        layout: "monorepo",
      });
      const layoutPlan = buildRepoLayoutPlan({
        layout: "monorepo",
        targets: ["web", "api"],
        knownPersonas: initialPersonas,
      });

      const cfgObj = {
        project_id: projectId,
        repo_name: "fixture",
        schema_version: 1,
        layout: "monorepo",
        stack,
        platforms: ["claude-code"],
        project_context: {
          schema_version: 1,
          work_style: "balanced",
          platforms: ["claude-code"],
          persona_seed: "matched",
          stack,
          commands: {},
          folder_map: layoutPlan.folder_map,
          conventions: { commit: "conventional" },
          docs_index: [],
          confirmed: true,
          detected_at: "2026-12-02T00:00:00.000Z",
          fingerprint: "0".repeat(64),
        },
      };
      await writeFile(join(dir, ".catenext/config.yaml"), JSON.stringify(cfgObj));
      await writeFile(join(dir, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nfixture master\n`);
      await writeFile(join(dir, "CLAUDE.md"), `${ENTRY_MARKER}\nRead CATENEXT.md\n`);
      await writeFile(
        join(dir, "AGENTS.md"),
        `# Fixture\n\n${BLOCK_START}\nfixture\n<!-- catenext:end -->\n`,
      );

      const store = new LocalStore(join(dir, ".catenext/catenext.sqlite"));
      const parsedConfig = parseConfig(JSON.stringify(cfgObj));
      let seededAliases: string[] = [];
      await store.transaction(projectId, "fixture", (project, dirty) => {
        // Seed unused defaults first to verify seedStackPersonas cleans them up.
        project.personas = [
          { alias: "be", role: "backend", repos: [], rules: ["old"] },
          { alias: "fe", role: "frontend", repos: [], rules: ["old"] },
          { alias: "scribe", role: "docs", repos: [], rules: ["old"] },
        ];
        const res = seedStackPersonas(
          {
            project,
            config: parsedConfig,
            tasks: new Map(),
            epics: new Map(),
            caller: "cli",
            root: dir,
            dirty,
          } as unknown as Parameters<typeof seedStackPersonas>[0],
          { targets: ["web", "api"], stack, layout: "monorepo" },
        );
        expect(res.removed).toEqual(["be", "fe", "scribe"]);
        expect(res.added).toEqual(["backend-dev", "frontend-dev", "qa"]);
        seededAliases = res.personas.map((p) => p.alias);
      });
      await chmod(join(dir, ".catenext/catenext.sqlite"), 0o600);

      expect(seededAliases).toEqual(["backend-dev", "frontend-dev", "qa"]);

      await Promise.all(
        ["apps/web", "apps/api", "packages/shared"].map((rel) =>
          mkdir(join(dir, rel), { recursive: true }),
        ),
      );
      await ensureDefaultSkills(dir);
      const syncPlan = await planSync({
        root: dir,
        platforms: ["claude-code"],
        fix: true,
        defaultCommand: () => ({ command: process.execPath, args: ["catenext-mcp.js"] }),
      });
      await applyRepoEdits(dir, syncPlan.edits);

      const sub = await planSubagents(
        dir,
        initialPersonas.map((p) => ({ ...p, scope: "project" as const })),
        ["claude-code"],
        { stack, layout: "monorepo", projectContext: parsedConfig.project_context },
        { validateFolderMap: true },
      );
      await applyRepoEdits(dir, sub.edits);

      const report = await runDoctor({
        cwd: dir,
        version: generatorVersion(),
        ...testAcl,
        ...doctorProbes,
      });
      const folderMapCheck = report.checks.find((c) => c.id === "config.folder_map");
      expect(folderMapCheck).toMatchObject({ status: "ok" });
      expect(
        report.checks.find((c) => c.id === "artifacts.stub.persona.backend-dev.claude-code"),
      ).toMatchObject({
        status: "ok",
      });
      expect(
        report.checks.find((c) => c.id === "artifacts.stub.persona.frontend-dev.claude-code"),
      ).toMatchObject({
        status: "ok",
      });
      expect(
        report.checks.find((c) => c.id === "artifacts.stub.persona.qa.claude-code"),
      ).toMatchObject({
        status: "ok",
      });
      expect(
        report.checks.find((c) => c.id === "artifacts.stub.persona.be.claude-code"),
      ).toBeUndefined();
      expect(report.checks.filter((c) => c.status === "error" || c.status === "warning")).toEqual(
        [],
      );
      expect(report.ok).toBe(true);
    } finally {
      await rmTemp(dir);
    }
  });
});

describe("doctor source guardrails single-walk", () => {
  it("shares one workspace walk and one read per source file for arch.boundaries and arch.size", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-guardrails-")));
    try {
      await mkdir(join(dir, "src", "controllers"), { recursive: true });
      await mkdir(join(dir, "src", "services"), { recursive: true });

      const oversizedController = [
        'import { db } from "drizzle-orm";',
        "export function getUsers() {",
        "  return db.select();",
        "}",
        ...Array.from({ length: 20 }, (_, i) => `export const line${i} = ${i};`),
      ].join("\n");
      await writeFile(join(dir, "src", "controllers", "users.ts"), oversizedController, "utf8");
      await writeFile(
        join(dir, "src", "services", "clean.ts"),
        "export const ok = true;\n",
        "utf8",
      );
      // Test files should be excluded from both checks.
      await writeFile(
        join(dir, "src", "controllers", "users.test.ts"),
        'import { db } from "drizzle-orm";\nexport const t = db.select();\n',
        "utf8",
      );

      let walkCalls = 0;
      const readPaths: string[] = [];

      const [boundaries, size] = await checkSourceGuardrails(dir, {
        maxFileLines: 10,
        walkFiles: async (r, opts) => {
          walkCalls += 1;
          return walkWorkspaceFiles(r, opts);
        },
        readFile: async (full, realRoot) => {
          readPaths.push(full);
          return readBoundedUtf8File(full, realRoot);
        },
      });

      expect(walkCalls).toBe(1);
      expect(readPaths).toHaveLength(2);
      expect(boundaries).toMatchObject({
        id: "arch.boundaries",
        status: "warning",
        message: expect.stringContaining("src/controllers/users.ts"),
      });
      expect(size).toMatchObject({
        id: "arch.size",
        status: "warning",
        message: expect.stringContaining("src/controllers/users.ts"),
      });

      // Matches standalone checkArchitectureBoundaries and checkCodeSize results
      const standaloneBoundaries = await checkArchitectureBoundaries(dir);
      const standaloneSize = await checkCodeSize(dir, { maxFileLines: 10 });
      expect(boundaries).toEqual(standaloneBoundaries);
      expect(size).toEqual(standaloneSize);
    } finally {
      await rmTemp(dir);
    }
  });
});
