import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planSubagents, renderOrchestratorStub, renderSubagent } from "../../agents/subagents.js";
import { buildAntigravityGlobalSetup, buildInterviewSetup } from "../../init/interview-setup.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import type { PersonaItem } from "../types.js";
import {
  ANTIGRAVITY_GLOBAL_AGENTS_DISCOVERY_DIRS,
  ANTIGRAVITY_GLOBAL_MARKER,
  ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER,
  ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_DISPLAY_DIR,
  ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_REL_DIR,
  buildAntigravityFrontmatter,
  discoverAntigravityGlobalAgents,
  discoverAntigravityGlobalAgentsSync,
  GEMINI_GLOBAL_AGENTS_DISPLAY_DIR,
  GEMINI_GLOBAL_AGENTS_REL_DIR,
  mergeAntigravityGlobalPersonas,
  parseAntigravityFrontmatter,
  resolveAntigravityGlobalAgentConfig,
  resolveAntigravityGlobalAgentsDiscoveryDirs,
} from "./index.js";

const BE_PERSONA: PersonaItem = {
  alias: "be",
  role: "backend",
  rules: ["Own API and services"],
  repos: [],
  scope: "project",
};

const FE_PERSONA: PersonaItem = {
  alias: "fe",
  role: "frontend",
  rules: ["Own UI components"],
  repos: [],
  scope: "project",
};

const REVIEWER_PERSONA: PersonaItem = {
  alias: "reviewer",
  role: "reviewer",
  rules: ["Review handoffs"],
  repos: [],
  scope: "project",
};

let homeDir: string;
let repoRoot: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "catenext-ag-disc-home-"));
  repoRoot = await mkdtemp(join(tmpdir(), "catenext-ag-disc-repo-"));
});

afterEach(async () => {
  await rmTemp(homeDir);
  await rmTemp(repoRoot);
});

async function writeGlobalAgent(
  relDir: string,
  fileName: string,
  content: string,
): Promise<string> {
  const dir = join(homeDir, relDir);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, fileName);
  await writeFile(filePath, content, "utf8");
  return filePath;
}

describe("antigravity global discovery paths", () => {
  it("exposes global discovery directories in strict priority order", () => {
    expect(ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_REL_DIR).toBe(
      join(".gemini", "antigravity", "agents"),
    );
    expect(ANTIGRAVITY_SECONDARY_GLOBAL_AGENTS_DISPLAY_DIR).toBe("~/.gemini/antigravity/agents");
    expect(GEMINI_GLOBAL_AGENTS_REL_DIR).toBe(join(".gemini", "agents"));
    expect(GEMINI_GLOBAL_AGENTS_DISPLAY_DIR).toBe("~/.gemini/agents");

    expect(ANTIGRAVITY_GLOBAL_AGENTS_DISCOVERY_DIRS.map((d) => d.displayDir)).toEqual([
      "~/.gemini/config/agents",
      "~/.gemini/antigravity/agents",
      "~/.gemini/agents",
    ]);

    const resolved = resolveAntigravityGlobalAgentsDiscoveryDirs(homeDir);
    expect(resolved.map((d) => d.absDir)).toEqual([
      join(homeDir, ".gemini", "config", "agents"),
      join(homeDir, ".gemini", "antigravity", "agents"),
      join(homeDir, ".gemini", "agents"),
    ]);
  });
});

describe("parseAntigravityFrontmatter", () => {
  it("parses standard YAML frontmatter fields including array and CSV disallowedTools", () => {
    const parsed = parseAntigravityFrontmatter(
      [
        "---",
        "name: be",
        "description: Global backend specialist",
        "model: gemini-2.5-pro",
        "subagent: true",
        "mainAgent: false",
        "disallowedTools: [write_file, edit_file, write_file]",
        "---",
        "Body text",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      name: "be",
      description: "Global backend specialist",
      model: "gemini-2.5-pro",
      subagent: true,
      mainAgent: false,
      disallowedTools: ["write_file", "edit_file"],
    });

    const crlfCsv = parseAntigravityFrontmatter(
      [
        "---",
        "name: researcher",
        "model: gemini-2.5-flash",
        "disallowedTools: run_command, edit_file",
        "---",
        "Body",
      ].join("\r\n"),
    );
    expect(crlfCsv).toEqual({
      name: "researcher",
      model: "gemini-2.5-flash",
      disallowedTools: ["run_command", "edit_file"],
    });
  });

  it("returns empty object when frontmatter is missing or malformed", () => {
    expect(parseAntigravityFrontmatter("# Plain markdown without frontmatter")).toEqual({});
    expect(parseAntigravityFrontmatter("---\n: invalid: [yaml\n---\nbody")).toEqual({});
    expect(parseAntigravityFrontmatter("---\n- list\n- not-object\n---\nbody")).toEqual({});
  });
});

