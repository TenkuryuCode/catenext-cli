import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonaItem } from "../types.js";
import {
  buildOpenCodeFrontmatter,
  OPENCODE_CONFIG_PATHS,
  OPENCODE_DEFAULT_CONFIG_PATH,
  OPENCODE_ENTRY_FILE,
  OPENCODE_GLOBAL_AGENTS_DISCOVERY_DIRS,
  OPENCODE_GLOBAL_AGENTS_DISPLAY_DIR,
  OPENCODE_GLOBAL_AGENTS_REL_DIR,
  OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY,
  OPENCODE_GLOBAL_CONFIG_DIR_REL,
  OPENCODE_GLOBAL_CONFIG_DISPLAY_PATHS,
  OPENCODE_GLOBAL_CONFIG_JSON_DISPLAY,
  OPENCODE_GLOBAL_CONFIG_JSON_REL,
  OPENCODE_GLOBAL_CONFIG_JSONC_DISPLAY,
  OPENCODE_GLOBAL_CONFIG_JSONC_REL,
  OPENCODE_GLOBAL_CONFIG_REL_PATHS,
  OPENCODE_GLOBAL_LEGACY_AGENTS_DISPLAY_DIR,
  OPENCODE_GLOBAL_LEGACY_AGENTS_REL_DIR,
  OPENCODE_GLOBAL_PATHS,
  OPENCODE_GLOBAL_SKILLS_DISPLAY_DIR,
  OPENCODE_GLOBAL_SKILLS_REL_DIR,
  OPENCODE_PROJECT_SKILLS_DIR,
  OPENCODE_PROJECT_SKILLS_DISPLAY_DIR,
  OPENCODE_SUBAGENT_DIR,
  OPENCODE_WORKSPACE_PATHS,
  opencodeAdapter,
  resolveOpenCodeConfigVersion,
  resolveOpenCodeGlobalAgentsDir,
  resolveOpenCodeGlobalAgentsDiscoveryDirs,
  resolveOpenCodeGlobalConfigDir,
  resolveOpenCodeGlobalConfigPaths,
  resolveOpenCodeGlobalLegacyAgentsDir,
  resolveOpenCodeGlobalPaths,
  resolveOpenCodeGlobalSkillsDir,
  resolveOpenCodeMcpAdapters,
} from "./index.js";

