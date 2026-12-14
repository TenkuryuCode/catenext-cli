import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORCHESTRATOR_MARKER,
  renderOrchestratorStub,
  renderSubagent,
  SUBAGENT_MARKER,
  versionMarkerLine,
} from "../../agents/subagents.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import type { PersonaItem } from "../types.js";
import { applyAntigravityGlobalEdits, planAntigravityGlobalSync } from "./global-sync.js";
import {
  antigravityArtifactFinding,
  antigravityStubDriftIssues,
  doctorAntigravity,
  inspectAntigravityGlobalSync,
  inspectAntigravityMcpRootMismatch,
  inspectAntigravityStubDrift,
  inspectAntigravityStubFrontmatter,
  parseAntigravityDisallowedTools,
  parseAntigravityTools,
  validateAntigravityStubFrontmatter,
  verifyAntigravity,
} from "./verify.js";

const PERSONAS: PersonaItem[] = [
  { alias: "be", role: "backend", scope: "project", rules: ["Own API"], repos: [] },
  { alias: "reviewer", role: "reviewer", scope: "project", rules: ["Read only"], repos: [] },
  { alias: "architect", role: "architect", scope: "project", rules: ["Design only"], repos: [] },
];

let root: string;
let homeDir: string;

async function writeAt(base: string, rel: string, content: string): Promise<void> {
  const full = join(base, rel);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content, "utf8");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-ag-verify-root-"));
  homeDir = await mkdtemp(join(tmpdir(), "catenext-ag-verify-home-"));
});

afterEach(async () => {
  await rmTemp(root);
  await rmTemp(homeDir);
});