describe("discoverAntigravityGlobalAgents", () => {
  it("returns empty results when no global directories exist", async () => {
    const result = await discoverAntigravityGlobalAgents(homeDir);
    expect(result.agents).toEqual([]);
    expect(result.activeDirs).toEqual([]);
    expect(result.scannedDirs).toHaveLength(3);

    const syncResult = discoverAntigravityGlobalAgentsSync(homeDir);
    expect(syncResult.agents).toEqual([]);
    expect(syncResult.activeDirs).toEqual([]);
  });

  it("scans all 3 directories in priority order with first-match-wins per alias", async () => {
    await writeGlobalAgent(
      join(".gemini", "config", "agents"),
      "be.md",
      [
        "---",
        "name: be",
        "description: Primary config backend",
        "model: gemini-2.5-pro",
        "subagent: true",
        "mainAgent: false",
        "---",
        "Primary body",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "antigravity", "agents"),
      "be.md",
      [
        "---",
        "name: be",
        "description: Secondary backend (should lose)",
        "model: gemini-2.0-flash",
        "---",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "antigravity", "agents"),
      "researcher.md",
      [
        "---",
        "name: researcher",
        "description: Secondary Antigravity researcher",
        "model: gemini-2.5-flash",
        "---",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "agents"),
      "researcher.md",
      [
        "---",
        "name: researcher",
        "description: Gemini global researcher (should lose)",
        "model: gemini-1.5-pro",
        "---",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "agents"),
      "gemini-helper.md",
      [
        "---",
        "name: gemini-helper",
        "description: Gemini global helper",
        "model: gemini-2.5-pro",
        "---",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "config", "agents"),
      "orchestrator.md",
      [
        "---",
        "name: orchestrator",
        "description: Global Catenext orchestrator",
        "model: gemini-2.5-pro",
        "---",
        ANTIGRAVITY_GLOBAL_MARKER,
        ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER,
      ].join("\n"),
    );

    const asyncRes = await discoverAntigravityGlobalAgents(homeDir);
    const syncRes = discoverAntigravityGlobalAgentsSync(homeDir);

    for (const res of [asyncRes, syncRes]) {
      expect(res.agents.map((a) => [a.alias, a.sourceId, a.frontmatter.model])).toEqual([
        ["be", "antigravity-config", "gemini-2.5-pro"],
        ["orchestrator", "antigravity-config", "gemini-2.5-pro"],
        ["researcher", "antigravity-legacy", "gemini-2.5-flash"],
        ["gemini-helper", "gemini-global", "gemini-2.5-pro"],
      ]);
      expect(res.activeDirs.map((d) => d.id)).toEqual([
        "antigravity-config",
        "antigravity-legacy",
        "gemini-global",
      ]);

      const be = res.byAlias.get("be");
      expect(be?.managed).toBe(false);
      expect(be?.isOrchestrator).toBe(false);
      expect(be?.displayPath).toBe("~/.gemini/config/agents/be.md");

      const orch = res.byAlias.get("orchestrator");
      expect(orch?.managed).toBe(true);
      expect(orch?.isOrchestrator).toBe(true);
    }
  });

  it("ignores symlinks, non-markdown files, and unsafe filenames", async () => {
    const configDir = join(homeDir, ".gemini", "config", "agents");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "notes.txt"), "not markdown", "utf8");
    await writeFile(join(configDir, ".hidden.md"), "---\nmodel: evil\n---\n", "utf8");
    await writeFile(
      join(configDir, "valid.md"),
      "---\nname: valid\nmodel: gemini-2.5-flash\n---\n",
      "utf8",
    );

    const outside = join(homeDir, "outside.md");
    await writeFile(outside, "---\nname: escaped\nmodel: evil\n---\n", "utf8");
    await symlink(outside, join(configDir, "escaped.md"));

    // Directory symlink in secondary location should also be skipped.
    const outsideDir = join(homeDir, "outside-agents");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "sneaky.md"), "---\nname: sneaky\nmodel: evil\n---\n", "utf8");
    await mkdir(join(homeDir, ".gemini", "antigravity"), { recursive: true });
    await symlink(outsideDir, join(homeDir, ".gemini", "antigravity", "agents"));

    const asyncRes = await discoverAntigravityGlobalAgents(homeDir);
    const syncRes = discoverAntigravityGlobalAgentsSync(homeDir);

    expect(asyncRes.agents.map((a) => a.alias)).toEqual(["valid"]);
    expect(syncRes.agents.map((a) => a.alias)).toEqual(["valid"]);
  });
});

