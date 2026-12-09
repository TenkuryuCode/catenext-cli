import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import {
  CLAUDE_ENTRY_FILE,
  CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR,
  CLAUDE_GLOBAL_AGENTS_REL_DIR,
  CLAUDE_GLOBAL_DIR_DISPLAY,
  CLAUDE_GLOBAL_DIR_REL,
  CLAUDE_GLOBAL_PATHS,
  CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH,
  CLAUDE_GLOBAL_SETTINGS_REL_PATH,
  CLAUDE_GLOBAL_SKILLS_DISPLAY_DIR,
  CLAUDE_GLOBAL_SKILLS_REL_DIR,
  CLAUDE_MCP_CONFIG_PATH,
  CLAUDE_PROJECT_SKILLS_DIR,
  CLAUDE_PROJECT_SKILLS_DISPLAY_DIR,
  CLAUDE_SUBAGENT_DIR,
  CLAUDE_WORKSPACE_PATHS,
  discoverClaudeGlobalAgents,
  discoverClaudeGlobalAgentsSync,
  discoverClaudeGlobalConfig,
  discoverClaudeGlobalConfigSync,
  parseClaudeAgentFrontmatter,
  recommendClaudeGlobalAgents,
  resolveClaudeGlobalAgentConfig,
  resolveClaudeGlobalAgentPath,
  resolveClaudeGlobalAgentsDir,
  resolveClaudeGlobalDir,
  resolveClaudeGlobalPaths,
  resolveClaudeGlobalSettingsPath,
  resolveClaudeGlobalSkillsDir,
} from "./index.js";

let homeDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "catenext-claude-disc-home-"));
});

afterEach(async () => {
  await rmTemp(homeDir);
});

async function writeClaudeGlobalFile(relPath: string, content: string): Promise<string> {
  const filePath = join(homeDir, relPath);
  const parent = join(filePath, "..");
  await mkdir(parent, { recursive: true });
  await writeFile(filePath, content, "utf8");
  return filePath;
}

describe("claude-code paths", () => {
  it("exports workspace and global path constants and resolves them against homeDir", () => {
    expect(CLAUDE_ENTRY_FILE).toBe("CLAUDE.md");
    expect(CLAUDE_MCP_CONFIG_PATH).toBe(".mcp.json");
    expect(CLAUDE_SUBAGENT_DIR).toBe(join(".claude", "agents"));
    expect(CLAUDE_PROJECT_SKILLS_DIR).toBe(join(".claude", "skills"));
    expect(CLAUDE_PROJECT_SKILLS_DISPLAY_DIR).toBe(".claude/skills");
    expect(CLAUDE_WORKSPACE_PATHS).toEqual({
      entryFile: "CLAUDE.md",
      mcpConfig: ".mcp.json",
      subagentDir: join(".claude", "agents"),
      skillsDir: join(".claude", "skills"),
      skillsDisplayDir: ".claude/skills",
    });

    expect(CLAUDE_GLOBAL_DIR_REL).toBe(".claude");
    expect(CLAUDE_GLOBAL_DIR_DISPLAY).toBe("~/.claude");
    expect(CLAUDE_GLOBAL_AGENTS_REL_DIR).toBe(join(".claude", "agents"));
    expect(CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR).toBe("~/.claude/agents");
    expect(CLAUDE_GLOBAL_SETTINGS_REL_PATH).toBe(join(".claude", "settings.json"));
    expect(CLAUDE_GLOBAL_SETTINGS_DISPLAY_PATH).toBe("~/.claude/settings.json");
    expect(CLAUDE_GLOBAL_SKILLS_REL_DIR).toBe(join(".claude", "skills"));
    expect(CLAUDE_GLOBAL_SKILLS_DISPLAY_DIR).toBe("~/.claude/skills");
    expect(CLAUDE_GLOBAL_PATHS).toEqual({
      dirRel: ".claude",
      dirDisplay: "~/.claude",
      agentsRelDir: join(".claude", "agents"),
      agentsDisplayDir: "~/.claude/agents",
      settingsRelPath: join(".claude", "settings.json"),
      settingsDisplayPath: "~/.claude/settings.json",
      skillsRelDir: join(".claude", "skills"),
      skillsDisplayDir: "~/.claude/skills",
    });

    expect(resolveClaudeGlobalDir(homeDir)).toBe(join(homeDir, ".claude"));
    expect(resolveClaudeGlobalAgentsDir(homeDir)).toBe(join(homeDir, ".claude", "agents"));
    expect(resolveClaudeGlobalSettingsPath(homeDir)).toBe(
      join(homeDir, ".claude", "settings.json"),
    );
    expect(resolveClaudeGlobalSkillsDir(homeDir)).toBe(join(homeDir, ".claude", "skills"));
    expect(resolveClaudeGlobalAgentPath("be", homeDir)).toBe(
      join(homeDir, ".claude", "agents", "be.md"),
    );
    expect(resolveClaudeGlobalPaths(homeDir)).toEqual({
      dir: join(homeDir, ".claude"),
      agentsDir: join(homeDir, ".claude", "agents"),
      settingsPath: join(homeDir, ".claude", "settings.json"),
      skillsDir: join(homeDir, ".claude", "skills"),
    });
  });
});