describe("Antigravity frontmatter & stub validation", () => {
  it("parses tools and disallowedTools from inline array or comma-separated YAML", () => {
    expect(
      parseAntigravityTools(
        "---\nname: be\ntools: [read_file, write_file, edit_file, run_command]\n---\n",
      ),
    ).toEqual(["read_file", "write_file", "edit_file", "run_command"]);
    expect(parseAntigravityTools("---\nname: be\ntools: read_file, run_command\n---\n")).toEqual([
      "read_file",
      "run_command",
    ]);
    expect(parseAntigravityTools("---\nname: be\n---\n")).toBeNull();

    expect(
      parseAntigravityDisallowedTools(
        "---\nname: reviewer\ndisallowedTools: [write_file, edit_file, run_command]\n---\n",
      ),
    ).toEqual(["write_file", "edit_file", "run_command"]);
    expect(
      parseAntigravityDisallowedTools(
        "---\nname: reviewer\ndisallowedTools: write_file, edit_file\n---\n",
      ),
    ).toEqual(["write_file", "edit_file"]);
    expect(parseAntigravityDisallowedTools("---\nname: be\n---\n")).toBeNull();
    expect(parseAntigravityDisallowedTools("no frontmatter")).toBeNull();
  });

  it("passes for generated orchestrator, standard persona, and read-verify persona stubs", async () => {
    const ctx = { stack: ["node"], personas: PERSONAS };
    await writeAt(
      root,
      ".agents/agents/orchestrator.md",
      renderOrchestratorStub(ctx, "antigravity"),
    );
    for (const p of PERSONAS) {
      await writeAt(root, `.agents/agents/${p.alias}.md`, renderSubagent(p, ctx, "antigravity"));
    }
    // User-owned non-Catenext file should be ignored
    await writeAt(
      root,
      ".agents/agents/custom-user.md",
      "# My personal agent without frontmatter\n",
    );

    const check = await inspectAntigravityStubFrontmatter(
      root,
      PERSONAS.map(({ alias, role }) => ({ alias, role })),
    );
    expect(check).toEqual({
      id: "stubs.antigravity.frontmatter",
      ok: true,
      label: expect.stringContaining("Frontmatter stub Antigravity"),
    });
  });

  it("returns null when no Catenext stubs exist under .agents/agents", async () => {
    await writeAt(root, ".agents/agents/user-only.md", "# Custom agent\n");
    const check = await inspectAntigravityStubFrontmatter(root, [{ alias: "be", role: "backend" }]);
    expect(check).toBeNull();
  });

  it("flags missing frontmatter, wrong subagent/mainAgent, and missing read-verify tools allowlist", async () => {
    await writeAt(
      root,
      ".agents/agents/orchestrator.md",
      `${ORCHESTRATOR_MARKER}\nNo frontmatter here\n`,
    );
    await writeAt(
      root,
      ".agents/agents/be.md",
      [
        "---",
        "name: wrong-name",
        "description: Backend persona",
        "model: inherit",
        "subagent: false",
        "mainAgent: true",
        "---",
        SUBAGENT_MARKER,
        "",
        "Body",
      ].join("\n"),
    );
    await writeAt(
      root,
      ".agents/agents/reviewer.md",
      [
        "---",
        "name: reviewer",
        "description: Reviewer persona",
        "model: inherit",
        "subagent: true",
        "mainAgent: false",
        "disallowedTools: [write_file]",
        "---",
        SUBAGENT_MARKER,
        "",
        "Body",
      ].join("\n"),
    );
    await writeAt(
      root,
      ".agents/agents/architect.md",
      [
        "---",
        "name: architect",
        "description: Architect persona",
        "model: inherit",
        "subagent: true",
        "mainAgent: false",
        "---",
        SUBAGENT_MARKER,
        "",
        "Body",
      ].join("\n"),
    );

    const check = await inspectAntigravityStubFrontmatter(
      root,
      PERSONAS.map(({ alias, role }) => ({ alias, role })),
    );
    expect(check?.ok).toBe(false);
    expect(check?.fixKey).toBe("sync-force");
    expect(check?.hint).toContain("frontmatter YAML tidak ada");
    expect(check?.hint).toContain("be.md: name");
    expect(check?.hint).toContain("be.md: subagent: true");
    expect(check?.hint).toContain("be.md: mainAgent: false");
    expect(check?.hint).toContain("be.md: tools (write_file, edit_file, run_command) tidak ada");
    expect(check?.hint).toContain("be.md: commandExecutionPolicy");
    expect(check?.hint).toContain("reviewer.md: tools (allowlist) tidak ada");
    expect(check?.hint).toContain("architect.md: tools (allowlist) tidak ada");
    expect(check?.hint).not.toContain("inheritMcp");
    expect(check?.hint).not.toContain("disallowedTools");
  });

  it("validates single stub frontmatter directly including coding tool access and read-verify guardrails", () => {
    const issues = validateAntigravityStubFrontmatter(
      ".agents/agents/be.md",
      "---\nname: be\n---\n",
      {
        alias: "be",
        role: "backend",
        isOrchestrator: false,
      },
    );
    expect(issues).toEqual([
      ".agents/agents/be.md: description",
      ".agents/agents/be.md: model",
      ".agents/agents/be.md: subagent: true",
      ".agents/agents/be.md: mainAgent: false",
      ".agents/agents/be.md: tools (write_file, edit_file, run_command) tidak ada",
      ".agents/agents/be.md: commandExecutionPolicy",
    ]);

    const partialCoding = validateAntigravityStubFrontmatter(
      ".agents/agents/be.md",
      [
        "---",
        "name: be",
        "description: Backend",
        "model: inherit",
        "subagent: true",
        "mainAgent: false",
        "tools: [read_file]",
        "inheritMcp: true",
        "commandExecutionPolicy: auto",
        "---",
      ].join("\n"),
      { alias: "be", role: "backend", isOrchestrator: false },
    );
    expect(partialCoding).toEqual([
      ".agents/agents/be.md: tools kurang write_file, edit_file, run_command",
    ]);

    const forbiddenReadVerify = validateAntigravityStubFrontmatter(
      ".agents/agents/reviewer.md",
      [
        "---",
        "name: reviewer",
        "description: Reviewer",
        "model: inherit",
        "subagent: true",
        "mainAgent: false",
        "tools: [read_file, run_command, edit_file]",
        "inheritMcp: false",
        "disallowedTools: [write_file, edit_file]",
        "---",
      ].join("\n"),
      { alias: "reviewer", role: "reviewer", isOrchestrator: false },
    );
    expect(forbiddenReadVerify).toEqual([
      ".agents/agents/reviewer.md: tools tidak boleh memuat edit_file",
    ]);

    const missingOrchestratorFields = validateAntigravityStubFrontmatter(
      ".agents/agents/orchestrator.md",
      "---\nname: orchestrator\ndescription: Orchestrator\nmodel: inherit\n---\n",
      { alias: "orchestrator", isOrchestrator: true },
    );
    expect(missingOrchestratorFields).toEqual([
      ".agents/agents/orchestrator.md: subagent: false",
      ".agents/agents/orchestrator.md: mainAgent: true",
      ".agents/agents/orchestrator.md: tools (read_file, run_command, invoke_subagent, send_message) tidak ada",
    ]);

    const partialOrchestratorTools = validateAntigravityStubFrontmatter(
      ".agents/agents/orchestrator.md",
      [
        "---",
        "name: orchestrator",
        "description: Orchestrator",
        "model: inherit",
        "subagent: false",
        "mainAgent: true",
        "tools: [read_file, send_message]",
        "inheritMcp: true",
        "---",
      ].join("\n"),
      { alias: "orchestrator", isOrchestrator: true },
    );
    expect(partialOrchestratorTools).toEqual([
      ".agents/agents/orchestrator.md: tools kurang run_command, invoke_subagent",
    ]);

    const validOrchestrator = validateAntigravityStubFrontmatter(
      ".agents/agents/orchestrator.md",
      [
        "---",
        "name: orchestrator",
        "description: Orchestrator",
        "model: inherit",
        "subagent: false",
        "mainAgent: true",
        "tools: [read_file, run_command, invoke_subagent, send_message]",
        "inheritMcp: true",
        "---",
      ].join("\n"),
      { alias: "orchestrator", isOrchestrator: true },
    );
    expect(validOrchestrator).toEqual([]);
  });
});

