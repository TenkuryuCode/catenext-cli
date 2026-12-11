import {
  CatenextConfigSchema,
  estimateTokens,
  isMcpCrudTool,
  MCP_CRUD_TOOLS,
  MCP_TOOL_NAMES,
  MCP_TOOLS,
  type McpConfig,
  McpConfigSchema,
} from "@catenext/shared";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildMcpToolCatalog,
  compactJsonSchema,
  decodeToolsCursor,
  encodeToolsCursor,
  listMcpToolCatalogSummary,
  MCP_MODULE_TOOLS,
  MCP_ROLES,
  mcpCompactEnabled,
  mcpCrudEnabled,
  paginateToolsList,
  ROLE_TOOLS,
  STANDARD_PROFILE_EXCLUDED_TOOLS,
  TOOL_ANNOTATIONS,
  TOOL_DESCRIPTIONS,
  TOOLS_LIST_PAGE_BUDGET,
  toolsCursorScope,
  toolsForRole,
  toolsListPageBudget,
  zodToCompactJsonSchema,
} from "./catalog.js";
import { SERVER_INSTRUCTIONS } from "./server.js";

function collectNodes(
  value: unknown,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, out);
  } else if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    out.push(obj);
    for (const inner of Object.values(obj)) collectNodes(inner, out);
  }
  return out;
}