describe("parseClaudeAgentFrontmatter", () => {
  it("parses YAML frontmatter fields including array and CSV tools/disallowedTools", () => {
    const parsed = parseClaudeAgentFrontmatter(
      [
        "---",
        "name: be",
        "description: Global backend specialist",
        "model: claude-sonnet-4-5",
        "tools: [Read, Edit, Bash, Read]",
        "disallowedTools: Write, WebFetch, Write",
        "---",
        "# Backend instructions",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      name: "be",
      description: "Global backend specialist",
      model: "claude-sonnet-4-5",
      tools: ["Read", "Edit", "Bash"],
      disallowedTools: ["Write", "WebFetch"],
    });

    const crlf = parseClaudeAgentFrontmatter(
      ["---", "name: rev", "tools: Read, Grep", "model: claude-opus-4-5", "---", "Body"].join(
        "\r\n",
      ),
    );
    expect(crlf).toEqual({
      name: "rev",
      tools: ["Read", "Grep"],
      model: "claude-opus-4-5",
    });
  });

  it("returns empty object when frontmatter is missing or malformed", () => {
    expect(parseClaudeAgentFrontmatter("# No frontmatter")).toEqual({});
    expect(parseClaudeAgentFrontmatter("---\n: invalid: [yaml\n---\nbody")).toEqual({});
    expect(parseClaudeAgentFrontmatter("---\n- item1\n- item2\n---\nbody")).toEqual({});
  });
});

