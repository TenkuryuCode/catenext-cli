import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import {
  discoverOpenCodeGlobalAgents,
  discoverOpenCodeGlobalAgentsSync,
  discoverOpenCodeGlobalConfig,
  discoverOpenCodeGlobalConfigSync,
  parseOpenCodeAgentFrontmatter,
  recommendOpenCodeGlobalAgents,
  resolveOpenCodeGlobalAgentConfig,
} from "./index.js";

let homeDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "catenext-opencode-disc-home-"));
});

afterEach(async () => {
  await rmTemp(homeDir);
});

async function writeOpenCodeGlobalFile(relPath: string, content: string): Promise<string> {
  const filePath = join(homeDir, relPath);
  const parent = join(filePath, "..");
  await mkdir(parent, { recursive: true });
  await writeFile(filePath, content, "utf8");
  return filePath;
}

describe("parseOpenCodeAgentFrontmatter", () => {
  it("parses YAML frontmatter fields including nested permission rules", () => {
    const parsed = parseOpenCodeAgentFrontmatter(
      [
        "---",
        "name: be",
        "description: Global backend agent",
        "model: anthropic/claude-sonnet-4-5",
        "mode: subagent",
        "permission:",
        "  edit: allow",
        "  bash:",
        "    git status: allow",
        "    rm -rf: deny",
        "  webfetch: false",
        "---",
        "Body instructions",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      name: "be",
      description: "Global backend agent",
      model: "anthropic/claude-sonnet-4-5",
      mode: "subagent",
      permission: {
        edit: "allow",
        bash: {
          "git status": "allow",
          "rm -rf": "deny",
        },
        webfetch: false,
      },
    });

    const crlf = parseOpenCodeAgentFrontmatter(
      ["---", "name: rev", "mode: subagent", "model: openai/gpt-5", "---", "Body"].join("\r\n"),
    );
    expect(crlf).toEqual({
      name: "rev",
      mode: "subagent",
      model: "openai/gpt-5",
    });
  });

  it("returns empty object when frontmatter is missing or malformed", () => {
    expect(parseOpenCodeAgentFrontmatter("# Plain markdown")).toEqual({});
    expect(parseOpenCodeAgentFrontmatter("---\n: bad: [yaml\n---\nbody")).toEqual({});
    expect(parseOpenCodeAgentFrontmatter("---\n- list\n---\nbody")).toEqual({});
  });
});