describe("Antigravity stub drift detection", () => {
  it("treats legacy inheritMcp/disallowedTools stubs as fixable warning drift, not an error", async () => {
    const ctx = { stack: ["node"], personas: PERSONAS };
    const bePersona = PERSONAS[0];
    if (!bePersona) throw new Error("missing fixture persona");
    const fresh = renderSubagent(bePersona, ctx, "antigravity");
    const legacy = fresh.replace(
      /\n---\n/,
      "\ninheritMcp: false\ndisallowedTools: [manage_task]\n---\n",
    );
    await writeAt(root, ".agents/agents/be.md", legacy);

    const frontmatter = await inspectAntigravityStubFrontmatter(root, [
      { alias: "be", role: "backend" },
    ]);
    expect(frontmatter?.ok).toBe(true);

    const drift = await inspectAntigravityStubDrift(
      root,
      [{ alias: "be", role: "backend" }],
      "0.0.0-dev",
    );
    expect(drift).toMatchObject({ ok: true, warn: true, fixKey: "sync-fix" });
    expect(drift?.hint).toContain("inheritMcp, disallowedTools");
  });

  it("passes for up-to-date stubs and flags version/body drift or legacy .agents/catenext stubs", async () => {
    const ctx = { stack: ["node"], personas: PERSONAS };
    await writeAt(
      root,
      ".agents/agents/orchestrator.md",
      renderOrchestratorStub(ctx, "antigravity"),
    );
    const bePersona = PERSONAS[0];
    if (!bePersona) throw new Error("missing fixture persona");
    await writeAt(root, ".agents/agents/be.md", renderSubagent(bePersona, ctx, "antigravity"));

    const clean = await inspectAntigravityStubDrift(
      root,
      [{ alias: "be", role: "backend" }],
      "0.26.2",
    );
    expect(clean?.ok).toBe(true);

    // Inject version marker mismatch + body hash mismatch
    const body = "Edited body\n";
    const drifted = [
      "---",
      "name: be",
      "description: Backend",
      "model: inherit",
      "subagent: true",
      "mainAgent: false",
      "---",
      SUBAGENT_MARKER,
      versionMarkerLine("0.10.0", "Original body\n"),
      "",
      body,
    ].join("\n");
    await writeAt(root, ".agents/agents/be.md", drifted);
    await writeAt(root, ".agents/catenext/legacy-be.md", `${SUBAGENT_MARKER}\nLegacy stub\n`);

    const drift = await inspectAntigravityStubDrift(
      root,
      [{ alias: "be", role: "backend" }],
      "0.26.2",
    );
    expect(drift?.ok).toBe(false);
    expect(drift?.id).toBe("stubs.antigravity.drift");
    expect(drift?.hint).toContain("versi stub v0.10.0 (CLI v0.26.2)");
    expect(drift?.hint).toContain("isi body (hash)");
    expect(drift?.hint).toContain("stub lokasi lama");

    expect(
      antigravityStubDriftIssues(".agents/agents/be.md", drifted, {
        alias: "be",
        isOrchestrator: false,
        cliVersion: "0.26.2",
      }),
    ).toEqual([
      ".agents/agents/be.md: versi stub v0.10.0 (CLI v0.26.2)",
      ".agents/agents/be.md: isi body (hash)",
    ]);
  });
});

