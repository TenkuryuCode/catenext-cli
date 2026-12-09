import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatenextConfig, CatenextConfigSchema, type PlatformId } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { ENTRY_MARKER, MASTER_MARKER, MASTER_PROMPT_FILE } from "../agents/entry-pointers.js";
import {
  ORCHESTRATOR_MARKER,
  renderOrchestratorStub,
  renderSubagent,
} from "../agents/subagents.js";
import { runValidate } from "../commands/validate.js";
import { stateFilePath } from "../core/config.js";
import { openDatabaseAt, type WinAclProbe } from "../db/open.js";
import { insertTaskEvents } from "../db/task-events.js";
import { checkFolderMapPersonas } from "../doctor/checks.js";
import { runDoctor } from "../doctor/index.js";
import { BLOCK_START } from "../init/agents-md.js";
import {
  assertFolderMapPersonas,
  expectedPersonas,
  findUnknownFolderOwners,
  suggestPersona,
  validateAnswersPersonas,
} from "../init/answers.js";
import { applyInit, planInit } from "../init/index.js";
import { entryMatchesRoot, selectedAdapters, WINDSURF_UNSUPPORTED } from "../init/mcp-config.js";
import { renderSkill } from "../skills/index.js";
import { testAcl } from "../test-helpers/acl-probe.js";
import { doctorProbes } from "../test-helpers/doctor-probe.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { formatChecks, verifySetup } from "./index.js";

const CLAUDE_ROOT_TOKEN = "$" + "{CLAUDE_PROJECT_DIR}";
const CMD = { command: "node", args: ["cli.js"] };
let root: string;

function makeConfig(platforms?: PlatformId[], stateFile?: string) {
  return CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "VerifyTest",
    repo_name: "catenext-app",
    ...(platforms !== undefined ? { platforms } : {}),
    ...(stateFile !== undefined ? { state_file: stateFile } : {}),
  });
}

async function writeRepo(rel: string, content: string) {
  const full = join(root, rel);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content, "utf8");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-verify-"));
  await writeRepo(MASTER_PROMPT_FILE, `${MASTER_MARKER}\nfixture\n`);
  await writeRepo("AGENTS.md", `# Fixture\n\n${BLOCK_START}\nfixture\n<!-- catenext:end -->\n`);
});

afterEach(async () => {
  await rmTemp(root);
});