describe("MCP tool catalog compaction & role filtering", () => {
  it("uses crisp <=12-word 1-line descriptions for every tool", () => {
    for (const name of MCP_TOOL_NAMES) {
      const desc = TOOL_DESCRIPTIONS[name];
      expect(desc.length).toBeGreaterThan(0);
      expect(desc).not.toContain("\n");
      const words = desc.trim().split(/\s+/);
      expect(words.length, `${name}: "${desc}"`).toBeLessThanOrEqual(12);
    }
  });

  it("strips verbose UUID regex patterns while keeping format: uuid and root $schema removal", () => {
    const schema = zodToCompactJsonSchema(MCP_TOOLS.claim_task.input);
    expect(schema).not.toHaveProperty("$schema");
    const nodes = collectNodes(schema);
    const uuidNodes = nodes.filter((n) => n.format === "uuid");
    expect(uuidNodes.length).toBeGreaterThanOrEqual(2);
    for (const node of uuidNodes) {
      expect(node).not.toHaveProperty("pattern");
    }

    const raw = z.toJSONSchema(MCP_TOOLS.claim_task.input, { target: "draft-7", io: "input" });
    expect(JSON.stringify(raw)).toContain("[0-9a-fA-F]{8}");
    expect(JSON.stringify(compactJsonSchema(raw))).not.toContain("[0-9a-fA-F]{8}");
    expect(JSON.stringify(compactJsonSchema(raw))).toContain("^[a-zA-Z0-9_./-]+$");
  });

  it("significantly reduces tools/list payload bytes and estimated tokens vs raw schemas", () => {
    const rawCatalog = MCP_TOOL_NAMES.map((name) => ({
      name,
      description: MCP_TOOLS[name].description,
      inputSchema: z.toJSONSchema(MCP_TOOLS[name].input, { target: "draft-7", io: "input" }),
    }));
    const compactCatalog = buildMcpToolCatalog();
    const workerCatalog = buildMcpToolCatalog("worker");

    const rawJson = JSON.stringify(rawCatalog);
    const compactJson = JSON.stringify(compactCatalog);
    const workerJson = JSON.stringify(workerCatalog);
    // Compact catalog adds MCP annotations + outputSchema on every tool; raw descriptions are
    // already <=120 chars, so allow up to 82% of raw overall and 65% for schema+description only.
    const bareJson = JSON.stringify(
      compactCatalog.map(({ annotations: _a, outputSchema: _o, ...rest }) => rest),
    );
    expect(compactJson.length).toBeLessThan(rawJson.length * 0.82);
    expect(estimateTokens(compactJson)).toBeLessThan(estimateTokens(rawJson) * 0.82);
    expect(bareJson.length).toBeLessThan(rawJson.length * 0.66);
    expect(workerJson.length).toBeLessThan(rawJson.length * 0.45);
  });

  it("exposes standard MCP tool annotations on every tool in the catalog", () => {
    const fullCatalog = buildMcpToolCatalog(undefined, true);
    expect(fullCatalog).toHaveLength(MCP_TOOL_NAMES.length);

    for (const name of MCP_TOOL_NAMES) {
      const ann = TOOL_ANNOTATIONS[name];
      expect(ann, `missing annotations for ${name}`).toBeDefined();
      expect(typeof ann.readOnlyHint).toBe("boolean");
      expect(typeof ann.destructiveHint).toBe("boolean");
      expect(typeof ann.idempotentHint).toBe("boolean");
      expect(typeof ann.openWorldHint).toBe("boolean");
      expect(ann.openWorldHint).toBe(false);

      const entry = fullCatalog.find((t) => t.name === name);
      expect(entry?.annotations).toEqual(ann);
    }

    const readOnlyTools = [
      "get_project_board",
      "search_context",
      "get_document",
      "get_project_context",
      "get_ready_tasks",
      "list_epics",
      "list_personas",
      "load_skill",
      "interview_setup",
      "session_brief",
      "graph_neighbors",
      "symbol_search",
      "symbol_references",
      "graph_summary",
      "graph_impact",
      "code_map",
      "find_files",
      "read_symbol",
      "worktree_status",
    ] as const;
    for (const name of readOnlyTools) {
      expect(TOOL_ANNOTATIONS[name]).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    expect(TOOL_ANNOTATIONS.epic_run).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });

    const destructiveTools = [
      "cancel_task",
      "remove_persona",
      "archive_document",
      "manage_roots",
    ] as const;
    for (const name of destructiveTools) {
      expect(TOOL_ANNOTATIONS[name].readOnlyHint).toBe(false);
      expect(TOOL_ANNOTATIONS[name].destructiveHint).toBe(true);
    }
  });

  it("hides human approve actions from manage_task MCP tools/list schema", () => {
    const tool = buildMcpToolCatalog("orchestrator").find((t) => t.name === "manage_task");
    expect(tool).toBeDefined();
    const schemaJson = JSON.stringify(tool?.inputSchema);
    expect(schemaJson).not.toContain("approve_plan");
    expect(schemaJson).not.toMatch(/"approve"/);
    expect(schemaJson).toContain("request_revision");
    expect(schemaJson).toContain("assign");
    // Runtime schema still accepts human approve for CLI callers.
    expect(
      MCP_TOOLS.manage_task.input.safeParse({
        action: "approve",
        task_id: "11111111-1111-4111-8111-111111111111",
      }).success,
    ).toBe(true);
  });

  it("filters tool lists by role and preserves full default tool set", () => {
    expect(MCP_ROLES).toEqual(["orchestrator", "worker", "reviewer"]);
    expect(toolsForRole()).toEqual(MCP_TOOL_NAMES.filter((name) => !isMcpCrudTool(name)));
    expect(toolsForRole()).toHaveLength(36);

    const orch = toolsForRole("orchestrator");
    expect(orch).toEqual([...ROLE_TOOLS.orchestrator]);
    expect(orch).toContain("session_brief");
    expect(orch).toContain("create_tasks");
    expect(orch).toContain("manage_task");
    expect(orch).toContain("worktree_status");
    expect(orch).toContain("epic_run");
    expect(orch).toContain("symbol_references");
    expect(orch).toContain("code_map");
    expect(orch).toContain("find_files");
    expect(orch).toContain("read_symbol");
    expect(orch).not.toContain("claim_task");
    expect(orch).not.toContain("complete_handoff");

    const worker = toolsForRole("worker");
    expect(worker).toEqual([...ROLE_TOOLS.worker]);
    expect(worker).toContain("get_ready_tasks");
    expect(worker).toContain("symbol_references");
    expect(worker).toContain("code_map");
    expect(worker).toContain("find_files");
    expect(worker).toContain("read_symbol");
    expect(worker).toContain("claim_task");
    expect(worker).toContain("complete_handoff");
    expect(worker).not.toContain("save_repo_skill");
    expect(worker).not.toContain("create_tasks");
    expect(worker).not.toContain("manage_task");
    expect(worker).not.toContain("upsert_persona");

    const reviewer = toolsForRole("reviewer");
    expect(reviewer).toEqual([...ROLE_TOOLS.reviewer]);
    expect(reviewer).toContain("get_project_board");
    expect(reviewer).toContain("get_project_context");
    expect(reviewer).toContain("list_epics");
    expect(reviewer).toContain("get_document");
    expect(reviewer).toContain("search_context");
    expect(reviewer).toContain("load_skill");
    expect(reviewer).toContain("graph_neighbors");
    expect(reviewer).toContain("symbol_search");
    expect(reviewer).toContain("symbol_references");
    expect(reviewer).toContain("graph_summary");
    expect(reviewer).toContain("graph_impact");
    expect(reviewer).toContain("code_map");
    expect(reviewer).toContain("find_files");
    expect(reviewer).toContain("read_symbol");
    expect(reviewer).toContain("review_pull_request");
    expect(reviewer).not.toContain("claim_task");
    expect(reviewer).not.toContain("complete_handoff");
    expect(reviewer).not.toContain("save_document");
    expect(reviewer).not.toContain("save_repo_skill");
    expect(reviewer).not.toContain("manage_task");
    expect(reviewer).not.toContain("epic_run");

    expect(buildMcpToolCatalog("worker").length).toBe(worker.length);
    expect(buildMcpToolCatalog("orchestrator").length).toBe(orch.length);
    expect(buildMcpToolCatalog("reviewer").length).toBe(reviewer.length);
    expect(toolsForRole(undefined, true)).toEqual([...MCP_TOOL_NAMES]);
    expect(toolsForRole("orchestrator", true)).toEqual([...orch, ...MCP_CRUD_TOOLS]);
    expect(toolsForRole("worker", true)).toEqual(worker);
    expect(toolsForRole("reviewer", true)).toEqual(reviewer);
  });

  it("attaches compact object outputSchema to every tool in the catalog", () => {
    const fullCatalog = buildMcpToolCatalog(undefined, true);
    expect(fullCatalog).toHaveLength(MCP_TOOL_NAMES.length);
    for (const tool of fullCatalog) {
      expect(tool.outputSchema).toEqual({ type: "object" });
    }
  });

  it("keeps every MCP description (compact and registry) within 120 chars", () => {
    for (const name of MCP_TOOL_NAMES) {
      expect(TOOL_DESCRIPTIONS[name].length, name).toBeLessThanOrEqual(120);
      expect(MCP_TOOLS[name].description.length, name).toBeLessThanOrEqual(120);
    }
  });
});