describe("discoverOpenCodeGlobalConfig & discoverOpenCodeGlobalAgents", () => {
  it("returns empty results when ~/.config/opencode does not exist", async () => {
    const asyncRes = await discoverOpenCodeGlobalConfig(homeDir);
    const asyncAlias = await discoverOpenCodeGlobalAgents(homeDir);
    const syncRes = discoverOpenCodeGlobalConfigSync(homeDir);
    const syncAlias = discoverOpenCodeGlobalAgentsSync(homeDir);

    for (const res of [asyncRes, asyncAlias, syncRes, syncAlias]) {
      expect(res.agents).toEqual([]);
      expect(res.activeDirs).toEqual([]);
      expect(res.hasConfigFile).toBe(false);
      expect(res.hasGlobalConfig).toBe(false);
      expect(res.defaultModel).toBeUndefined();
    }
  });

  it("scans agents/*.md -> agent/*.md -> opencode.jsonc -> opencode.json in strict priority order without leaking secrets", async () => {
    // 1. Primary plural directory (~/.config/opencode/agents/*.md)
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "agents", "be.md"),
      [
        "---",
        "name: backend-primary",
        "description: Primary markdown backend",
        "model: anthropic/claude-sonnet-4-5",
        "mode: subagent",
        "permission:",
        "  edit: allow",
        "---",
        "Backend body",
      ].join("\n"),
    );
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "agents", "orchestrator.md"),
      [
        "---",
        "name: orchestrator",
        "description: Global orchestrator",
        "---",
        "<!-- catenext:global -->",
        "<!-- catenext:global-orchestrator -->",
      ].join("\n"),
    );

    // 2. Legacy singular directory (~/.config/opencode/agent/*.md)
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "agent", "be.md"),
      "---\nname: be\nmodel: should-lose/legacy\n---\n",
    );
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "agent", "reviewer.md"),
      [
        "---",
        "name: reviewer",
        "description: Legacy singular reviewer",
        "model: openai/o3",
        "mode: subagent",
        "permission:",
        "  edit: deny",
        "---",
        "<!-- catenext:persona -->",
      ].join("\n"),
    );

    // 3. Global opencode.jsonc (with comments, trailing commas, and secrets that must be ignored)
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "opencode.jsonc"),
      [
        "{",
        "  // Default model for OpenCode",
        '  "model": "anthropic/claude-opus-4-5",',
        '  "provider": {',
        '    "anthropic": { "options": { "apiKey": "sk-ant-secret-key-do-not-leak" } },',
        "  },",
        '  "agent": {',
        '    "be": { "model": "should-lose/jsonc", "description": "Should not overwrite markdown" },',
        '    "researcher": {',
        '      "description": "Config-defined researcher",',
        '      "model": "google/gemini-2.5-pro",',
        '      "mode": "subagent",',
        '      "permission": { "edit": "deny" },',
        '      "apiKey": "sk-inline-secret",',
        "    },",
        '    "../escape": { "model": "evil/model" },',
        "  },",
        "}",
      ].join("\n"),
    );

    // 4. Global opencode.json (lower priority than opencode.jsonc)
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "opencode.json"),
      JSON.stringify({
        model: "should-lose/json-default",
        agents: {
          researcher: { model: "should-lose/json" },
          qa: {
            description: "JSON fallback QA agent",
            mode: "subagent",
          },
        },
      }),
    );

    const asyncRes = await discoverOpenCodeGlobalConfig(homeDir);
    const syncRes = discoverOpenCodeGlobalConfigSync(homeDir);

    for (const res of [asyncRes, syncRes]) {
      expect(res.hasConfigFile).toBe(true);
      expect(res.hasGlobalConfig).toBe(true);
      expect(res.defaultModel).toBe("anthropic/claude-opus-4-5");
      expect(res.activeConfigDisplayPath).toBe("~/.config/opencode/opencode.jsonc");
      expect(res.activeDirs.map((d) => d.id)).toEqual(["opencode-agents", "opencode-agent"]);

      // Secrets must never appear anywhere in the discovery result
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("sk-ant-secret-key-do-not-leak");
      expect(serialized).not.toContain("sk-inline-secret");

      expect(res.agents.map((a) => [a.alias, a.sourceId, a.frontmatter.model])).toEqual([
        ["be", "opencode-agents", "anthropic/claude-sonnet-4-5"],
        ["orchestrator", "opencode-agents", undefined],
        ["reviewer", "opencode-agent", "openai/o3"],
        ["researcher", "opencode-config-jsonc", "google/gemini-2.5-pro"],
        ["qa", "opencode-config-json", undefined],
      ]);

      expect(res.byAlias.get("backend-primary")?.alias).toBe("be");
      expect(res.byAlias.get("orchestrator")?.isOrchestrator).toBe(true);
      expect(res.byAlias.get("orchestrator")?.managed).toBe(true);
      expect(res.byAlias.get("reviewer")?.managed).toBe(true);
      expect(res.byAlias.get("researcher")?.displayPath).toBe(
        "~/.config/opencode/opencode.jsonc#researcher",
      );
    }
  });

  it("ignores symlinked files, symlinked dirs, unsafe filenames, and malformed JSONC", async () => {
    const configDir = join(homeDir, ".config", "opencode");
    const agentsDir = join(configDir, "agents");
    await mkdir(agentsDir, { recursive: true });

    await writeFile(join(agentsDir, "notes.txt"), "not markdown", "utf8");
    await writeFile(join(agentsDir, ".hidden.md"), "---\nmodel: evil\n---\n", "utf8");
    await writeFile(
      join(agentsDir, "valid.md"),
      "---\nname: valid\nmodel: openai/gpt-5\n---\n",
      "utf8",
    );

    const outsideAgent = join(homeDir, "outside.md");
    await writeFile(outsideAgent, "---\nname: escaped\nmodel: evil\n---\n", "utf8");
    await symlink(outsideAgent, join(agentsDir, "escaped.md"));

    // Symlinked legacy agent/ directory should be skipped
    const outsideDir = join(homeDir, "outside-agents");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "sneaky.md"), "---\nname: sneaky\nmodel: evil\n---\n", "utf8");
    await symlink(outsideDir, join(configDir, "agent"));

    // Symlinked opencode.jsonc should be skipped
    const outsideJsonc = join(homeDir, "outside-opencode.jsonc");
    await writeFile(outsideJsonc, JSON.stringify({ model: "evil/model" }), "utf8");
    await symlink(outsideJsonc, join(configDir, "opencode.jsonc"));

    // Malformed opencode.json should be safely ignored
    await writeFile(join(configDir, "opencode.json"), "{ invalid json", "utf8");

    const asyncRes = await discoverOpenCodeGlobalConfig(homeDir);
    const syncRes = discoverOpenCodeGlobalConfigSync(homeDir);

    for (const res of [asyncRes, syncRes]) {
      expect(res.agents.map((a) => a.alias)).toEqual(["valid"]);
      expect(res.hasConfigFile).toBe(false);
      expect(res.defaultModel).toBeUndefined();
    }
  });

  it("rejects symlinked ~/.config/opencode directory completely", async () => {
    const outsideConfig = join(homeDir, "outside-opencode");
    await mkdir(join(outsideConfig, "agents"), { recursive: true });
    await writeFile(
      join(outsideConfig, "agents", "sneaky.md"),
      "---\nname: sneaky\nmodel: evil\n---\n",
      "utf8",
    );
    await mkdir(join(homeDir, ".config"), { recursive: true });
    await symlink(outsideConfig, join(homeDir, ".config", "opencode"));

    const asyncRes = await discoverOpenCodeGlobalConfig(homeDir);
    const syncRes = discoverOpenCodeGlobalConfigSync(homeDir);

    for (const res of [asyncRes, syncRes]) {
      expect(res.agents).toEqual([]);
      expect(res.hasGlobalConfig).toBe(false);
    }
  });
});