describe("verifySetup", () => {
  it("passes for valid init setup even before state sqlite file exists", async () => {
    await applyInit(
      root,
      await planInit({
        root,
        platforms: ["claude-code", "cursor", "vscode", "codex", "antigravity", "opencode"],
        mcpCommand: CMD,
      }),
    );
    const config = makeConfig([
      "claude-code",
      "cursor",
      "vscode",
      "codex",
      "antigravity",
      "opencode",
    ]);
    const lines = await verifySetup(root, config, undefined, testAcl);

    expect(lines[0]).toEqual({ ok: true, label: "Config lokal valid: catenext-app" });
    expect(lines[1]).toEqual({
      ok: true,
      label: `State belum dibuat: ${stateFilePath(root, config)}`,
    });
    const withoutStubs = lines.filter((l) => !l.id?.startsWith("artifacts.stub."));
    expect(withoutStubs.every((l) => l.ok)).toBe(true);
    expect(lines.map((l) => l.label)).toEqual(
      expect.arrayContaining([
        "Claude Code: .mcp.json",
        "VS Code: .vscode/mcp.json",
        "Cursor: .cursor/mcp.json",
        "Codex: .codex/config.toml",
        "Antigravity: .agents/mcp_config.json",
        "OpenCode: opencode.jsonc",
      ]),
    );
  });

  it("replaces the 0600 check with an icacls ACL warning on win32", async () => {
    const config = makeConfig([]);
    const state = stateFilePath(root, config);
    const dir = join(state, "..");
    await mkdir(dir, { recursive: true });
    await writeFile(state, "sqlite");
    await chmod(state, 0o644);
    // Synthetic principals only.
    const broad = (target: string) =>
      `${target} EXAMPLE-PC\\dev:(I)(F)\r\n${" ".repeat(target.length + 1)}NT AUTHORITY\\Authenticated Users:(I)(OI)(CI)(M)\r\n\r\n`;
    const owner = (target: string) =>
      `${target} EXAMPLE-PC\\dev:(F)\r\n${" ".repeat(target.length + 1)}NT AUTHORITY\\SYSTEM:(F)\r\n\r\n`;
    const probe = (output: (target: string) => string | null): WinAclProbe => ({
      icacls(args) {
        const out = output(args[0] ?? "");
        if (out === null) throw new Error("icacls unavailable");
        return out;
      },
      currentUser: () => ({ name: "dev", domain: "EXAMPLE-PC" }),
      warn: () => undefined,
    });
    const aclLines = async (aclProbe: WinAclProbe) =>
      (await verifySetup(root, config, [], { platform: "win32", aclProbe })).filter((line) =>
        line.id?.startsWith("state.acl."),
      );

    const flagged = await aclLines(
      probe((target) => (target === state ? broad(target) : owner(target))),
    );
    expect(flagged).toEqual([
      expect.objectContaining({
        id: "state.acl.file",
        ok: true,
        warn: true,
        hint: expect.stringContaining(`icacls "${state}" /inheritance:r /grant:r`),
      }),
      expect.objectContaining({ id: "state.acl.directory", ok: true }),
    ]);
    expect(flagged[0]?.hint).toContain("Authenticated Users (write)");
    expect(flagged[1]?.warn).toBeUndefined();

    const allOk = await aclLines(probe(owner));
    expect(allOk.every((line) => line.ok && !line.warn)).toBe(true);

    // Service-account user (made-up SID): matched by SID, remediation grants by SID.
    const svcSid = "S-1-5-21-1111111111-2222222222-3333333333-1500";
    const svcProbe = (extra: string): WinAclProbe => ({
      icacls: (args) =>
        `${args[0]} EXAMPLE-PC\\Build Agent Svc:(F)\r\n${" ".repeat((args[0] ?? "").length + 1)}NT AUTHORITY\\SYSTEM:(F)${extra ? `\r\n${" ".repeat((args[0] ?? "").length + 1)}EXAMPLE-PC\\Desk User:(I)(F)` : ""}\r\n\r\n`,
      sddl: () => `x\r\nD:AI(A;;FA;;;${svcSid})(A;;FA;;;SY)${extra}\r\n`,
      currentUser: () => ({ name: "Build Agent Svc", domain: "EXAMPLE-PC", sid: svcSid }),
      warn: () => undefined,
    });
    const svcOk = await aclLines(svcProbe(""));
    expect(svcOk.every((line) => line.ok && !line.warn)).toBe(true);
    const svcBroad = await aclLines(
      svcProbe("(A;ID;FA;;;S-1-5-21-1111111111-2222222222-3333333333-1001)"),
    );
    expect(svcBroad[0]?.warn).toBe(true);
    expect(svcBroad[0]?.hint).toContain("EXAMPLE-PC\\Desk User (write)");
    expect(svcBroad[0]?.hint).toContain(`"*${svcSid}:(F)"`);

    const failed = await aclLines(probe(() => null));
    expect(failed.map((line) => [line.ok, line.warn])).toEqual([
      [true, true],
      [true, true],
    ]);
    expect(failed[0]?.hint).toContain(`icacls "${state}"`);

    // Mode bits are not an access control on win32; POSIX keeps the 0600 rule and no ACL probe.
    const win = await verifySetup(root, config, [], { platform: "win32", aclProbe: probe(owner) });
    expect(win.find((l) => l.label === `File state lokal: ${state}`)?.ok).toBe(true);
    let probed = false;
    const posix = await verifySetup(root, config, [], {
      platform: "linux",
      aclProbe: probe(() => {
        probed = true;
        return null;
      }),
    });
    expect(probed).toBe(false);
    expect(posix.some((line) => line.id?.startsWith("state.acl."))).toBe(false);
  });

  it("checks state file permissions (0600 ok vs 0644 fail) on POSIX", async () => {
    const config = makeConfig([]);
    const state = stateFilePath(root, config);
    await mkdir(join(state, ".."), { recursive: true });
    await writeFile(state, "sqlite");
    await chmod(state, 0o644);

    const bad = await verifySetup(root, config, [], testAcl);
    const badState = bad.find((l) => l.label === `File state lokal: ${state}`);
    if (process.platform !== "win32") {
      expect(badState?.ok).toBe(false);
      expect(badState?.hint).toContain(`chmod 600 ${state}`);
    }

    await chmod(state, 0o600);
    const ok = await verifySetup(root, config, [], testAcl);
    const okState = ok.find((l) => l.label === `File state lokal: ${state}`);
    expect(okState).toEqual({ ok: true, label: `File state lokal: ${state}`, hint: undefined });
  });

  it("flags invalid approval grants and audit actors only in the configured project", async () => {
    const config = makeConfig([]);
    const state = stateFilePath(root, config);
    await mkdir(join(state, ".."), { recursive: true });
    const db = openDatabaseAt(state, testAcl);
    const project = config.project_id;
    const other = randomUUID();
    const created_at = "2026-01-02T00:00:00.000Z";
    const approval = { task_id: randomUUID(), event: "approve", created_at, actor: "human" };
    try {
      const addProject = db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)");
      addProject.run(project, created_at);
      addProject.run(other, created_at);
      const grant = db.prepare(
        "INSERT INTO permissions (project_id, action, principal) VALUES (?, ?, ?)",
      );
      grant.run(project, "approve_plan", "human");
      grant.run(other, "approve_plan", "orchestrator");
      insertTaskEvents(db, project, [approval]);
      insertTaskEvents(db, other, [{ ...approval, actor: "agent" }]);
      expect((await verifySetup(root, config, undefined, testAcl)).every(({ ok }) => ok)).toBe(
        true,
      );

      grant.run(project, "approve_plan", "orchestrator");
      insertTaskEvents(db, project, [{ ...approval, actor: "agent" }]);
      const label = "Matriks izin dan aktor persetujuan";
      const failures = (await verifySetup(root, config, undefined, testAcl)).filter(
        (check) => !check.ok,
      );
      expect(failures).toEqual([
        { ok: false, label, hint: expect.stringContaining("Aturan izin tidak valid") },
        { ok: false, label, hint: expect.stringContaining("aktor selain human") },
      ]);
      expect(
        db.prepare("SELECT count(*) AS count FROM permissions WHERE project_id = ?").get(project),
      ).toMatchObject({ count: 2 });
    } finally {
      db.close();
    }
  });

  it("reports skill hygiene failures without exposing fixture secrets", async () => {
    const config = makeConfig([]);
    const fixture = `ghp_${"X".repeat(24)}`;
    const good = {
      name: "guide",
      when_to_use: "When writing tests",
      updated_at: "2026-01-02T00:00:00.000Z",
      content: "Run tests.",
    };
    await writeRepo(".catenext/skills/guide.md", renderSkill(good));
    await writeRepo(".catenext/skills/duplicate.md", renderSkill(good));
    await writeRepo(".catenext/skills/missing.md", renderSkill(good).replace(/^name: .*\n/m, ""));
    await writeRepo(".catenext/skills/raw.md", "No frontmatter");
    await writeRepo(
      ".catenext/skills/secret.md",
      renderSkill({ ...good, name: "secret", content: fixture }),
    );
    await writeRepo(
      ".catenext/skills/dump.md",
      renderSkill({ ...good, name: "dump", content: `~~~ts\n${"example();\n".repeat(16)}~~~` }),
    );
    const lines = await verifySetup(root, config, undefined, testAcl);
    expect(lines.some((l) => l.id?.startsWith("skills.invalid.") && l.fixKey === "skills")).toBe(
      true,
    );
    const output = formatChecks(lines);
    expect(output).toContain("name duplikat");
    expect(output).toContain("name harus sama dengan nama file");
    expect(output).toMatch(/missing\.md: frontmatter tidak valid \(name:/);
    expect(output).toContain("raw.md: tidak punya frontmatter");
    expect(output).toContain("dump.md: Blok kode maksimal 15 baris");
    expect(output).toContain("secret.md: potensi secret");
    expect(output).not.toContain(fixture);
    expect(output).toContain("Next steps:");
    expect(output).toContain("catenext skill list");
    expect(output).toContain("catenext verify");
  });

  it("flags symlink and hardlink state files as non-regular", async () => {
    const config = makeConfig([]);
    const state = stateFilePath(root, config);
    const target = join(root, "real.sqlite");
    await mkdir(join(state, ".."), { recursive: true });
    await writeFile(target, "data");
    await chmod(target, 0o600);

    let symlinkCreated = false;
    try {
      await symlink(target, state);
      symlinkCreated = true;
    } catch (error) {
      if (
        !(
          process.platform === "win32" &&
          error instanceof Error &&
          "code" in error &&
          error.code === "EPERM"
        )
      ) {
        throw error;
      }
    }
    if (symlinkCreated) {
      const symLines = await verifySetup(root, config, [], testAcl);
      const symCheck = symLines.find((l) => l.label === `File state lokal: ${state}`);
      expect(symCheck).toEqual({
        ok: false,
        label: `File state lokal: ${state}`,
        hint: "State harus file biasa, bukan symlink atau hardlink.",
      });
      await rm(state);
    }

    await link(target, state);
    const hardLines = await verifySetup(root, config, [], testAcl);
    const hardCheck = hardLines.find((l) => l.label === `File state lokal: ${state}`);
    expect(hardCheck).toEqual({
      ok: false,
      label: `File state lokal: ${state}`,
      hint: "State harus file biasa, bukan symlink atau hardlink.",
    });
  });

  it.skipIf(process.platform === "win32")(
    "rethrows non-ENOENT lstat errors on state file",
    async () => {
      await writeRepo("not-a-dir", "plain file");
      const config = makeConfig([], "not-a-dir/state.sqlite");
      await expect(verifySetup(root, config, [], testAcl)).rejects.toMatchObject({
        code: "ENOTDIR",
      });
    },
  );

  it("reports windsurf unsupported and empty platform selection", async () => {
    const config = makeConfig(["windsurf"]);
    const windsurfLines = await verifySetup(root, config, undefined, testAcl);
    expect(windsurfLines).toContainEqual({
      ok: false,
      label: "Windsurf",
      hint: WINDSURF_UNSUPPORTED,
    });

    const emptyLines = await verifySetup(root, makeConfig([]), [], testAcl);
    expect(emptyLines).toContainEqual({
      ok: true,
      label: "Tidak ada platform MCP yang dipilih.",
    });
  });

  it("falls back to default claude-code + cursor when config.platforms is omitted", async () => {
    const config = makeConfig(undefined);
    const lines = await verifySetup(root, config, undefined, testAcl);
    expect(lines.map((l) => l.label)).toEqual(
      expect.arrayContaining(["Claude Code: .mcp.json", "Cursor: .cursor/mcp.json"]),
    );
    expect(lines.find((l) => l.label === "Claude Code: .mcp.json")?.ok).toBe(false);
  });

  it("diagnoses missing MCP config, missing entry, foreign entry, duplicate/stale/wrong-root entries, and malformed config", async () => {
    const config = makeConfig(["claude-code"]);

    // 1. Missing file
    let lines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(lines.find((l) => l.label === "Claude Code: .mcp.json")).toEqual({
      ok: false,
      label: "Claude Code: .mcp.json",
      hint: "Entri catenext belum ada. Jalankan `catenext init` atau `catenext sync`.",
      fixKey: "init",
    });

    // 2. File exists without catenext entry
    await writeRepo(".mcp.json", JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    lines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(lines.find((l) => l.label === "Claude Code: .mcp.json")?.hint).toContain(
      "Entri catenext belum ada",
    );

    // 3. Foreign/unmanaged entry
    await writeRepo(
      ".mcp.json",
      JSON.stringify({ mcpServers: { catenext: { url: "https://other.example" } } }),
    );
    lines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(lines.find((l) => l.label === "Claude Code: .mcp.json")?.hint).toBe(
      "Nama catenext dipakai oleh entri yang tidak dikelola. Periksa secara manual.",
    );

    // 4. Duplicate catenext entries
    await writeRepo(
      ".mcp.json",
      `{"mcpServers":{"catenext":{"command":"catenext","args":["mcp","--root",${JSON.stringify(root)}]},"catenext":{"command":"catenext","args":["mcp","--root",${JSON.stringify(root)}]}}}`,
    );
    lines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(lines.find((l) => l.label === "Claude Code: .mcp.json")?.hint).toBe(
      "Entri ganda, basi, atau tidak sesuai repo. Jalankan `catenext sync --fix`.",
    );

    // 5. Wrong --root path (using antigravity which takes an absolute path)
    await writeRepo(
      ".agents/mcp_config.json",
      JSON.stringify({
        mcpServers: { catenext: { command: "catenext", args: ["mcp", "--root", "/other/repo"] } },
      }),
    );
    lines = await verifySetup(root, config, ["antigravity"], testAcl);
    expect(lines.find((l) => l.label === "Antigravity: .agents/mcp_config.json")?.hint).toBe(
      "Entri ganda, basi, atau tidak sesuai repo. Jalankan `catenext sync --fix`.",
    );

    // 6. Stale absolute script path
    await writeRepo(
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "node",
            args: [join(root, "missing-dist.js"), "mcp", "--root", root],
          },
        },
      }),
    );
    lines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(lines.find((l) => l.label === "Claude Code: .mcp.json")?.hint).toBe(
      "Entri ganda, basi, atau tidak sesuai repo. Jalankan `catenext sync --fix`.",
    );

    // 6b. Legacy unexpanded Claude workspace token -> stale (server fails closed on it)
    await writeRepo(
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          catenext: { command: "catenext", args: ["mcp", "--root", CLAUDE_ROOT_TOKEN] },
        },
      }),
    );
    lines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(lines.find((l) => l.label === "Claude Code: .mcp.json")?.hint).toBe(
      "Entri ganda, basi, atau tidak sesuai repo. Jalankan `catenext sync --fix`.",
    );

    // 7. Malformed JSON -> McpConfigError message surfaced
    await writeRepo(".mcp.json", "{broken");
    lines = await verifySetup(root, config, ["claude-code"], testAcl);
    const broken = lines.find((l) => l.label === "Claude Code: .mcp.json");
    expect(broken?.ok).toBe(false);
    expect(broken?.hint).toBeTruthy();
  });

  it("selectedAdapters inspects opencode existing file vs default opencode.jsonc", async () => {
    const adaptersDefault = await selectedAdapters(root, ["opencode"]);
    expect(adaptersDefault[0]?.path).toBe("opencode.jsonc");

    await writeRepo(".opencode/opencode.json", '{"mcp":{}}');
    const adaptersExisting = await selectedAdapters(root, ["opencode"]);
    const adapter = adaptersExisting[0];
    expect(adapter?.path).toBe(".opencode/opencode.json");
    if (!adapter) throw new Error("Expected opencode adapter");
    expect(
      entryMatchesRoot({ command: "catenext", args: ["mcp", "--root", root] }, root, adapter),
    ).toBe(true);
  });
});