describe("global config resolution, frontmatter inheritance & persona merging", () => {
  it("inherits global model when local persona has no override, and lets local override win", async () => {
    await writeGlobalAgent(
      join(".gemini", "config", "agents"),
      "be.md",
      [
        "---",
        "name: be",
        "description: Global backend agent",
        "model: gemini-2.5-pro",
        "disallowedTools: [run_shell]",
        "---",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "config", "agents"),
      "reviewer.md",
      [
        "---",
        "name: reviewer",
        "description: Global reviewer",
        "model: gemini-2.5-pro",
        "disallowedTools: [run_command]",
        "---",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "agents"),
      "researcher.md",
      [
        "---",
        "name: researcher",
        "description: Deep research specialist",
        "model: gemini-2.5-flash",
        "---",
      ].join("\n"),
    );

    const discovered = await discoverAntigravityGlobalAgents(homeDir);
    const beGlobal = resolveAntigravityGlobalAgentConfig("be", discovered);
    expect(beGlobal?.model).toBe("gemini-2.5-pro");

    // Local persona without platform_models.antigravity inherits global model & disallowedTools
    const inheritedFm = buildAntigravityFrontmatter("be", "Backend persona", BE_PERSONA, beGlobal);
    expect(inheritedFm).toContain("model: gemini-2.5-pro");
    expect(inheritedFm).not.toContain("disallowedTools:");

    // Local persona WITH platform_models.antigravity overrides global model
    const localOverride: PersonaItem = {
      ...BE_PERSONA,
      platform_models: { antigravity: "gemini-2.5-flash" },
    };
    const overriddenFm = buildAntigravityFrontmatter(
      "be",
      "Backend persona",
      localOverride,
      beGlobal,
    );
    expect(overriddenFm).toContain("model: gemini-2.5-flash");

    // Read-verify persona keeps mandatory write_file/edit_file guardrails AND merges extra global tools
    const revGlobal = resolveAntigravityGlobalAgentConfig("reviewer", discovered);
    const revFm = buildAntigravityFrontmatter(
      "reviewer",
      "Reviewer persona",
      REVIEWER_PERSONA,
      revGlobal,
    );
    expect(revFm).toContain("model: gemini-2.5-pro");
    expect(revFm).not.toContain("disallowedTools:");
    expect(revFm).not.toContain("write_file");
    expect(revFm).not.toContain("run_command");

    // Merging personas inherits global model for matching local personas and appends non-orchestrator global agents
    const merged = mergeAntigravityGlobalPersonas([BE_PERSONA, FE_PERSONA], discovered);
    expect(merged.map((p) => p.alias)).toEqual(["be", "fe", "reviewer", "researcher"]);
    expect(merged.find((p) => p.alias === "be")?.platform_models?.antigravity).toBe(
      "gemini-2.5-pro",
    );
    expect(merged.find((p) => p.alias === "fe")?.platform_models).toBeUndefined();
    expect(merged.find((p) => p.alias === "researcher")).toMatchObject({
      alias: "researcher",
      role: "global",
      rules: ["Deep research specialist"],
      platform_models: { antigravity: "gemini-2.5-flash" },
    });
  });
});