describe("discoverClaudeGlobalConfig & discoverClaudeGlobalAgents", () => {
  it("returns empty results when ~/.claude does not exist", async () => {
    const asyncRes = await discoverClaudeGlobalConfig(homeDir);
    const asyncAlias = await discoverClaudeGlobalAgents(homeDir);
    const syncRes = discoverClaudeGlobalConfigSync(homeDir);
    const syncAlias = discoverClaudeGlobalAgentsSync(homeDir);

    for (const res of [asyncRes, asyncAlias, syncRes, syncAlias]) {
      expect(res.agents).toEqual([]);
      expect(res.hasSettingsFile).toBe(false);
      expect(res.hasGlobalConfig).toBe(false);
      expect(res.defaultModel).toBeUndefined();
    }
  });

  it("reads ~/.claude/agents/*.md and safe fields from ~/.claude/settings.json without leaking secrets", async () => {
    await writeClaudeGlobalFile(
      join(".claude", "settings.json"),
      JSON.stringify({
        model: "claude-sonnet-4-5",
        env: { ANTHROPIC_API_KEY: "sk-ant-super-secret-value" },
        apiKeyHelper: "/usr/local/bin/get-secret",
      }),
    );
    await writeClaudeGlobalFile(
      join(".claude", "agents", "be.md"),
      [
        "---",
        "name: backend-dev",
        "description: My global backend agent",
        "model: claude-opus-4-5",
        "tools: Read, Edit, Bash",
        "---",
        "Own backend code.",
      ].join("\n"),
    );
    await writeClaudeGlobalFile(
      join(".claude", "agents", "reviewer.md"),
      [
        "---",
        "name: reviewer",
        "description: Global reviewer",
        "disallowedTools: [Write, Edit]",
        "---",
        "<!-- catenext:persona -->",
        "Review changes.",
      ].join("\n"),
    );
    await writeClaudeGlobalFile(
      join(".claude", "agents", "orchestrator.md"),
      [
        "---",
        "name: orchestrator",
        "description: Global orchestrator",
        "---",
        "<!-- catenext:global -->",
        "<!-- catenext:global-orchestrator -->",
      ].join("\n"),
    );

    const asyncRes = await discoverClaudeGlobalConfig(homeDir);
    const syncRes = discoverClaudeGlobalConfigSync(homeDir);

    for (const res of [asyncRes, syncRes]) {
      expect(res.hasSettingsFile).toBe(true);
      expect(res.hasGlobalConfig).toBe(true);
      expect(res.defaultModel).toBe("claude-sonnet-4-5");
      expect(JSON.stringify(res)).not.toContain("sk-ant-super-secret-value");
      expect(JSON.stringify(res)).not.toContain("get-secret");

      expect(res.agents.map((a) => a.alias)).toEqual(["be", "orchestrator", "reviewer"]);

      const be = res.byAlias.get("be");
      expect(be).toMatchObject({
        alias: "be",
        displayPath: "~/.claude/agents/be.md",
        sourceDisplayDir: "~/.claude/agents",
        managed: false,
        isOrchestrator: false,
        frontmatter: {
          name: "backend-dev",
          description: "My global backend agent",
          model: "claude-opus-4-5",
          tools: ["Read", "Edit", "Bash"],
        },
      });
      expect(res.byAlias.get("backend-dev")).toBe(be);

      const reviewer = res.byAlias.get("reviewer");
      expect(reviewer?.managed).toBe(true);
      expect(reviewer?.isOrchestrator).toBe(false);

      const orch = res.byAlias.get("orchestrator");
      expect(orch?.managed).toBe(true);
      expect(orch?.isOrchestrator).toBe(true);
    }
  });

  it("ignores symlinked files/dirs, unsafe filenames, and malformed settings.json", async () => {
    const claudeDir = join(homeDir, ".claude");
    const agentsDir = join(claudeDir, "agents");
    await mkdir(agentsDir, { recursive: true });

    await writeFile(join(agentsDir, "notes.txt"), "not markdown", "utf8");
    await writeFile(join(agentsDir, ".hidden.md"), "---\nmodel: evil\n---\n", "utf8");
    await writeFile(
      join(agentsDir, "valid.md"),
      "---\nname: valid\nmodel: claude-sonnet-4-5\n---\n",
      "utf8",
    );

    const outsideAgent = join(homeDir, "outside.md");
    await writeFile(outsideAgent, "---\nname: escaped\nmodel: evil\n---\n", "utf8");
    await symlink(outsideAgent, join(agentsDir, "escaped.md"));

    const outsideSettings = join(homeDir, "outside-settings.json");
    await writeFile(outsideSettings, JSON.stringify({ model: "evil-model" }), "utf8");
    await symlink(outsideSettings, join(claudeDir, "settings.json"));

    const asyncRes = await discoverClaudeGlobalConfig(homeDir);
    const syncRes = discoverClaudeGlobalConfigSync(homeDir);

    for (const res of [asyncRes, syncRes]) {
      expect(res.agents.map((a) => a.alias)).toEqual(["valid"]);
      expect(res.hasSettingsFile).toBe(false);
      expect(res.defaultModel).toBeUndefined();
    }
  });

  it("rejects symlinked ~/.claude directory completely", async () => {
    const outsideClaude = join(homeDir, "outside-claude");
    await mkdir(join(outsideClaude, "agents"), { recursive: true });
    await writeFile(
      join(outsideClaude, "agents", "sneaky.md"),
      "---\nname: sneaky\nmodel: evil\n---\n",
      "utf8",
    );
    await symlink(outsideClaude, join(homeDir, ".claude"));

    const asyncRes = await discoverClaudeGlobalConfig(homeDir);
    const syncRes = discoverClaudeGlobalConfigSync(homeDir);

    for (const res of [asyncRes, syncRes]) {
      expect(res.agents).toEqual([]);
      expect(res.hasGlobalConfig).toBe(false);
    }
  });

  it("safely ignores malformed ~/.claude/settings.json without crashing", async () => {
    await writeClaudeGlobalFile(join(".claude", "settings.json"), "{ invalid json");
    const res = await discoverClaudeGlobalConfig(homeDir);
    expect(res.hasSettingsFile).toBe(false);
    expect(res.hasGlobalConfig).toBe(false);
    expect(res.defaultModel).toBeUndefined();
  });
});