describe("onboarding artifacts in verify", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "catenext-verify-artifacts-"));
  });

  it("flags missing CATENEXT.md, AGENTS block, entry pointer, and stub with numbered next-fix tips", async () => {
    const config = makeConfig(["cursor"]);
    const lines = await verifySetup(root, config, ["cursor"], testAcl);
    expect(lines.some((l) => l.id === "artifacts.master" && !l.ok)).toBe(true);
    expect(lines.some((l) => l.id === "artifacts.agents" && !l.ok)).toBe(true);
    expect(lines.some((l) => l.id === "artifacts.entry.cursor" && !l.ok)).toBe(true);
    const output = formatChecks(lines);
    expect(output).toContain("Next steps:");
    expect(output).toMatch(/1\. Jalankan `catenext/);
    expect(output).toContain("catenext sync --force");
    expect(output).toContain("catenext verify");
  });

  it("flags missing persona stubs with numbered next-fix tips", async () => {
    const config = makeConfig(["cursor"]);
    const state = stateFilePath(root, config);
    await mkdir(join(state, ".."), { recursive: true });
    const db = openDatabaseAt(state, testAcl);
    try {
      db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
        config.project_id,
        "2026-01-02T00:00:00.000Z",
      );
      db.prepare(
        "INSERT INTO personas (project_id, alias, role, rules_json) VALUES (?, ?, ?, ?)",
      ).run(config.project_id, "be", "backend", "[]");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    await chmod(state, 0o600);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      await rm(state + suffix, { force: true });
    }
    await writeRepo(MASTER_PROMPT_FILE, `${MASTER_MARKER}\nfixture\n`);
    await writeRepo("AGENTS.md", `# Fixture\n\n${BLOCK_START}\nfixture\n<!-- catenext:end -->\n`);
    await writeRepo(".cursor/CATENEXT.md", `${ENTRY_MARKER}\n`);
    await writeRepo(
      ".cursor/agents/orchestrator.md",
      `${ORCHESTRATOR_MARKER}\nYou are the orchestrator.\n`,
    );

    const lines = await verifySetup(root, config, ["cursor"], testAcl);
    const persona = lines.find((l) => l.id === "artifacts.stub.persona.be.cursor");
    expect(persona).toMatchObject({
      ok: false,
      fixKey: "sync-force",
      hint: expect.stringContaining("sync --force"),
    });
    const output = formatChecks(lines);
    expect(output).toContain("Stub persona be (cursor)");
    expect(output).toContain("Next steps:");
    expect(output).toContain("catenext sync --force");
    expect(output).toContain("catenext verify");
  });

  it("diagnoses Claude Code worker entry, settings, conflicts, trust reminder, and stub tools", async () => {
    await applyInit(
      root,
      await planInit({
        root,
        platforms: ["claude-code"],
        mcpCommand: CMD,
      }),
    );
    await writeRepo(
      ".claude/agents/orchestrator.md",
      renderOrchestratorStub({ stack: [], personas: [] }, "claude-code"),
    );
    await writeRepo(
      ".claude/agents/be.md",
      renderSubagent(
        { alias: "be", role: "backend", rules: [], repos: [], scope: "project" },
        { stack: [], personas: [] },
        "claude-code",
      ),
    );
    const config = makeConfig(["claude-code"]);

    const okLines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(okLines.find((l) => l.id === "mcp.claude.worker")?.ok).toBe(true);
    expect(okLines.find((l) => l.id === "settings.claude.local")?.ok).toBe(true);
    expect(okLines.find((l) => l.id === "settings.claude.shared")?.ok).toBe(true);
    expect(okLines.find((l) => l.id === "settings.claude.conflicts")?.ok).toBe(true);
    expect(okLines.find((l) => l.id === "stubs.claude.tools")?.ok).toBe(true);
    expect(okLines.find((l) => l.id === "settings.claude.trust")).toMatchObject({
      ok: true,
      label: expect.stringContaining("workspace trust"),
    });

    // Wrong-role catenext-worker + stale settings + conflict + stale stub frontmatter
    await writeRepo(
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "catenext",
            args: ["mcp", "--role", "orchestrator", "--root", root],
          },
          "catenext-worker": {
            command: "catenext",
            args: ["mcp", "--role", "orchestrator", "--root", root],
          },
        },
      }),
    );
    await writeRepo(
      ".claude/settings.local.json",
      JSON.stringify({
        enabledMcpjsonServers: ["catenext"],
        disabledMcpjsonServers: ["catenext-worker"],
        permissions: { allow: [], ask: [] },
      }),
    );
    await writeRepo(
      ".claude/settings.json",
      JSON.stringify({
        permissions: {
          allow: ["mcp__catenext__session_brief"],
          deny: ["Bash(catenext task approve *)", "mcp__catenext-worker__claim_task"],
        },
      }),
    );
    await writeRepo(
      ".claude/agents/orchestrator.md",
      `---\nname: orchestrator\ndescription: x\ndisallowedTools: MultiEdit\n---\n${ORCHESTRATOR_MARKER}\n`,
    );

    const badLines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(badLines.find((l) => l.id === "mcp.claude.worker")).toMatchObject({
      ok: false,
      fixKey: "sync-fix",
    });
    expect(badLines.find((l) => l.id === "settings.claude.local")).toMatchObject({
      ok: false,
      fixKey: "sync-fix",
    });
    expect(badLines.find((l) => l.id === "settings.claude.shared")).toMatchObject({
      ok: false,
      fixKey: "sync-fix",
    });
    expect(badLines.filter((l) => l.id === "settings.claude.conflicts" && !l.ok).length).toBe(3);
    expect(badLines.find((l) => l.id === "stubs.claude.tools")).toMatchObject({
      ok: false,
      fixKey: "sync-fix",
      hint: expect.stringContaining("MultiEdit"),
    });

    // Missing disallowedTools + unmanaged worker
    await writeRepo(
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "catenext",
            args: ["mcp", "--role", "orchestrator", "--root", root],
          },
          "catenext-worker": { url: "https://other.example" },
        },
      }),
    );
    await writeRepo(
      ".claude/agents/orchestrator.md",
      `---\nname: orchestrator\ndescription: x\n---\n${ORCHESTRATOR_MARKER}\n`,
    );
    const unmanagedLines = await verifySetup(root, config, ["claude-code"], testAcl);
    expect(unmanagedLines.find((l) => l.id === "mcp.claude.worker")).toMatchObject({
      ok: false,
      hint: expect.stringContaining("tidak dikelola"),
    });
    expect(unmanagedLines.find((l) => l.id === "stubs.claude.tools")).toMatchObject({
      ok: false,
      fixKey: "sync-fix",
      hint: expect.stringContaining("disallowedTools tidak ada"),
    });
  });

  it("emits approval.chat_mode warning only when approval.mode === 'chat'", async () => {
    const terminalLines = await verifySetup(root, makeConfig([]), [], testAcl);
    expect(terminalLines.find((l) => l.id === "approval.chat_mode")).toBeUndefined();

    const chatLines = await verifySetup(
      root,
      { ...makeConfig([]), approval: { mode: "chat" } },
      [],
      testAcl,
    );
    expect(chatLines.find((l) => l.id === "approval.chat_mode")).toMatchObject({
      ok: true,
      warn: true,
      hint: expect.stringContaining("catenext approval mode terminal"),
    });
  });
});