describe("subagents & orchestrator integration (Antigravity-only)", () => {
  it("applies global agent configs and routing to Antigravity while leaving other platforms unchanged", async () => {
    await writeGlobalAgent(
      join(".gemini", "config", "agents"),
      "orchestrator.md",
      [
        "---",
        "name: orchestrator",
        "description: My global orchestrator",
        "model: gemini-2.5-pro",
        "---",
      ].join("\n"),
    );
    await writeGlobalAgent(
      join(".gemini", "config", "agents"),
      "be.md",
      ["---", "name: be", "description: My global backend", "model: gemini-2.5-pro", "---"].join(
        "\n",
      ),
    );
    await writeGlobalAgent(
      join(".gemini", "agents"),
      "researcher.md",
      [
        "---",
        "name: researcher",
        "description: Global research agent",
        "model: gemini-2.5-flash",
        "---",
      ].join("\n"),
    );

    const discovered = await discoverAntigravityGlobalAgents(homeDir);
    const ctx = { stack: ["typescript"], personas: [BE_PERSONA] };

    // Direct render helpers
    const agSub = renderSubagent(BE_PERSONA, ctx, "antigravity", {
      antigravityGlobalAgents: discovered,
    });
    expect(agSub).toContain("model: gemini-2.5-pro");

    const agOrch = renderOrchestratorStub(ctx, "antigravity", {
      antigravityGlobalAgents: discovered,
    });
    expect(agOrch).toContain("model: gemini-2.5-pro");
    expect(agOrch).toContain("`be` (backend)");
    expect(agOrch).toContain("`researcher` (global)");

    // Other platforms remain byte-for-byte identical even when global agents are passed
    for (const platform of ["claude-code", "cursor", "codex", "opencode", "vscode"] as const) {
      expect(
        renderSubagent(BE_PERSONA, ctx, platform, { antigravityGlobalAgents: discovered }),
      ).toBe(renderSubagent(BE_PERSONA, ctx, platform));
      expect(renderOrchestratorStub(ctx, platform, { antigravityGlobalAgents: discovered })).toBe(
        renderOrchestratorStub(ctx, platform),
      );
    }

    // planSubagents with injectable antigravityHomeDir keeps workspace overrides scoped to local personas
    const planned = await planSubagents(
      repoRoot,
      [BE_PERSONA],
      ["antigravity", "claude-code"],
      { stack: ["typescript"] },
      { antigravityHomeDir: homeDir },
    );

    const agPaths = planned.edits
      .filter((e) => e.path.startsWith(join(".agents", "agents")))
      .map((e) => e.path);
    expect(agPaths).toEqual([
      join(".agents", "agents", "orchestrator.md"),
      join(".agents", "agents", "be.md"),
    ]);

    const agOrchEdit = planned.edits.find(
      (e) => e.path === join(".agents", "agents", "orchestrator.md"),
    );
    expect(agOrchEdit?.after).toContain("model: gemini-2.5-pro");
    expect(agOrchEdit?.after).toContain("`researcher` (global)");

    const agBeEdit = planned.edits.find((e) => e.path === join(".agents", "agents", "be.md"));
    expect(agBeEdit?.after).toContain("model: gemini-2.5-pro");

    // Claude Code stub is completely unaffected
    const claudeBeEdit = planned.edits.find((e) => e.path === join(".claude", "agents", "be.md"));
    expect(claudeBeEdit?.after).toContain("model: inherit");
    expect(claudeBeEdit?.after).not.toContain("gemini-2.5-pro");
  });
});

describe("interview-setup global discovery integration", () => {
  it("surfaces discovered Antigravity/Gemini global agents in platform, personas, and antigravity_global cards", async () => {
    await writeGlobalAgent(
      join(".gemini", "config", "agents"),
      "be.md",
      "---\nname: be\nmodel: gemini-2.5-pro\n---\n",
    );
    await writeGlobalAgent(
      join(".gemini", "agents"),
      "researcher.md",
      "---\nname: researcher\nmodel: gemini-2.5-flash\n---\n",
    );

    // Without options: deterministic default behavior (never reads real $HOME)
    const defaultPlatform = buildInterviewSetup(repoRoot, "platform");
    expect(defaultPlatform.hint).toBeUndefined();
    const defaultGlobalCard = buildInterviewSetup(repoRoot, "antigravity_global");
    expect(defaultGlobalCard).toEqual(buildAntigravityGlobalSetup());

    // With injectable antigravityHomeDir: detects antigravity and lists discovered global agents
    const platformCard = buildInterviewSetup(repoRoot, "platform", [], {
      antigravityHomeDir: homeDir,
    });
    expect(platformCard.recommended_ids).toContain("antigravity");
    const agOpt = platformCard.options.find((o) => o.id === "antigravity");
    expect(agOpt?.why).toContain("be, researcher");
    expect(platformCard.hint).toContain("~/.gemini/config/agents");
    expect(platformCard.hint).toContain("~/.gemini/agents");

    const personasCard = buildInterviewSetup(repoRoot, "personas", ["node"], {
      antigravityHomeDir: homeDir,
    });
    expect(personasCard.hint).toContain("be, researcher");

    const globalCard = buildInterviewSetup(repoRoot, "antigravity_global", [], {
      antigravityHomeDir: homeDir,
    });
    expect(globalCard.hint).toContain("be, researcher");
  });
});