describe("tools/list cursor pagination", () => {
  const roleCases = MCP_ROLES.flatMap((role) => [
    { role, allowCrud: false },
    { role, allowCrud: true },
  ]);

  function walk(
    tools: ReturnType<typeof buildMcpToolCatalog>,
    maxBytes: number,
    role?: (typeof MCP_ROLES)[number],
    allowCrud = false,
  ) {
    const pages: Array<{ names: string[]; bytes: number }> = [];
    let cursor: string | undefined;
    do {
      const res = paginateToolsList(tools, { cursor, maxBytes, role, allowCrud });
      if (!res.ok) throw new Error("unexpected invalid cursor");
      pages.push({
        names: res.page.tools.map((t) => t.name),
        bytes: Buffer.byteLength(JSON.stringify(res.page)),
      });
      cursor = res.page.nextCursor;
    } while (cursor && pages.length < 100);
    return pages;
  }

  it.each(roleCases)(
    "returns the exact role catalog across pages within budget ($role, crud=$allowCrud)",
    ({ role, allowCrud }) => {
      const budget = TOOLS_LIST_PAGE_BUDGET[role];
      for (const structured of [true, false]) {
        const tools = buildMcpToolCatalog(role, allowCrud).map((t) =>
          structured ? t : { ...t, outputSchema: undefined },
        );
        const pages = walk(tools, budget, role, allowCrud);
        const names = pages.flatMap((p) => p.names);
        expect(names).toEqual(toolsForRole(role, allowCrud));
        expect(new Set(names).size).toBe(names.length);
        expect(pages.length).toBeGreaterThan(1);
        for (const page of pages) expect(page.bytes).toBeLessThanOrEqual(budget);
      }
    },
  );

  it("never broadens visibility: worker/reviewer pages exclude CRUD and orchestrator-only tools", () => {
    for (const role of ["worker", "reviewer"] as const) {
      const names = walk(
        buildMcpToolCatalog(role, true),
        TOOLS_LIST_PAGE_BUDGET[role],
        role,
        true,
      ).flatMap((p) => p.names);
      for (const crud of MCP_CRUD_TOOLS) expect(names).not.toContain(crud);
      expect(names).not.toContain("create_tasks");
      expect(names).not.toContain("manage_task");
      expect(names.every((n) => ROLE_TOOLS[role].includes(n as never))).toBe(true);
    }
  });

  it("emits an oversized single tool alone instead of dropping or truncating it", () => {
    const tools = buildMcpToolCatalog("worker");
    const pages = walk(tools, 64, "worker");
    expect(pages.map((p) => p.names.length)).toEqual(tools.map(() => 1));
    expect(pages.flatMap((p) => p.names)).toEqual(tools.map((t) => t.name));
  });

  it("rejects malformed, foreign-scope, out-of-range, and non-string cursors", () => {
    const tools = buildMcpToolCatalog("worker");
    const opts = { maxBytes: TOOLS_LIST_PAGE_BUDGET.worker, role: "worker" as const };
    const good = encodeToolsCursor("worker", 1);
    expect(decodeToolsCursor(good, "worker", tools.length)).toBe(1);
    expect(paginateToolsList(tools, { ...opts, cursor: good }).ok).toBe(true);
    for (const cursor of [
      encodeToolsCursor("orchestrator", 1),
      encodeToolsCursor("worker+crud", 1),
      encodeToolsCursor("worker", 0),
      encodeToolsCursor("worker", tools.length),
      "../etc",
      "",
      42,
      null,
    ]) {
      expect(paginateToolsList(tools, { ...opts, cursor }).ok, String(cursor)).toBe(false);
    }
  });

  it("paginates only role-filtered compact catalogs; CATENEXT_MCP_COMPACT=0 restores legacy", () => {
    expect(mcpCompactEnabled({})).toBe(true);
    expect(mcpCompactEnabled({ CATENEXT_MCP_COMPACT: "0" })).toBe(false);
    expect(toolsListPageBudget(undefined, {})).toBeUndefined();
    expect(toolsListPageBudget("orchestrator", {})).toBe(4096);
    expect(toolsListPageBudget("worker", {})).toBe(2560);
    expect(toolsListPageBudget("reviewer", {})).toBe(2560);
    expect(toolsListPageBudget("orchestrator", { CATENEXT_MCP_COMPACT: "0" })).toBeUndefined();
    expect(toolsListPageBudget("worker", { CATENEXT_MCP_COMPACT: "0" })).toBeUndefined();
    expect(toolsListPageBudget("reviewer", { CATENEXT_MCP_COMPACT: "0" })).toBeUndefined();
  });

  it("enforces mcpCrudEnabled role narrowing and cursor offset/scope edge cases", () => {
    expect(mcpCrudEnabled(undefined, true)).toBe(true);
    expect(mcpCrudEnabled("orchestrator", true)).toBe(true);
    expect(mcpCrudEnabled("worker", true)).toBe(false);
    expect(mcpCrudEnabled("reviewer", true)).toBe(false);
    expect(mcpCrudEnabled(undefined, false)).toBe(false);

    const tools = buildMcpToolCatalog("reviewer");
    const lastIdx = tools.length - 1;
    const validLast = encodeToolsCursor("reviewer", lastIdx);
    expect(decodeToolsCursor(validLast, "reviewer", tools.length)).toBe(lastIdx);
    expect(decodeToolsCursor("x".repeat(129), "reviewer", tools.length)).toBeUndefined();
    expect(
      decodeToolsCursor(
        Buffer.from("catenext-tools-v1:reviewer:01", "utf8").toString("base64url"),
        "reviewer",
        tools.length,
      ),
    ).toBeUndefined();
    expect(
      decodeToolsCursor(
        Buffer.from("catenext-tools-v1:reviewer:-1", "utf8").toString("base64url"),
        "reviewer",
        tools.length,
      ),
    ).toBeUndefined();
    expect(
      decodeToolsCursor(encodeToolsCursor("all+crud", 1), "all", tools.length),
    ).toBeUndefined();
  });
});

