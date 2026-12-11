import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PersonaItem } from "../types.js";
import {
  ANTIGRAVITY_CODING_COMMAND_EXECUTION_POLICY,
  ANTIGRAVITY_CODING_TOOLS,
  ANTIGRAVITY_ENTRY_FILE,
  ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR,
  ANTIGRAVITY_GLOBAL_AGENTS_REL_DIR,
  ANTIGRAVITY_GLOBAL_PATHS,
  ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR,
  ANTIGRAVITY_GLOBAL_SKILLS_REL_DIR,
  ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_DISPLAY_DIR,
  ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_REL_DIR,
  ANTIGRAVITY_LEGACY_SUBAGENT_DIR,
  ANTIGRAVITY_LEGACY_SUBAGENT_DIRS,
  ANTIGRAVITY_MCP_CONFIG_PATH,
  ANTIGRAVITY_ORCHESTRATOR_REQUIRED_TOOLS,
  ANTIGRAVITY_ORCHESTRATOR_TOOLS,
  ANTIGRAVITY_PROJECT_SKILLS_DIR,
  ANTIGRAVITY_PROJECT_SKILLS_DISPLAY_DIR,
  ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS,
  ANTIGRAVITY_SUBAGENT_DIR,
  ANTIGRAVITY_WORKSPACE_PATHS,
  ANTIGRAVITY_WORKSPACE_SKILLS_DIR,
  ANTIGRAVITY_WORKSPACE_SKILLS_DISPLAY_DIR,
  antigravityAdapter,
  buildAntigravityFrontmatter,
  parseAntigravityFrontmatter,
  resolveAntigravityGlobalAgentsDir,
  resolveAntigravityGlobalPaths,
  resolveAntigravityGlobalSkillsDir,
  resolveAntigravityLegacyGlobalSkillsDir,
} from "./index.js";

const codingPersona: PersonaItem = {
  alias: "be",
  role: "backend",
  rules: ["Own API and services"],
  repos: [],
  scope: "project",
};

describe("antigravity paths", () => {
  it("exports workspace path constants", () => {
    expect(ANTIGRAVITY_ENTRY_FILE).toBe(".agents/CATENEXT.md");
    expect(ANTIGRAVITY_MCP_CONFIG_PATH).toBe(".agents/mcp_config.json");
    expect(ANTIGRAVITY_SUBAGENT_DIR).toBe(join(".agents", "agents"));
    expect(ANTIGRAVITY_LEGACY_SUBAGENT_DIR).toBe(join(".agents", "catenext"));
    expect(ANTIGRAVITY_LEGACY_SUBAGENT_DIRS).toEqual([join(".agents", "catenext")]);
    expect(ANTIGRAVITY_WORKSPACE_SKILLS_DIR).toBe(join(".agents", "skills"));
    expect(ANTIGRAVITY_WORKSPACE_SKILLS_DISPLAY_DIR).toBe(".agents/skills");
    expect(ANTIGRAVITY_PROJECT_SKILLS_DIR).toBe(join(".agent", "skills"));
    expect(ANTIGRAVITY_PROJECT_SKILLS_DISPLAY_DIR).toBe(".agent/skills");
    expect(ANTIGRAVITY_WORKSPACE_PATHS).toEqual({
      entryFile: ".agents/CATENEXT.md",
      mcpConfig: ".agents/mcp_config.json",
      subagentDir: join(".agents", "agents"),
      legacySubagentDirs: [join(".agents", "catenext")],
      skillsDir: join(".agents", "skills"),
      skillsDisplayDir: ".agents/skills",
      projectSkillsDir: join(".agent", "skills"),
      projectSkillsDisplayDir: ".agent/skills",
    });
  });

  it("exports global path constants and resolves them against homeDir", () => {
    expect(ANTIGRAVITY_GLOBAL_AGENTS_REL_DIR).toBe(join(".gemini", "config", "agents"));
    expect(ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR).toBe("~/.gemini/config/agents");
    expect(ANTIGRAVITY_GLOBAL_SKILLS_REL_DIR).toBe(join(".gemini", "config", "skills"));
    expect(ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR).toBe("~/.gemini/config/skills");
    expect(ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_REL_DIR).toBe(join(".gemini", "antigravity", "skills"));
    expect(ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_DISPLAY_DIR).toBe("~/.gemini/antigravity/skills");
    expect(ANTIGRAVITY_GLOBAL_PATHS).toEqual({
      agentsRelDir: join(".gemini", "config", "agents"),
      agentsDisplayDir: "~/.gemini/config/agents",
      skillsRelDir: join(".gemini", "config", "skills"),
      skillsDisplayDir: "~/.gemini/config/skills",
      legacySkillsRelDir: join(".gemini", "antigravity", "skills"),
      legacySkillsDisplayDir: "~/.gemini/antigravity/skills",
    });

    const home = join("/tmp", "test-home");
    expect(resolveAntigravityGlobalAgentsDir(home)).toBe(join(home, ".gemini", "config", "agents"));
    expect(resolveAntigravityGlobalSkillsDir(home)).toBe(join(home, ".gemini", "config", "skills"));
    expect(resolveAntigravityLegacyGlobalSkillsDir(home)).toBe(
      join(home, ".gemini", "antigravity", "skills"),
    );
    expect(resolveAntigravityGlobalPaths(home)).toEqual({
      agentsDir: join(home, ".gemini", "config", "agents"),
      skillsDir: join(home, ".gemini", "config", "skills"),
      legacySkillsDir: join(home, ".gemini", "antigravity", "skills"),
    });
  });
});