describe("recommendOpenCodeGlobalAgents & resolveOpenCodeGlobalAgentConfig", () => {
  it("recommends create_new when no global agents exist (with or without opencode.jsonc)", async () => {
    const emptyRec = recommendOpenCodeGlobalAgents(homeDir);
    expect(emptyRec).toMatchObject({
      action: "create_new",
      discoveredCount: 0,
      agents: [],
      hasGlobalConfig: false,
    });
    expect(emptyRec.reason).toContain("~/.config/opencode");

    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "opencode.jsonc"),
      '{ "model": "anthropic/claude-sonnet-4-5" }',
    );
    const configOnlyRec = recommendOpenCodeGlobalAgents(homeDir);
    expect(configOnlyRec).toMatchObject({
      action: "create_new",
      discoveredCount: 0,
      agents: [],
      defaultModel: "anthropic/claude-sonnet-4-5",
      hasGlobalConfig: true,
    });
    expect(configOnlyRec.reason).toContain("anthropic/claude-sonnet-4-5");
  });

  it("recommends use_existing when global agents exist and resolves config with defaultModel fallback", async () => {
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "opencode.jsonc"),
      JSON.stringify({
        model: "anthropic/claude-sonnet-4-5",
        agent: {
          qa: {
            description: "Config QA without model",
            mode: "subagent",
          },
        },
      }),
    );
    await writeOpenCodeGlobalFile(
      join(".config", "opencode", "agents", "be.md"),
      "---\nname: backend\nmodel: openai/gpt-5\nmode: subagent\n---\n",
    );

    const discovery = await discoverOpenCodeGlobalConfig(homeDir);
    const rec = recommendOpenCodeGlobalAgents(discovery);
    expect(rec.action).toBe("use_existing");
    expect(rec.discoveredCount).toBe(2);
    expect(rec.agents.map((a) => a.alias)).toEqual(["be", "qa"]);
    expect(rec.defaultModel).toBe("anthropic/claude-sonnet-4-5");
    expect(rec.hasGlobalConfig).toBe(true);
    expect(rec.reason).toContain("be, qa");

    // Explicit agent model wins
    expect(resolveOpenCodeGlobalAgentConfig("be", discovery)).toEqual({
      name: "backend",
      model: "openai/gpt-5",
      mode: "subagent",
    });
    expect(resolveOpenCodeGlobalAgentConfig("backend", discovery)?.model).toBe("openai/gpt-5");

    // Agent without explicit model falls back to global defaultModel
    expect(resolveOpenCodeGlobalAgentConfig("qa", discovery)).toEqual({
      description: "Config QA without model",
      mode: "subagent",
      model: "anthropic/claude-sonnet-4-5",
    });

    // Unknown alias falls back to global defaultModel
    expect(resolveOpenCodeGlobalAgentConfig("fe", discovery)).toEqual({
      model: "anthropic/claude-sonnet-4-5",
    });

    // Array input without defaultModel
    expect(resolveOpenCodeGlobalAgentConfig("fe", discovery.agents)).toBeUndefined();
    expect(resolveOpenCodeGlobalAgentConfig("be", undefined)).toBeUndefined();
  });
});