describe("formatChecks", () => {
  it("formats passing, failing with hint, and failing without hint lines", () => {
    const out = formatChecks([
      { ok: true, label: "Config valid", hint: "ignored when ok" },
      { ok: false, label: "State bad", hint: "Run chmod 600" },
      { ok: false, label: "No hint fail" },
    ]);
    expect(out).toBe(
      ["✓ Config valid", "✗ State bad\n    → Run chmod 600", "✗ No hint fail"].join("\n"),
    );
  });

  it("emits ANSI colors when styler has color enabled", async () => {
    const { createStyler } = await import("../ui/index.js");
    const colored = formatChecks([{ ok: true, label: "Config valid" }], {
      styler: createStyler({ color: true, env: {} }),
    });
    expect(colored).toContain("\u001b[");
    expect(colored).toContain("Config valid");
  });
});

describe("folder_map owner validation", () => {
  const FLEET = [
    { alias: "backend-dev", role: "backend" },
    { alias: "frontend-dev", role: "frontend" },
    { alias: "qa", role: "qa" },
  ];
  const FOLDER_MAP = [
    { glob: "api/**", persona: "be" },
    { glob: "db/**", persona: "db" },
    { glob: "docs/**", persona: "scribe" },
    { glob: "e2e/**", persona: "tester" },
    { glob: "web/**", persona: "frontend-dev" },
  ];

  function configWith(folderMap: { glob: string; persona: string }[]) {
    return CatenextConfigSchema.parse({
      ...makeConfig(["cursor"]),
      project_context: {
        schema_version: 1,
        work_style: "balanced",
        platforms: ["cursor"],
        persona_seed: "matched",
        stack: ["node"],
        commands: {},
        folder_map: folderMap,
        conventions: { commit: "conventional" },
        docs_index: [],
        confirmed: true,
        detected_at: "2026-12-02T00:00:00.000Z",
        fingerprint: "0".repeat(64),
      },
    });
  }

  async function seedPersonas(
    config: ReturnType<typeof makeConfig>,
    personas: { alias: string; role: string }[],
  ) {
    const state = stateFilePath(root, config);
    await mkdir(join(state, ".."), { recursive: true });
    const db = openDatabaseAt(state, testAcl);
    try {
      db.prepare("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(
        config.project_id,
        "2026-01-02T00:00:00.000Z",
      );
      for (const { alias, role } of personas)
        db.prepare(
          "INSERT INTO personas (project_id, alias, role, rules_json) VALUES (?, ?, ?, ?)",
        ).run(config.project_id, alias, role, "[]");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    await chmod(state, 0o600);
    for (const suffix of ["-wal", "-shm", "-journal"]) await rm(state + suffix, { force: true });
  }

  it("groups unknown owners and suggests registered personas by role or spelling", () => {
    const unknown = findUnknownFolderOwners(
      [...FOLDER_MAP, { glob: "srv/**", persona: "be" }],
      FLEET,
    );
    expect(unknown.map((u) => [u.persona, u.globs, u.suggestion])).toEqual([
      ["be", ["api/**", "srv/**"], "backend-dev"],
      ["db", ["db/**"], undefined],
      ["scribe", ["docs/**"], undefined],
      ["tester", ["e2e/**"], "qa"],
    ]);
    expect(suggestPersona("backnd-dev", FLEET)).toBe("backend-dev");
    expect(suggestPersona("be", [])).toBeUndefined();
  });

  it("rejects answers naming unknown personas with the valid list and a fix", () => {
    expect(() => assertFolderMapPersonas(FOLDER_MAP, FLEET)).toThrow(
      /folder_map merujuk persona tak dikenal: be \(api\/\*\*\); db .*\nPersona terdaftar: backend-dev \[backend\], frontend-dev \[frontend\], qa \[qa\]\.\nPerbaiki: ganti owner \(be -> backend-dev, tester -> qa\).*catenext persona set/,
    );
    expect(() => assertFolderMapPersonas([{ glob: "api/**", persona: "qa" }], FLEET)).not.toThrow();
  });

  it("expects the catalog seed only when the project has no personas yet", () => {
    const seed = { persona_seed: "minimal" as const, stack: [] };
    expect(expectedPersonas([], seed).map((p) => p.alias)).toEqual(["be", "fe", "reviewer"]);
    expect(expectedPersonas(FLEET, seed).map((p) => p.alias)).toEqual(FLEET.map((p) => p.alias));
  });

  it("validates init answers against registered personas (fresh and folder_map reconfigure)", async () => {
    const config = makeConfig(["cursor"]);
    const answers = {
      ...(configWith(FOLDER_MAP).project_context as NonNullable<CatenextConfig["project_context"]>),
      locale: "en",
    };
    // Fresh project: seed personas count, so `be` passes but `db` does not.
    await expect(
      validateAnswersPersonas(root, config, {
        ...answers,
        folder_map: [{ glob: "api/**", persona: "be" }],
      }),
    ).resolves.toBeUndefined();
    await expect(validateAnswersPersonas(root, config, answers)).rejects.toThrow(/tak dikenal.*db/);
    await seedPersonas(config, FLEET);
    await expect(validateAnswersPersonas(root, config, answers, "folder_map")).rejects.toThrow(
      /be -> backend-dev/,
    );
    // Slices that keep the stored folder_map are not re-validated here.
    await expect(validateAnswersPersonas(root, config, answers, "locale")).resolves.toBeUndefined();
  });

  it("fails doctor and verify when config folder_map names an unregistered persona", async () => {
    const config = configWith(FOLDER_MAP);
    await seedPersonas(config, FLEET);
    // Doctor reads a journal-free snapshot, so it runs before verify opens the live state.
    expect(await checkFolderMapPersonas(root, config)).toMatchObject({
      status: "error",
      message: expect.stringContaining("tester -> qa"),
    });
    const lines = await verifySetup(root, config, ["cursor"], testAcl);
    expect(lines.find((l) => l.id === "config.folder_map")).toMatchObject({
      ok: false,
      hint: expect.stringContaining("be -> backend-dev"),
    });
    expect(formatChecks(lines)).toContain("Persona terdaftar: backend-dev [backend]");

    const good = configWith([{ glob: "web/**", persona: "frontend-dev" }]);
    await seedPersonas(good, FLEET);
    expect(await checkFolderMapPersonas(root, good)).toMatchObject({ status: "ok" });
    const goodLines = await verifySetup(root, good, ["cursor"], testAcl);
    expect(goodLines.find((l) => l.id === "config.folder_map")).toMatchObject({ ok: true });
  });

  it("catenext validate reports config and --answers owners", async () => {
    const config = configWith(FOLDER_MAP);
    await writeRepo(".catenext/config.yaml", stringify(config));
    await seedPersonas(config, FLEET);
    const answersPath = join(root, "answers.yaml");
    await writeFile(
      answersPath,
      stringify({
        ...config.project_context,
        detected_at: undefined,
        fingerprint: undefined,
        locale: "en",
        folder_map: [{ glob: "api/**", persona: "backend-dev" }],
      }),
    );
    const report = await runValidate(root, answersPath);
    expect(report.ok).toBe(false);
    expect(report.checks.map((c) => [c.source.endsWith("folder_map"), c.ok])).toEqual([
      [true, false],
      [true, true],
    ]);
    expect(report.checks[0]?.message).toContain("Persona terdaftar: backend-dev [backend]");
  });
});

describe("Antigravity verify & doctor integration", () => {
  let fakeHome: string;

  beforeEach(async () => {
    fakeHome = await mkdtemp(join(tmpdir(), "catenext-ag-home-"));
  });

  afterEach(async () => {
    await rmTemp(fakeHome);
  });

  it("emits zero Antigravity checks when antigravity is not configured", async () => {
    const config = makeConfig(["cursor"]);
    await writeRepo(".catenext/config.yaml", stringify(config));
    const lines = await verifySetup(root, config, ["cursor"], { ...testAcl, homeDir: fakeHome });
    expect(
      lines.some((l) => l.id?.startsWith("antigravity.") || l.id?.startsWith("stubs.antigravity.")),
    ).toBe(false);

    const report = await runDoctor({
      cwd: root,
      version: "0.26.2",
      homeDir: fakeHome,
      ...testAcl,
      ...doctorProbes,
    });
    expect(
      report.checks.some(
        (c) => c.id.startsWith("antigravity.") || c.id.startsWith("stubs.antigravity."),
      ),
    ).toBe(false);
  });

  it("runs Antigravity frontmatter, global, and MCP root checks in verifySetup and runDoctor", async () => {
    await applyInit(
      root,
      await planInit({
        root,
        platforms: ["antigravity"],
        mcpCommand: CMD,
      }),
    );
    const config = makeConfig(["antigravity"]);
    await writeRepo(".catenext/config.yaml", stringify(config));
    const personas = [
      { alias: "be", role: "backend", scope: "project" as const, rules: [], repos: [] },
      { alias: "reviewer", role: "reviewer", scope: "project" as const, rules: [], repos: [] },
    ];
    await writeRepo(
      ".agents/agents/orchestrator.md",
      renderOrchestratorStub({ stack: ["node"], personas }, "antigravity"),
    );
    for (const p of personas) {
      await writeRepo(
        `.agents/agents/${p.alias}.md`,
        renderSubagent(p, { stack: ["node"], personas }, "antigravity"),
      );
    }

    const cleanVerify = await verifySetup(root, config, ["antigravity"], {
      ...testAcl,
      homeDir: fakeHome,
    });
    expect(cleanVerify.find((l) => l.id === "stubs.antigravity.frontmatter")).toMatchObject({
      ok: true,
    });
    expect(cleanVerify.find((l) => l.id === "stubs.antigravity.drift")).toMatchObject({
      ok: true,
    });
    expect(cleanVerify.find((l) => l.id === "antigravity.global")).toMatchObject({
      ok: true,
    });
    expect(cleanVerify.find((l) => l.id === "antigravity.mcp.root")).toMatchObject({
      ok: true,
    });

    // Introduce a global MCP config pointing to a different repo root
    const globalMcp = join(fakeHome, ".gemini", "antigravity", "mcp_config.json");
    await mkdir(join(globalMcp, ".."), { recursive: true });
    await writeFile(
      globalMcp,
      JSON.stringify({
        mcpServers: { catenext: { command: "catenext", args: ["mcp", "--root", "/other/repo"] } },
      }),
      "utf8",
    );

    const warnVerify = await verifySetup(root, config, ["antigravity"], {
      ...testAcl,
      homeDir: fakeHome,
    });
    expect(warnVerify.find((l) => l.id === "antigravity.mcp.root")).toMatchObject({
      ok: true,
      warn: true,
      hint: expect.stringContaining("/other/repo"),
    });

    const doctorReport = await runDoctor({
      cwd: root,
      version: "0.26.2",
      homeDir: fakeHome,
      ...testAcl,
      ...doctorProbes,
    });
    expect(doctorReport.checks.find((c) => c.id === "antigravity.global")).toMatchObject({
      status: "ok",
    });
    expect(doctorReport.checks.find((c) => c.id === "antigravity.mcp.root")).toMatchObject({
      status: "warning",
      path: "~/.gemini/antigravity/mcp_config.json",
    });
    expect(doctorReport.checks.find((c) => c.id === "stubs.antigravity.frontmatter")).toMatchObject(
      {
        status: "ok",
        message: "Antigravity stub frontmatter is valid.",
      },
    );
  });
});