describe("antigravity frontmatter", () => {
  it("renders coding persona frontmatter with write/shell/MCP tools and subagent flags", () => {
    expect(ANTIGRAVITY_CODING_TOOLS).toEqual([
      "read_file",
      "write_file",
      "edit_file",
      "run_command",
      "send_message",
    ]);
    expect(ANTIGRAVITY_CODING_COMMAND_EXECUTION_POLICY).toBe("auto");

    expect(buildAntigravityFrontmatter("be", "Backend persona", codingPersona)).toEqual([
      "---",
      "name: be",
      "description: Backend persona",
      "model: inherit",
      "subagent: true",
      "mainAgent: false",
      "tools: [read_file, write_file, edit_file, run_command, send_message]",
      "inheritMcp: true",
      "commandExecutionPolicy: auto",
      "---",
    ]);
  });

  it("renders custom antigravity model and safely quotes YAML-sensitive values", () => {
    const custom: PersonaItem = {
      ...codingPersona,
      platform_models: { antigravity: "gemini-2.5-pro" },
    };
    expect(buildAntigravityFrontmatter("be", "Backend persona", custom)).toContain(
      "model: gemini-2.5-pro",
    );

    const sensitive: PersonaItem = {
      ...codingPersona,
      platform_models: { antigravity: "false" },
    };
    expect(buildAntigravityFrontmatter("be", "Backend persona", sensitive)).toContain(
      'model: "false"',
    );
  });

  it("keeps read-verify personas read-only without write_file/edit_file/run_command", () => {
    expect(ANTIGRAVITY_READ_VERIFY_DISALLOWED_TOOLS).toEqual([
      "write_file",
      "edit_file",
      "run_command",
    ]);

    const readVerifyPersonas: PersonaItem[] = [
      { alias: "arch", role: "architect", rules: [], repos: [], scope: "project" },
      { alias: "rev", role: "reviewer", rules: [], repos: [], scope: "project" },
      { alias: "scribe", role: "custom", rules: [], repos: [], scope: "project" },
      { alias: "docs", role: "writer", rules: [], repos: [], scope: "project" },
    ];
    for (const persona of readVerifyPersonas) {
      const lines = buildAntigravityFrontmatter(persona.alias, "Read/verify", persona);
      expect(lines).toContain("inheritMcp: true");
      expect(lines).toContain("disallowedTools: [write_file, edit_file, run_command]");
      expect(lines.some((line) => line.startsWith("tools:"))).toBe(false);
      expect(lines.some((line) => line.startsWith("commandExecutionPolicy:"))).toBe(false);
    }
  });

  it("preserves explicit globalConfig overrides while enforcing read-verify write/shell guardrails", () => {
    const parsed = parseAntigravityFrontmatter(
      [
        "---",
        "name: be",
        "model: gemini-2.5-pro",
        "tools: [read_file, edit_file, run_command]",
        "inheritMcp: false",
        "commandExecutionPolicy: sandbox",
        "disallowedTools: [manage_task]",
        "---",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      name: "be",
      model: "gemini-2.5-pro",
      tools: ["read_file", "edit_file", "run_command"],
      inheritMcp: false,
      commandExecutionPolicy: "sandbox",
      disallowedTools: ["manage_task"],
    });

    expect(buildAntigravityFrontmatter("be", "Backend persona", codingPersona, parsed)).toEqual([
      "---",
      "name: be",
      "description: Backend persona",
      "model: gemini-2.5-pro",
      "subagent: true",
      "mainAgent: false",
      "tools: [read_file, edit_file, run_command, write_file]",
      "inheritMcp: false",
      "commandExecutionPolicy: sandbox",
      "disallowedTools: [manage_task]",
      "---",
    ]);

    // When globalConfig specifies tools + disallowedTools on a coding persona, enforce required tools and filter disallowedTools.
    const restrictedCustomBe = buildAntigravityFrontmatter("be", "Backend persona", codingPersona, {
      tools: ["read_file"],
      disallowedTools: ["run_command"],
    });
    expect(restrictedCustomBe).toContain("tools: [read_file, write_file, edit_file]");
    expect(restrictedCustomBe).toContain("disallowedTools: [run_command]");

    // When globalConfig only adds disallowedTools on a coding persona, filter them out of default tools.
    const restrictedBe = buildAntigravityFrontmatter("be", "Backend persona", codingPersona, {
      disallowedTools: ["run_command"],
    });
    expect(restrictedBe).toContain("tools: [read_file, write_file, edit_file, send_message]");
    expect(restrictedBe).toContain("disallowedTools: [run_command]");

    // Read-verify persona strips forbidden write/shell tools and never emits commandExecutionPolicy even if globalConfig sets it.
    const reviewer: PersonaItem = {
      alias: "reviewer",
      role: "reviewer",
      rules: [],
      repos: [],
      scope: "project",
    };
    const revLines = buildAntigravityFrontmatter("reviewer", "Reviewer", reviewer, {
      tools: ["read_file", "write_file", "edit_file", "run_command", "send_message"],
      inheritMcp: false,
      commandExecutionPolicy: "off",
      disallowedTools: ["manage_task"],
    });
    expect(revLines).toContain("tools: [read_file, send_message]");
    expect(revLines).toContain("inheritMcp: false");
    expect(revLines.some((line) => line.startsWith("commandExecutionPolicy:"))).toBe(false);
    expect(revLines).toContain(
      "disallowedTools: [write_file, edit_file, run_command, manage_task]",
    );
  });

  it("emits mainAgent: true, subagent: false, default orchestrator tools, and inheritMcp: true for orchestrator unless overridden by globalConfig", () => {
    expect(ANTIGRAVITY_ORCHESTRATOR_TOOLS).toEqual([
      "read_file",
      "run_command",
      "invoke_subagent",
      "define_subagent",
      "manage_subagents",
      "send_message",
      "manage_task",
      "ask_question",
      "search_web",
    ]);
    expect(ANTIGRAVITY_ORCHESTRATOR_REQUIRED_TOOLS).toEqual([
      "read_file",
      "run_command",
      "invoke_subagent",
      "send_message",
    ]);

    const lines = buildAntigravityFrontmatter("orchestrator", "Catenext orchestrator");
    expect(lines).toEqual([
      "---",
      "name: orchestrator",
      "description: Catenext orchestrator",
      "model: inherit",
      "subagent: false",
      "mainAgent: true",
      "tools: [read_file, run_command, invoke_subagent, define_subagent, manage_subagents, send_message, manage_task, ask_question, search_web]",
      "inheritMcp: true",
      "---",
    ]);

    const overridden = buildAntigravityFrontmatter(
      "orchestrator",
      "Catenext orchestrator",
      undefined,
      {
        model: "gemini-2.5-pro",
        subagent: true,
        mainAgent: false,
        tools: ["read_file", "send_message"],
        inheritMcp: false,
        commandExecutionPolicy: "sandbox",
      },
    );
    expect(overridden).toEqual([
      "---",
      "name: orchestrator",
      "description: Catenext orchestrator",
      "model: gemini-2.5-pro",
      "subagent: true",
      "mainAgent: false",
      "tools: [read_file, send_message, run_command, invoke_subagent]",
      "inheritMcp: false",
      "commandExecutionPolicy: sandbox",
      "---",
    ]);

    const restrictedDefault = buildAntigravityFrontmatter(
      "orchestrator",
      "Catenext orchestrator",
      undefined,
      {
        disallowedTools: ["search_web", "ask_question"],
      },
    );
    expect(restrictedDefault).toContain(
      "tools: [read_file, run_command, invoke_subagent, define_subagent, manage_subagents, send_message, manage_task]",
    );
    expect(restrictedDefault).toContain("disallowedTools: [search_web, ask_question]");

    const restrictedCustom = buildAntigravityFrontmatter(
      "orchestrator",
      "Catenext orchestrator",
      undefined,
      {
        tools: ["read_file", "search_web"],
        disallowedTools: ["run_command"],
      },
    );
    expect(restrictedCustom).toContain(
      "tools: [read_file, search_web, invoke_subagent, send_message]",
    );
    expect(restrictedCustom).toContain("disallowedTools: [run_command]");
  });
});