describe("Antigravity global sync status", () => {
  it("reports ok (non-blocking) when user has not opted in to global sync", async () => {
    const status = await inspectAntigravityGlobalSync({ homeDir });
    expect(status.optedIn).toBe(false);
    expect(status.managedAgents).toBe(0);
    expect(status.managedSkills).toBe(0);
    expect(status.issues).toEqual([]);

    const verifyLines = await verifyAntigravity(root, { homeDir });
    const globalLine = verifyLines.find((l) => l.id === "antigravity.global");
    expect(globalLine).toMatchObject({ ok: true });
    expect(globalLine?.warn).toBeUndefined();

    const doctorFindings = await doctorAntigravity(root, { homeDir });
    expect(doctorFindings.find((f) => f.id === "antigravity.global")).toMatchObject({
      status: "ok",
    });
  });

  it("counts managed global agents and skills when opted in and ignores unmanaged user files", async () => {
    // Plant unmanaged user files first
    await writeAt(homeDir, ".gemini/config/agents/personal.md", "# Personal user agent\n");
    await writeAt(homeDir, ".gemini/config/skills/personal/SKILL.md", "# Personal skill\n");

    const plan = await planAntigravityGlobalSync({
      homeDir,
      agents: true,
      skills: true,
      personas: PERSONAS,
    });
    await applyAntigravityGlobalEdits(plan.edits, { homeDir });

    const status = await inspectAntigravityGlobalSync({ homeDir });
    expect(status.optedIn).toBe(true);
    expect(status.managedAgents).toBe(PERSONAS.length + 1); // personas + orchestrator
    expect(status.managedSkills).toBeGreaterThan(0);
    expect(status.issues).toEqual([]);

    const verifyLines = await verifyAntigravity(root, { homeDir });
    const globalLine = verifyLines.find((l) => l.id === "antigravity.global");
    expect(globalLine).toMatchObject({ ok: true });
    expect(globalLine?.warn).toBeUndefined();
    expect(globalLine?.label).toContain(`${PERSONAS.length + 1} agen`);

    const doctorFindings = await doctorAntigravity(root, { homeDir });
    expect(doctorFindings.find((f) => f.id === "antigravity.global")).toMatchObject({
      status: "ok",
      message: expect.stringContaining(`${PERSONAS.length + 1} managed agents`),
    });
  });

  it("warns when opted-in managed global stubs have broken frontmatter", async () => {
    await writeAt(
      homeDir,
      ".gemini/config/agents/reviewer.md",
      [
        "---",
        "name: reviewer",
        "description: Global reviewer",
        "model: inherit",
        "subagent: true",
        "mainAgent: false",
        "---",
        "<!-- catenext:global -->",
        "<!-- catenext:persona -->",
        "You are Catenext persona **reviewer** (role: reviewer).",
      ].join("\n"),
    );
    await writeAt(
      homeDir,
      ".gemini/config/skills/broken-skill/SKILL.md",
      ["---", "name: wrong-name", "---", "<!-- catenext:global -->", "Body"].join("\n"),
    );

    const status = await inspectAntigravityGlobalSync({ homeDir });
    expect(status.optedIn).toBe(true);
    expect(status.issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("reviewer.md: tools (allowlist)"),
        expect.stringContaining("broken-skill/SKILL.md: name"),
        expect.stringContaining("broken-skill/SKILL.md: description"),
      ]),
    );

    const verifyLines = await verifyAntigravity(root, { homeDir });
    expect(verifyLines.find((l) => l.id === "antigravity.global")).toMatchObject({
      ok: true,
      warn: true,
      hint: expect.stringContaining("catenext init --platform antigravity --global"),
    });

    const doctorFindings = await doctorAntigravity(root, { homeDir });
    expect(doctorFindings.find((f) => f.id === "antigravity.global")).toMatchObject({
      status: "warning",
      fix: expect.stringContaining("--global"),
    });
  });
});