describe("recommendClaudeGlobalAgents & resolveClaudeGlobalAgentConfig", () => {
  it("recommends create_new when no global agents exist (with or without settings.json)", async () => {
    const emptyRec = recommendClaudeGlobalAgents(homeDir);
    expect(emptyRec).toMatchObject({
      action: "create_new",
      discoveredCount: 0,
      agents: [],
      hasGlobalConfig: false,
    });
    expect(emptyRec.reason).toContain("~/.claude/agents");

    await writeClaudeGlobalFile(
      join(".claude", "settings.json"),
      JSON.stringify({ model: "claude-sonnet-4-5" }),
    );
    const settingsOnlyRec = recommendClaudeGlobalAgents(homeDir);
    expect(settingsOnlyRec).toMatchObject({
      action: "create_new",
      discoveredCount: 0,
      agents: [],
      defaultModel: "claude-sonnet-4-5",
      hasGlobalConfig: true,
    });
    expect(settingsOnlyRec.reason).toContain("claude-sonnet-4-5");
  });

  it("recommends use_existing when global agents exist and resolves config with defaultModel fallback", async () => {
    await writeClaudeGlobalFile(
      join(".claude", "settings.json"),
      JSON.stringify({ model: "claude-sonnet-4-5" }),
    );
    await writeClaudeGlobalFile(
      join(".claude", "agents", "be.md"),
      "---\nname: backend\nmodel: claude-opus-4-5\ntools: [Read, Edit]\n---\n",
    );
    await writeClaudeGlobalFile(
      join(".claude", "agents", "fe.md"),
      "---\nname: fe\ndescription: Frontend agent without explicit model\n---\n",
    );

    const discovery = await discoverClaudeGlobalConfig(homeDir);
    const rec = recommendClaudeGlobalAgents(discovery);
    expect(rec.action).toBe("use_existing");
    expect(rec.discoveredCount).toBe(2);
    expect(rec.agents.map((a) => a.alias)).toEqual(["be", "fe"]);
    expect(rec.defaultModel).toBe("claude-sonnet-4-5");
    expect(rec.hasGlobalConfig).toBe(true);
    expect(rec.reason).toContain("be, fe");

    // Explicit agent model wins
    expect(resolveClaudeGlobalAgentConfig("be", discovery)).toEqual({
      name: "backend",
      model: "claude-opus-4-5",
      tools: ["Read", "Edit"],
    });
    // Lookup by frontmatter name works
    expect(resolveClaudeGlobalAgentConfig("backend", discovery)?.model).toBe("claude-opus-4-5");

    // Agent without explicit model falls back to global defaultModel
    expect(resolveClaudeGlobalAgentConfig("fe", discovery)).toEqual({
      name: "fe",
      description: "Frontend agent without explicit model",
      model: "claude-sonnet-4-5",
    });

    // Unknown alias falls back to global defaultModel when available
    expect(resolveClaudeGlobalAgentConfig("qa", discovery)).toEqual({
      model: "claude-sonnet-4-5",
    });

    // Array input without defaultModel
    expect(resolveClaudeGlobalAgentConfig("qa", discovery.agents)).toBeUndefined();
    expect(resolveClaudeGlobalAgentConfig("be", undefined)).toBeUndefined();
  });
});