describe("McpConfigSchema & dynamic tool filtering", () => {
  it("validates strict McpConfigSchema and stays backward-compatible when omitted", () => {
    const baseCfg = CatenextConfigSchema.parse({
      schema_version: 2,
      project_id: "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
      repo_name: "demo",
    });
    expect(baseCfg.mcp).toBeUndefined();

    const validMcp = McpConfigSchema.parse({
      profile: "code-intel",
      root_strategy: "client_roots",
      compact: "always",
      modules: {
        graph: true,
        docs: true,
        review: false,
        worktree: false,
        personas: false,
        skills: true,
      },
      include_tools: ["session_brief"],
      exclude_tools: ["find_files"],
    });
    expect(validMcp.profile).toBe("code-intel");
    expect(validMcp.root_strategy).toBe("client_roots");
    expect(validMcp.compact).toBe("always");

    // Strict rejection of unknown keys and invalid enum/tool values
    expect(McpConfigSchema.safeParse({ unknown_key: true }).success).toBe(false);
    expect(McpConfigSchema.safeParse({ modules: { unknown_mod: true } }).success).toBe(false);
    expect(McpConfigSchema.safeParse({ profile: "invalid" }).success).toBe(false);
    expect(McpConfigSchema.safeParse({ root_strategy: "invalid" }).success).toBe(false);
    expect(McpConfigSchema.safeParse({ compact: "never" }).success).toBe(false);
    expect(McpConfigSchema.safeParse({ include_tools: ["Bad-Tool!"] }).success).toBe(false);
  });

  it("filters ROLE_TOOLS by profile, modules, include_tools, and exclude_tools", () => {
    const minimalOrch = toolsForRole("orchestrator", false, { profile: "minimal" });
    expect(minimalOrch).toContain("session_brief");
    expect(minimalOrch).toContain("create_tasks");
    expect(minimalOrch).toContain("manage_task");
    for (const tool of MCP_MODULE_TOOLS.graph) expect(minimalOrch).not.toContain(tool);
    for (const tool of MCP_MODULE_TOOLS.personas) expect(minimalOrch).not.toContain(tool);

    // Re-enabling a module on top of minimal profile restores only role-allowed tools in that module
    const minimalPlusGraph = toolsForRole("orchestrator", false, {
      profile: "minimal",
      modules: { graph: true },
    });
    for (const tool of MCP_MODULE_TOOLS.graph) expect(minimalPlusGraph).toContain(tool);

    // Disabling modules on standard profile removes those module tools
    const noGraphOrReview = toolsForRole("orchestrator", false, {
      profile: "standard",
      modules: { graph: false, review: false, worktree: false },
    });
    for (const tool of MCP_MODULE_TOOLS.graph) expect(noGraphOrReview).not.toContain(tool);
    expect(noGraphOrReview).not.toContain("review_pull_request");
    expect(noGraphOrReview).not.toContain("worktree_status");
    expect(noGraphOrReview).toContain("session_brief");

    // code-intel profile focuses on graph + read-only context
    const codeIntelWorker = toolsForRole("worker", false, { profile: "code-intel" });
    for (const tool of MCP_MODULE_TOOLS.graph) expect(codeIntelWorker).toContain(tool);
    expect(codeIntelWorker).toContain("get_project_context");
    expect(codeIntelWorker).toContain("get_document");
    expect(codeIntelWorker).not.toContain("claim_task");
    expect(codeIntelWorker).not.toContain("complete_handoff");

    // include_tools adds role-allowed tools; exclude_tools always wins
    const fineTuned = toolsForRole("worker", false, {
      profile: "code-intel",
      include_tools: ["claim_task", "find_files"],
      exclude_tools: ["find_files"],
    });
    expect(fineTuned).toContain("claim_task");
    expect(fineTuned).not.toContain("find_files");
  });

  it("differentiates standard profile from full by excluding infrequent admin/setup tools", () => {
    const standardOrch = toolsForRole("orchestrator", false, { profile: "standard" });
    const fullOrch = toolsForRole("orchestrator", false, { profile: "full" });
    expect(fullOrch).toEqual([...ROLE_TOOLS.orchestrator]);
    expect(standardOrch.length).toBeLessThan(fullOrch.length);
    expect(standardOrch.length).toBe(fullOrch.length - STANDARD_PROFILE_EXCLUDED_TOOLS.size);

    for (const adminTool of STANDARD_PROFILE_EXCLUDED_TOOLS) {
      expect(standardOrch).not.toContain(adminTool);
      expect(fullOrch).toContain(adminTool);
    }

    // Everyday workflow tools remain available in standard
    for (const everyday of [
      "session_brief",
      "get_project_board",
      "get_project_context",
      "list_epics",
      "create_epic",
      "create_tasks",
      "manage_task",
      "list_personas",
      "get_document",
      "save_document",
      "search_context",
      "load_skill",
      "review_pull_request",
      "worktree_status",
      "request_approval",
      ...MCP_MODULE_TOOLS.graph,
    ] as const) {
      expect(standardOrch, everyday).toContain(everyday);
    }

    // Worker and reviewer roles do not hold excluded admin tools, so standard === full
    expect(toolsForRole("worker", false, { profile: "standard" })).toEqual([...ROLE_TOOLS.worker]);
    expect(toolsForRole("reviewer", false, { profile: "standard" })).toEqual([
      ...ROLE_TOOLS.reviewer,
    ]);

    // Explicit include_tools can selectively re-enable excluded admin tools within role boundaries
    const reenabled = toolsForRole("orchestrator", false, {
      profile: "standard",
      include_tools: ["epic_run", "interview_setup"],
    });
    expect(reenabled).toContain("epic_run");
    expect(reenabled).toContain("interview_setup");
    expect(reenabled).not.toContain("remove_persona");

    // Catalog summary reflects standard vs full default_profiles
    const summary = listMcpToolCatalogSummary();
    for (const adminTool of STANDARD_PROFILE_EXCLUDED_TOOLS) {
      const item = summary.find((t) => t.name === adminTool);
      expect(item?.default_profiles, adminTool).toEqual(["full"]);
    }
    expect(summary.find((t) => t.name === "save_document")?.default_profiles).toEqual([
      "standard",
      "full",
    ]);
  });

  it("matches exact UTF-8 byte boundaries in O(N) paginateToolsList", () => {
    const tools = [
      { name: "tool_a", description: "αβγδ" },
      { name: "tool_b", description: "日本語テスト" },
      {
        name: "tool_c",
        description: "plain ascii description longer than a pagination cursor token",
      },
    ];
    const scope = toolsCursorScope("worker", false);
    const firstTwoWithCursor = Buffer.byteLength(
      JSON.stringify({ tools: tools.slice(0, 2), nextCursor: encodeToolsCursor(scope, 2) }),
    );
    // Exact fit: first 2 tools fit on page 1
    const exactFit = paginateToolsList(tools, { maxBytes: firstTwoWithCursor, role: "worker" });
    expect(exactFit.ok).toBe(true);
    if (exactFit.ok) {
      expect(exactFit.page.tools.map((t) => t.name)).toEqual(["tool_a", "tool_b"]);
      expect(Buffer.byteLength(JSON.stringify(exactFit.page))).toBe(firstTwoWithCursor);
    }
    // 1 byte below: splits after tool_a
    const oneByteShort = paginateToolsList(tools, {
      maxBytes: firstTwoWithCursor - 1,
      role: "worker",
    });
    expect(oneByteShort.ok).toBe(true);
    if (oneByteShort.ok) {
      expect(oneByteShort.page.tools.map((t) => t.name)).toEqual(["tool_a"]);
      expect(Buffer.byteLength(JSON.stringify(oneByteShort.page))).toBeLessThanOrEqual(
        firstTwoWithCursor - 1,
      );
    }
  });

  it("keeps SERVER_INSTRUCTIONS concise (150-220 tokens) while preserving safety invariants", () => {
    const tokens = estimateTokens(SERVER_INSTRUCTIONS);
    expect(tokens).toBeGreaterThanOrEqual(150);
    expect(tokens).toBeLessThanOrEqual(220);
    expect(SERVER_INSTRUCTIONS).toContain("AGENTS.md");
    expect(SERVER_INSTRUCTIONS).toContain("1) approve / 2) revise / 3) next");
    expect(SERVER_INSTRUCTIONS).toContain("--if-snapshot <hex> --json");
    expect(SERVER_INSTRUCTIONS).toContain("never count as approval");
    expect(SERVER_INSTRUCTIONS).toContain("snapshot_changed");
    expect(SERVER_INSTRUCTIONS).toContain("--role reviewer");
    expect(SERVER_INSTRUCTIONS).toContain("worktree_status");
    expect(SERVER_INSTRUCTIONS).not.toContain("catenext approve");
  });

  it("strictly preserves role boundaries and never exposes approval or unauthorized CRUD tools", () => {
    const hostileConfig: McpConfig = {
      profile: "full",
      modules: {
        graph: true,
        docs: true,
        review: true,
        worktree: true,
        personas: true,
        skills: true,
      },
      include_tools: [
        "approve",
        "approve_task",
        "approve_plan",
        "manage_task",
        "create_tasks",
        "request_approval",
        "update_task",
        "cancel_task",
        "claim_task",
        "save_document",
      ],
    };

    // Worker cannot gain orchestrator, CRUD, or approval tools
    const workerTools = toolsForRole("worker", true, hostileConfig);
    expect(workerTools).toEqual([...ROLE_TOOLS.worker]);
    expect(workerTools).not.toContain("manage_task");
    expect(workerTools).not.toContain("create_tasks");
    expect(workerTools).not.toContain("request_approval");
    expect(workerTools).not.toContain("update_task");
    expect(workerTools).not.toContain("cancel_task");
    expect(workerTools).not.toContain("approve_task");

    // Reviewer cannot gain worker/orchestrator mutation, CRUD, or approval tools
    const reviewerTools = toolsForRole("reviewer", true, hostileConfig);
    expect(reviewerTools).toEqual([...ROLE_TOOLS.reviewer]);
    expect(reviewerTools).not.toContain("claim_task");
    expect(reviewerTools).not.toContain("save_document");
    expect(reviewerTools).not.toContain("manage_task");
    expect(reviewerTools).not.toContain("cancel_task");

    // Orchestrator without allowCrud cannot gain CRUD or approval tools
    const orchNoCrud = toolsForRole("orchestrator", false, hostileConfig);
    expect(orchNoCrud).toEqual([...ROLE_TOOLS.orchestrator]);
    for (const crud of MCP_CRUD_TOOLS) expect(orchNoCrud).not.toContain(crud);
    expect(orchNoCrud).not.toContain("approve_task");

    // manage_task schema in catalog STILL strips human approve actions even with hostile mcpConfig
    const manageTask = buildMcpToolCatalog("orchestrator", false, hostileConfig).find(
      (t) => t.name === "manage_task",
    );
    expect(manageTask).toBeDefined();
    const schemaJson = JSON.stringify(manageTask?.inputSchema);
    expect(schemaJson).not.toContain("approve_plan");
    expect(schemaJson).not.toMatch(/"approve"/);
  });

  it("supports compact modes (auto, always, off) and binds pagination cursorScope to mcp config", () => {
    expect(toolsListPageBudget(undefined, {}, { compact: "always" })).toBe(
      TOOLS_LIST_PAGE_BUDGET.orchestrator,
    );
    expect(toolsListPageBudget("worker", {}, { compact: "always" })).toBe(
      TOOLS_LIST_PAGE_BUDGET.worker,
    );
    expect(toolsListPageBudget("orchestrator", {}, { compact: "off" })).toBeUndefined();
    expect(toolsListPageBudget("orchestrator", {}, { compact: "auto" })).toBe(
      TOOLS_LIST_PAGE_BUDGET.orchestrator,
    );
    expect(
      toolsListPageBudget("orchestrator", { CATENEXT_MCP_COMPACT: "0" }, { compact: "always" }),
    ).toBeUndefined();

    // Unfiltered or non-tool-filtering config preserves legacy cursor scope
    expect(toolsCursorScope("worker", false)).toBe("worker");
    expect(toolsCursorScope("worker", false, { compact: "always", root_strategy: "fixed" })).toBe(
      "worker",
    );

    // Filtered config gets a deterministic scope hash; equivalent configs share scope
    const cfgA: McpConfig = {
      profile: "standard",
      modules: { graph: false, docs: true },
      exclude_tools: ["epic_run", "worktree_status"],
    };
    const cfgAEquivalent: McpConfig = {
      profile: "standard",
      modules: { docs: true, graph: false },
      exclude_tools: ["worktree_status", "epic_run", "epic_run"],
    };
    const cfgB: McpConfig = {
      profile: "standard",
      modules: { graph: true, docs: false },
    };
    expect(toolsCursorScope("orchestrator", false, cfgA)).toBe(
      toolsCursorScope("orchestrator", false, cfgAEquivalent),
    );
    expect(toolsCursorScope("orchestrator", false, cfgA)).not.toBe("orchestrator");
    expect(toolsCursorScope("orchestrator", false, cfgA)).not.toBe(
      toolsCursorScope("orchestrator", false, cfgB),
    );

    const catalogA = buildMcpToolCatalog("orchestrator", false, cfgA);
    const firstPage = paginateToolsList(catalogA, {
      maxBytes: 2048,
      role: "orchestrator",
      mcpConfig: cfgA,
    });
    expect(firstPage.ok).toBe(true);
    if (!firstPage.ok || !firstPage.page.nextCursor) {
      throw new Error("expected paginated nextCursor");
    }

    // Cursor works for same config, fails for unfiltered or different config
    expect(
      paginateToolsList(catalogA, {
        cursor: firstPage.page.nextCursor,
        maxBytes: 2048,
        role: "orchestrator",
        mcpConfig: cfgAEquivalent,
      }).ok,
    ).toBe(true);
    expect(
      paginateToolsList(catalogA, {
        cursor: firstPage.page.nextCursor,
        maxBytes: 2048,
        role: "orchestrator",
      }).ok,
    ).toBe(false);
    expect(
      paginateToolsList(buildMcpToolCatalog("orchestrator", false, cfgB), {
        cursor: firstPage.page.nextCursor,
        maxBytes: 2048,
        role: "orchestrator",
        mcpConfig: cfgB,
      }).ok,
    ).toBe(false);
  });
});