describe("antigravityAdapter", () => {
  it("exposes expected adapter metadata and MCP config", async () => {
    expect(antigravityAdapter.id).toBe("antigravity");
    expect(antigravityAdapter.label).toBe("Antigravity");
    expect(antigravityAdapter.entryFile).toBe(".agents/CATENEXT.md");
    expect(antigravityAdapter.subagentDir).toBe(join(".agents", "agents"));
    expect(antigravityAdapter.legacySubagentDirs).toEqual([join(".agents", "catenext")]);
    expect(antigravityAdapter.subagentExtension).toBe("md");
    expect(antigravityAdapter.subagentFrontmatter).toBe(buildAntigravityFrontmatter);

    expect(antigravityAdapter.entryMeta?.("./agents/")).toEqual({
      title: "Antigravity · Catenext entry",
      agentsNote:
        "Custom agents (Markdown under native discovery): [`.agents/agents/`](./agents/).",
      syncHint: "`catenext sync --platform antigravity`",
    });
    expect(antigravityAdapter.entryMeta?.(null)).toEqual({
      title: "Antigravity · Catenext entry",
      agentsNote: "Custom agents: `.agents/agents/`.",
      syncHint: "`catenext sync --platform antigravity`",
    });

    const adapters = await antigravityAdapter.mcp?.resolveAdapters("/repo");
    expect(adapters).toEqual([
      {
        ids: ["antigravity"],
        label: "Antigravity",
        path: ".agents/mcp_config.json",
        kind: "json",
      },
    ]);
  });
});
