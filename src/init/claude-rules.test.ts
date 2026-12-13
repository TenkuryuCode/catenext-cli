import { describe, expect, it } from "vitest";
import {
  CLAUDE_ALLOW_RULES,
  CLAUDE_ASK_BASH_RULES,
  CLAUDE_ASK_RULES,
  CLAUDE_DENY_RULES,
  CLAUDE_DENY_RULES_RETIRED,
  CLAUDE_ENABLED_SERVERS,
  CLAUDE_SERVER_RULES,
  CLAUDE_SHARED_ASK_RULES,
  isManagedAskRule,
  isManagedPermissionRule,
  isManagedServerName,
  parseMcpRule,
  personaTools,
  roleOfServer,
  ruleMatchesRole,
} from "./claude-rules.js";

const tools = (rules: readonly string[]) => rules.map((rule) => parseMcpRule(rule)?.tool);

describe("claude-rules matrix", () => {
  it("derives 18 allow / 11 ask for the single catenext server", () => {
    const main = CLAUDE_SERVER_RULES.catenext;
    expect(Object.keys(CLAUDE_SERVER_RULES)).toEqual(["catenext"]);
    expect(main.allow).toHaveLength(18);
    expect(main.ask).toHaveLength(11);
    expect(new Set(tools(main.allow))).toEqual(
      new Set([
        "session_brief",
        "interview_setup",
        "get_project_board",
        "get_project_context",
        "list_epics",
        "list_personas",
        "get_document",
        "search_context",
        "load_skill",
        "graph_neighbors",
        "symbol_search",
        "symbol_references",
        "graph_summary",
        "graph_impact",
        "code_map",
        "find_files",
        "read_symbol",
        "review_pull_request",
      ]),
    );
    expect(tools(main.ask)).toEqual([
      "create_epic",
      "create_tasks",
      "manage_task",
      "upsert_persona",
      "remove_persona",
      "save_document",
      "archive_document",
      "restore_document",
      "save_repo_skill",
      "manage_roots",
      "request_approval",
    ]);
    expect(CLAUDE_ALLOW_RULES).toEqual([...main.allow]);
    expect(CLAUDE_ASK_RULES).toEqual([...main.ask, ...CLAUDE_ASK_BASH_RULES]);
    expect(CLAUDE_ASK_BASH_RULES).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
    ]);
    expect(CLAUDE_SHARED_ASK_RULES).toEqual([...CLAUDE_ASK_BASH_RULES]);
    expect(CLAUDE_ENABLED_SERVERS).toEqual(["catenext"]);
  });

  it("keeps every generated MCP rule exact and inside its server role", () => {
    const main = CLAUDE_SERVER_RULES.catenext;
    for (const rule of [...CLAUDE_ALLOW_RULES, ...main.ask]) {
      expect(rule).not.toContain("*");
      expect(ruleMatchesRole(rule), rule).toBe(true);
      expect(isManagedPermissionRule(rule)).toBe(true);
    }
    for (const rule of CLAUDE_ASK_RULES) {
      expect(isManagedAskRule(rule)).toBe(true);
    }
    expect(new Set([...CLAUDE_ALLOW_RULES, ...CLAUDE_ASK_RULES]).size).toBe(18 + 11 + 2);
    expect(ruleMatchesRole("mcp__catenext-worker__claim_task")).toBe(false);
    expect(ruleMatchesRole("mcp__catenext__claim_task")).toBe(false);
    expect(ruleMatchesRole("mcp__other__get_document")).toBe(false);
    expect(ruleMatchesRole("mcp__catenext__*")).toBe(false);
    expect(roleOfServer("catenext")).toBe("orchestrator");
    expect(roleOfServer("catenext-worker")).toBeNull();
    expect(roleOfServer("toString")).toBeNull();
  });

  it("gives personas a built-in tool allowlist with no MCP", () => {
    expect(personaTools(false)).toEqual(["Read", "Edit", "Write", "Grep", "Glob", "Bash"]);
    expect(personaTools(true)).toEqual(["Read", "Grep", "Glob", "Bash"]);
    for (const tool of [...personaTools(false), ...personaTools(true)]) {
      expect(tool.startsWith("mcp__")).toBe(false);
    }
  });

  it("lists the fixed shared deny rules and retired deny rules", () => {
    expect(CLAUDE_DENY_RULES).toHaveLength(7);
    expect(CLAUDE_DENY_RULES).not.toContain("Bash(catenext task approve *)");
    expect(CLAUDE_DENY_RULES).not.toContain("Bash(catenext epic run start *)");
    expect(CLAUDE_DENY_RULES).toContain("Read(**/.env.*)");
    expect(CLAUDE_DENY_RULES_RETIRED).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
      "Bash(catenext epic run start *)",
    ]);
  });

  it("recognizes the managed namespace only", () => {
    for (const name of ["catenext", "catenext-worker", "catenext-reviewer"]) {
      expect(isManagedServerName(name)).toBe(true);
    }
    for (const name of ["catenextx", "other", "my-catenext", "catenext-"]) {
      expect(isManagedServerName(name)).toBe(false);
    }
    for (const rule of ["mcp__catenext", "mcp__catenext__*", "mcp__catenext-worker__claim_task"]) {
      expect(isManagedPermissionRule(rule)).toBe(true);
      expect(isManagedAskRule(rule)).toBe(true);
    }
    for (const rule of ["Bash(catenext task approve *)", "Bash(catenext review approve *)"]) {
      expect(isManagedPermissionRule(rule)).toBe(false);
      expect(isManagedAskRule(rule)).toBe(true);
    }
    for (const rule of ["mcp__catenextx__a", "mcp__github__x", "Bash(catenext *)", "mcp__cat"]) {
      expect(isManagedPermissionRule(rule)).toBe(false);
      expect(isManagedAskRule(rule)).toBe(false);
    }
  });
});