const codingPersona: PersonaItem = {
  alias: "be",
  role: "backend",
  rules: ["Own API and services"],
  repos: [],
  scope: "project",
};

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "catenext-opencode-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("opencode paths", () => {
  it("exports workspace path constants", () => {
    expect(OPENCODE_ENTRY_FILE).toBe(".opencode/CATENEXT.md");
    expect(OPENCODE_SUBAGENT_DIR).toBe(join(".opencode", "agents"));
    expect(OPENCODE_PROJECT_SKILLS_DIR).toBe(join(".opencode", "skills"));
    expect(OPENCODE_PROJECT_SKILLS_DISPLAY_DIR).toBe(".opencode/skills");
    expect(OPENCODE_DEFAULT_CONFIG_PATH).toBe("opencode.jsonc");
    expect(OPENCODE_CONFIG_PATHS).toEqual([
      ".opencode/opencode.jsonc",
      ".opencode/opencode.json",
      "opencode.jsonc",
      "opencode.json",
    ]);
    expect(OPENCODE_WORKSPACE_PATHS).toEqual({
      entryFile: ".opencode/CATENEXT.md",
      subagentDir: join(".opencode", "agents"),
      skillsDir: join(".opencode", "skills"),
      skillsDisplayDir: ".opencode/skills",
      defaultConfigPath: "opencode.jsonc",
      configPaths: [
        ".opencode/opencode.jsonc",
        ".opencode/opencode.json",
        "opencode.jsonc",
        "opencode.json",
      ],
    });
  });

  it("exports global path constants and resolves them against homeDir", () => {
    expect(OPENCODE_GLOBAL_CONFIG_DIR_REL).toBe(join(".config", "opencode"));
    expect(OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY).toBe("~/.config/opencode");
    expect(OPENCODE_GLOBAL_AGENTS_REL_DIR).toBe(join(".config", "opencode", "agents"));
    expect(OPENCODE_GLOBAL_AGENTS_DISPLAY_DIR).toBe("~/.config/opencode/agents");
    expect(OPENCODE_GLOBAL_LEGACY_AGENTS_REL_DIR).toBe(join(".config", "opencode", "agent"));
    expect(OPENCODE_GLOBAL_LEGACY_AGENTS_DISPLAY_DIR).toBe("~/.config/opencode/agent");
    expect(OPENCODE_GLOBAL_CONFIG_JSONC_REL).toBe(join(".config", "opencode", "opencode.jsonc"));
    expect(OPENCODE_GLOBAL_CONFIG_JSONC_DISPLAY).toBe("~/.config/opencode/opencode.jsonc");
    expect(OPENCODE_GLOBAL_CONFIG_JSON_REL).toBe(join(".config", "opencode", "opencode.json"));
    expect(OPENCODE_GLOBAL_CONFIG_JSON_DISPLAY).toBe("~/.config/opencode/opencode.json");
    expect(OPENCODE_GLOBAL_CONFIG_REL_PATHS).toEqual([
      join(".config", "opencode", "opencode.jsonc"),
      join(".config", "opencode", "opencode.json"),
    ]);
    expect(OPENCODE_GLOBAL_CONFIG_DISPLAY_PATHS).toEqual([
      "~/.config/opencode/opencode.jsonc",
      "~/.config/opencode/opencode.json",
    ]);
    expect(OPENCODE_GLOBAL_SKILLS_REL_DIR).toBe(join(".config", "opencode", "skills"));
    expect(OPENCODE_GLOBAL_SKILLS_DISPLAY_DIR).toBe("~/.config/opencode/skills");
    expect(OPENCODE_GLOBAL_AGENTS_DISCOVERY_DIRS).toEqual([
      {
        id: "opencode-agents",
        relDir: join(".config", "opencode", "agents"),
        displayDir: "~/.config/opencode/agents",
        priority: 1,
      },
      {
        id: "opencode-agent",
        relDir: join(".config", "opencode", "agent"),
        displayDir: "~/.config/opencode/agent",
        priority: 2,
      },
    ]);
    expect(OPENCODE_GLOBAL_PATHS).toEqual({
      configDirRel: join(".config", "opencode"),
      configDirDisplay: "~/.config/opencode",
      agentsRelDir: join(".config", "opencode", "agents"),
      agentsDisplayDir: "~/.config/opencode/agents",
      legacyAgentsRelDir: join(".config", "opencode", "agent"),
      legacyAgentsDisplayDir: "~/.config/opencode/agent",
      configJsoncRel: join(".config", "opencode", "opencode.jsonc"),
      configJsoncDisplay: "~/.config/opencode/opencode.jsonc",
      configJsonRel: join(".config", "opencode", "opencode.json"),
      configJsonDisplay: "~/.config/opencode/opencode.json",
      skillsRelDir: join(".config", "opencode", "skills"),
      skillsDisplayDir: "~/.config/opencode/skills",
    });

    const home = join("/tmp", "test-home");
    expect(resolveOpenCodeGlobalConfigDir(home)).toBe(join(home, ".config", "opencode"));
    expect(resolveOpenCodeGlobalAgentsDir(home)).toBe(join(home, ".config", "opencode", "agents"));
    expect(resolveOpenCodeGlobalLegacyAgentsDir(home)).toBe(
      join(home, ".config", "opencode", "agent"),
    );
    expect(resolveOpenCodeGlobalAgentsDiscoveryDirs(home)).toEqual([
      {
        id: "opencode-agents",
        relDir: join(".config", "opencode", "agents"),
        displayDir: "~/.config/opencode/agents",
        priority: 1,
        absDir: join(home, ".config", "opencode", "agents"),
      },
      {
        id: "opencode-agent",
        relDir: join(".config", "opencode", "agent"),
        displayDir: "~/.config/opencode/agent",
        priority: 2,
        absDir: join(home, ".config", "opencode", "agent"),
      },
    ]);
    expect(resolveOpenCodeGlobalConfigPaths(home)).toEqual([
      join(home, ".config", "opencode", "opencode.jsonc"),
      join(home, ".config", "opencode", "opencode.json"),
    ]);
    expect(resolveOpenCodeGlobalSkillsDir(home)).toBe(join(home, ".config", "opencode", "skills"));
    expect(resolveOpenCodeGlobalPaths(home)).toEqual({
      configDir: join(home, ".config", "opencode"),
      agentsDir: join(home, ".config", "opencode", "agents"),
      legacyAgentsDir: join(home, ".config", "opencode", "agent"),
      configJsoncPath: join(home, ".config", "opencode", "opencode.jsonc"),
      configJsonPath: join(home, ".config", "opencode", "opencode.json"),
      skillsDir: join(home, ".config", "opencode", "skills"),
    });
  });
});