describe("Antigravity MCP repo root mismatch detection", () => {
  it("reports no mismatch when workspace and global MCP configs match active root", async () => {
    await writeAt(
      root,
      ".agents/mcp_config.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "node",
            args: ["cli.js", "mcp", "--platform", "antigravity", "--root", root],
            cwd: root,
          },
        },
      }),
    );
    await writeAt(
      homeDir,
      ".gemini/config/mcp_config.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "catenext",
            args: ["mcp", "--root", `$${"{workspaceFolder}"}`],
          },
        },
      }),
    );

    expect(await inspectAntigravityMcpRootMismatch(root, { homeDir })).toEqual([]);

    const verifyLines = await verifyAntigravity(root, { homeDir });
    const mcpLine = verifyLines.find((l) => l.id === "antigravity.mcp.root");
    expect(mcpLine).toMatchObject({ ok: true });
    expect(mcpLine?.warn).toBeUndefined();

    const doctorFindings = await doctorAntigravity(root, { homeDir });
    expect(doctorFindings.find((f) => f.id === "antigravity.mcp.root")).toMatchObject({
      status: "ok",
    });
  });

  it("detects mismatches in workspace .agents/mcp_config.json (--root, --project, cwd)", async () => {
    await writeAt(
      root,
      ".agents/mcp_config.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "node",
            args: ["cli.js", "mcp", "--root", "/other/repo-a", "--project=/other/repo-b"],
            cwd: "/other/repo-c",
          },
        },
      }),
    );

    const mismatches = await inspectAntigravityMcpRootMismatch(root, { homeDir });
    expect(mismatches).toHaveLength(3);
    expect(mismatches.map((m) => [m.scope, m.source, m.configuredRoot])).toEqual([
      ["workspace", "cwd", "/other/repo-c"],
      ["workspace", "--root", "/other/repo-a"],
      ["workspace", "--project", "/other/repo-b"],
    ]);

    const verifyLines = await verifyAntigravity(root, { homeDir });
    expect(verifyLines.find((l) => l.id === "antigravity.mcp.root")).toMatchObject({
      ok: true,
      warn: true,
      fixKey: "sync-fix",
      hint: expect.stringContaining("/other/repo-a"),
    });

    const doctorFindings = await doctorAntigravity(root, { homeDir });
    const mcpFindings = doctorFindings.filter((f) => f.id === "antigravity.mcp.root");
    expect(mcpFindings).toHaveLength(3);
    expect(mcpFindings[0]).toMatchObject({
      status: "warning",
      path: ".agents/mcp_config.json",
      fix: "catenext sync --fix --dry-run",
    });
  });

  it("detects mismatches in global ~/.gemini/config/mcp_config.json and ~/.gemini/antigravity/mcp_config.json", async () => {
    await writeAt(
      homeDir,
      ".gemini/config/mcp_config.json",
      JSON.stringify({
        mcpServers: {
          catenext: { command: "catenext", args: ["mcp", "--root=/global/other-1"] },
        },
      }),
    );
    await writeAt(
      homeDir,
      ".gemini/antigravity/mcp_config.json",
      JSON.stringify({
        mcpServers: {
          catenext: { command: "catenext", args: ["mcp", "--project", "/global/other-2"] },
        },
      }),
    );

    const mismatches = await inspectAntigravityMcpRootMismatch(root, { homeDir });
    expect(mismatches.map((m) => [m.scope, m.displayPath, m.source, m.configuredRoot])).toEqual([
      ["global", "~/.gemini/config/mcp_config.json", "--root", "/global/other-1"],
      ["global", "~/.gemini/antigravity/mcp_config.json", "--project", "/global/other-2"],
    ]);

    const verifyLines = await verifyAntigravity(root, { homeDir });
    const line = verifyLines.find((l) => l.id === "antigravity.mcp.root");
    expect(line).toMatchObject({
      ok: true,
      warn: true,
      hint: expect.stringContaining("~/.gemini/antigravity/mcp_config.json"),
    });
    expect(line?.fixKey).toBeUndefined();

    const doctorFindings = await doctorAntigravity(root, { homeDir });
    expect(
      doctorFindings.filter((f) => f.id === "antigravity.mcp.root" && f.status === "warning"),
    ).toHaveLength(2);
  });

  it("tolerates malformed JSON in MCP configs without throwing", async () => {
    await writeAt(root, ".agents/mcp_config.json", "{ invalid json");
    await writeAt(homeDir, ".gemini/config/mcp_config.json", "not json");
    expect(await inspectAntigravityMcpRootMismatch(root, { homeDir })).toEqual([]);
  });
});

describe("antigravityArtifactFinding", () => {
  it("maps Antigravity stub check lines and returns null for unrelated lines", () => {
    expect(
      antigravityArtifactFinding({
        id: "stubs.antigravity.frontmatter",
        ok: true,
        label: "Frontmatter stub Antigravity: .agents/agents",
      }),
    ).toEqual({
      id: "stubs.antigravity.frontmatter",
      status: "ok",
      message: "Antigravity stub frontmatter is valid.",
      path: ".agents/agents",
    });

    expect(
      antigravityArtifactFinding({
        id: "stubs.antigravity.drift",
        ok: false,
        label: "Drift stub Antigravity: .agents/agents",
        hint: "Stub drift Antigravity: legacy",
      }),
    ).toEqual({
      id: "stubs.antigravity.drift",
      status: "warning",
      message: "Stub drift Antigravity: legacy",
      path: ".agents/agents",
    });

    expect(
      antigravityArtifactFinding({
        id: "artifacts.master",
        ok: true,
        label: "Master prompt: CATENEXT.md",
      }),
    ).toBeNull();
  });
});
