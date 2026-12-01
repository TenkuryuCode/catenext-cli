import {
  estimateTokens,
  isMcpCrudTool,
  MCP_CRUD_TOOLS,
  MCP_TOOL_NAMES,
  MCP_TOOLS,
} from "@catenext/shared";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildMcpToolCatalog,
  compactJsonSchema,
  decodeToolsCursor,
  encodeToolsCursor,
  MCP_ROLES,
  mcpCompactEnabled,
  mcpCrudEnabled,
  paginateToolsList,
  ROLE_TOOLS,
  TOOL_ANNOTATIONS,
  TOOL_DESCRIPTIONS,
  TOOLS_LIST_PAGE_BUDGET,
  toolsForRole,
  toolsListPageBudget,
  zodToCompactJsonSchema,
} from "./catalog.js";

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
    expect(bareJson.length).toBeLessThan(rawJson.length * 0.65);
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
    expect(toolsForRole()).toHaveLength(35);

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
    expect(orch).not.toContain("claim_task");
    expect(orch).not.toContain("complete_handoff");

    const worker = toolsForRole("worker");
    expect(worker).toEqual([...ROLE_TOOLS.worker]);
    expect(worker).toContain("get_ready_tasks");
    expect(worker).toContain("symbol_references");
    expect(worker).toContain("code_map");
    expect(worker).toContain("find_files");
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
