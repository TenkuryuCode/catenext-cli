import { MCP_TOOL_NAMES } from "@catenext/shared";
import { describe, expect, it } from "vitest";
import { TOOL_ANNOTATIONS } from "../mcp/catalog.js";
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
  MCP_DENY,
  ORCHESTRATOR_DISALLOWED_TOOLS,
  parseMcpRule,
  personaDisallowedTools,
  roleOfServer,
  ruleMatchesRole,
} from "./claude-rules.js";

const tools = (rules: readonly string[]) => rules.map((rule) => parseMcpRule(rule)?.tool);

describe("claude-rules matrix", () => {
  it("derives 19 allow / 12 ask for catenext and 18 allow for catenext-worker", () => {
    const main = CLAUDE_SERVER_RULES.catenext;
    const worker = CLAUDE_SERVER_RULES["catenext-worker"];
    expect(main.allow).toHaveLength(19);
    expect(main.ask).toHaveLength(12);
    expect(worker.allow).toHaveLength(18);
    expect(worker.ask).toEqual([]);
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
        "worktree_status",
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
      "epic_run",
      "request_approval",
    ]);
    expect(tools(worker.allow)).toEqual([
      "get_project_context",
      "get_ready_tasks",
      "claim_task",
      "release_task",
      "report_blocker",
      "complete_handoff",
      "review_pull_request",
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
    ]);
    expect(CLAUDE_ALLOW_RULES).toEqual([...main.allow, ...worker.allow]);
    expect(CLAUDE_ASK_RULES).toEqual([...main.ask, ...CLAUDE_ASK_BASH_RULES]);
    expect(CLAUDE_ASK_BASH_RULES).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
    ]);
    expect(CLAUDE_SHARED_ASK_RULES).toEqual([...CLAUDE_ASK_BASH_RULES]);
    expect(CLAUDE_ENABLED_SERVERS).toEqual(["catenext", "catenext-worker"]);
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
    // Deny entries are exact names too, but may name tools the server's role never exposes.
    for (const rule of MCP_DENY) expect(parseMcpRule(rule)?.server).toBe("catenext");
    for (const rule of ORCHESTRATOR_DISALLOWED_TOOLS) expect(ruleMatchesRole(rule)).toBe(true);
    expect(new Set([...CLAUDE_ALLOW_RULES, ...CLAUDE_ASK_RULES]).size).toBe(19 + 12 + 2 + 18);
    expect(ruleMatchesRole("mcp__catenext-worker__create_tasks")).toBe(false);
    expect(ruleMatchesRole("mcp__catenext__claim_task")).toBe(false);
    expect(ruleMatchesRole("mcp__other__get_document")).toBe(false);
    expect(ruleMatchesRole("mcp__catenext__*")).toBe(false);
    expect(roleOfServer("catenext")).toBe("orchestrator");
    expect(roleOfServer("catenext-worker")).toBe("worker");
    expect(roleOfServer("toString")).toBeNull();
  });

  it("denies the 21 non-readOnly catenext tools in MCP_TOOL_NAMES order", () => {
    expect(MCP_DENY).toHaveLength(21);
    expect(tools(MCP_DENY)).toEqual(
      MCP_TOOL_NAMES.filter((tool) => !TOOL_ANNOTATIONS[tool].readOnlyHint),
    );
    expect(MCP_DENY.every((rule) => rule.startsWith("mcp__catenext__"))).toBe(true);
    expect(personaDisallowedTools(false)).toEqual([...MCP_DENY]);
    expect(personaDisallowedTools(true)).toEqual(["Edit", "Write", "NotebookEdit", ...MCP_DENY]);
    expect(ORCHESTRATOR_DISALLOWED_TOOLS).toEqual([
      "mcp__catenext-worker__claim_task",
      "mcp__catenext-worker__release_task",
      "mcp__catenext-worker__report_blocker",
      "mcp__catenext-worker__complete_handoff",
    ]);
  });

  it("lists the fixed shared deny rules and retired approve deny rules", () => {
    expect(CLAUDE_DENY_RULES).toHaveLength(8);
    expect(CLAUDE_DENY_RULES).not.toContain("Bash(catenext task approve *)");
    expect(CLAUDE_DENY_RULES).not.toContain("Bash(catenext review approve *)");
    expect(CLAUDE_DENY_RULES).toContain("Bash(catenext epic run start *)");
    expect(CLAUDE_DENY_RULES).toContain("Read(**/.env.*)");
    expect(CLAUDE_DENY_RULES_RETIRED).toEqual([
      "Bash(catenext task approve *)",
      "Bash(catenext review approve *)",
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