describe("opencode frontmatter", () => {
  it("renders coding persona frontmatter without model when omitted", () => {
    expect(buildOpenCodeFrontmatter("be", "Backend persona", codingPersona)).toEqual([
      "---",
      "name: be",
      "description: Backend persona",
      "mode: subagent",
      "permission:",
      "  edit: allow",
      "  bash: allow",
      "tools:",
      '  "catenext_*": false',
      "---",
    ]);
  });

  it("renders explicit opencode model and safely quotes YAML-sensitive values", () => {
    const custom: PersonaItem = {
      ...codingPersona,
      platform_models: { opencode: "anthropic/claude-sonnet-4-5" },
    };
    expect(buildOpenCodeFrontmatter("be", "Backend persona", custom)).toEqual([
      "---",
      "name: be",
      "description: Backend persona",
      "model: anthropic/claude-sonnet-4-5",
      "mode: subagent",
      "permission:",
      "  edit: allow",
      "  bash: allow",
      "tools:",
      '  "catenext_*": false',
      "---",
    ]);

    const sensitive: PersonaItem = {
      ...codingPersona,
      platform_models: { opencode: "true" },
    };
    expect(buildOpenCodeFrontmatter("be", "Backend persona", sensitive)).toContain('model: "true"');
  });

  it("denies edit permission for read-verify personas", () => {
    const readVerifyPersonas: PersonaItem[] = [
      { alias: "arch", role: "architect", rules: [], repos: [], scope: "project" },
      { alias: "rev", role: "reviewer", rules: [], repos: [], scope: "project" },
      { alias: "scribe", role: "custom", rules: [], repos: [], scope: "project" },
      { alias: "docs", role: "writer", rules: [], repos: [], scope: "project" },
    ];
    for (const persona of readVerifyPersonas) {
      expect(buildOpenCodeFrontmatter(persona.alias, "Read/verify", persona)).toContain(
        "  edit: deny",
      );
    }
  });

  it("omits subagent mode and permission when persona is undefined", () => {
    expect(buildOpenCodeFrontmatter("orchestrator", "Catenext orchestrator")).toEqual([
      "---",
      "name: orchestrator",
      "description: Catenext orchestrator",
      "---",
    ]);
  });
});

describe("opencodeAdapter and resolveOpenCodeMcpAdapters", () => {
  it("exposes expected adapter metadata", () => {
    expect(opencodeAdapter.id).toBe("opencode");
    expect(opencodeAdapter.label).toBe("OpenCode");
    expect(opencodeAdapter.entryFile).toBe(".opencode/CATENEXT.md");
    expect(opencodeAdapter.subagentDir).toBe(join(".opencode", "agents"));
    expect(opencodeAdapter.subagentExtension).toBe("md");
    expect(opencodeAdapter.subagentFrontmatter).toBe(buildOpenCodeFrontmatter);
    expect(opencodeAdapter.mcp?.resolveAdapters).toBe(resolveOpenCodeMcpAdapters);

    expect(opencodeAdapter.entryMeta?.("./agents/")).toEqual({
      title: "OpenCode · Catenext entry",
      agentsNote: "Persona agents: [`.opencode/agents/`](./agents/).",
      syncHint: "`catenext sync --platform opencode`",
    });
    expect(opencodeAdapter.entryMeta?.(null)).toEqual({
      title: "OpenCode · Catenext entry",
      agentsNote: "Persona agents: `.opencode/agents/`.",
      syncHint: "`catenext sync --platform opencode`",
    });
  });

  it("falls back to opencode.jsonc when no workspace config exists", async () => {
    const root = await makeTempDir();
    expect(await resolveOpenCodeMcpAdapters(root)).toEqual([
      {
        ids: ["opencode"],
        label: "OpenCode",
        path: "opencode.jsonc",
        kind: "opencode",
      },
    ]);
  });

  it("returns first existing config when none contain a catenext MCP entry", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, ".opencode"), { recursive: true });
    await writeFile(join(root, ".opencode", "opencode.json"), '{"mcp":{}}', "utf8");
    await writeFile(join(root, "opencode.json"), '{"mcp":{}}', "utf8");

    expect(await resolveOpenCodeMcpAdapters(root)).toEqual([
      {
        ids: ["opencode"],
        label: "OpenCode",
        path: ".opencode/opencode.json",
        kind: "opencode",
      },
    ]);
  });

  it("prefers configs containing a catenext MCP entry and retains malformed configs", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, ".opencode"), { recursive: true });
    await writeFile(join(root, ".opencode", "opencode.jsonc"), "{ invalid json", "utf8");
    await writeFile(
      join(root, "opencode.json"),
      JSON.stringify({
        mcp: {
          catenext: { type: "local", command: ["catenext", "mcp"] },
        },
      }),
      "utf8",
    );

    const adapters = await resolveOpenCodeMcpAdapters(root);
    expect(adapters.map((a) => a.path)).toEqual([".opencode/opencode.jsonc", "opencode.json"]);
  });
});

describe("opencode V2 permissions frontmatter", () => {
  const v2 = { configVersion: 2 as const };

  it("emits ordered permissions rules for coding personas", () => {
    expect(buildOpenCodeFrontmatter("be", "Backend persona", codingPersona, undefined, v2)).toEqual(
      [
        "---",
        "name: be",
        "description: Backend persona",
        "mode: subagent",
        "permissions:",
        "  - action: shell",
        '    resource: "*"',
        "    effect: allow",
        '  - action: "catenext_*"',
        '    resource: "*"',
        "    effect: deny",
        "---",
      ],
    );
  });

  it("denies edit after the allow for read/verify personas", () => {
    const reviewer: PersonaItem = { ...codingPersona, alias: "reviewer", role: "reviewer" };
    const lines = buildOpenCodeFrontmatter("reviewer", "R", reviewer, undefined, v2);
    const text = lines.join("\n");
    expect(text).toContain("permissions:");
    expect(text).not.toContain("tools:");
    expect(text.indexOf("effect: allow")).toBeLessThan(text.indexOf("effect: deny"));
    expect(text).toMatch(/action: "?edit"?\n\s+resource: "\*"\n\s+effect: deny/);
  });

  it("selects version by override, then installed major, else V1", () => {
    expect(resolveOpenCodeConfigVersion()).toBe(1);
    expect(resolveOpenCodeConfigVersion({ installedVersion: "1.19.6" })).toBe(1);
    expect(resolveOpenCodeConfigVersion({ installedVersion: "2.0.0" })).toBe(2);
    expect(resolveOpenCodeConfigVersion({ installedVersion: "garbage" })).toBe(1);
    expect(resolveOpenCodeConfigVersion({ configVersion: 1, installedVersion: "2.1.0" })).toBe(1);
    expect(resolveOpenCodeConfigVersion({ configVersion: 2, installedVersion: "1.19.6" })).toBe(2);
  });

  it("keeps V1 output when installed version is V1", () => {
    expect(
      buildOpenCodeFrontmatter("be", "d", codingPersona, undefined, { installedVersion: "1.19.6" }),
    ).toEqual(buildOpenCodeFrontmatter("be", "d", codingPersona));
  });
});
