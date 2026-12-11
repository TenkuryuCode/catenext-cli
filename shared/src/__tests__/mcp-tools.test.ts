import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ApprovalCardOutcomeSchema,
  CLAIM_CONTEXT_PACK_MAX_BYTES,
  ClaimContextPackSchema,
  ClaimTaskInput,
  ClaimTaskInputSchema,
  ClaimTaskOutput,
  CodeMapInputSchema,
  CodeMapOutputSchema,
  CompleteHandoffInput,
  CreateTasksInput,
  EpicRunInput,
  EpicRunOutput,
  FindFilesInputSchema,
  FindFilesOutputSchema,
  findCycle,
  GetProjectBoardInput,
  GetProjectBoardOutput,
  GetProjectContextInput,
  GetProjectContextOutput,
  GetReadyTasksInput,
  GraphImpactInput,
  GraphImpactInputSchema,
  GraphImpactOutput,
  GraphNeighborsInput,
  GraphNeighborsInputSchema,
  GraphNeighborsOutput,
  GraphSummaryInput,
  ManageTaskAgentInput,
  ManageTaskInput,
  MCP_TOOL_NAMES,
  MCP_TOOLS,
  PersonaDisplayNameSchema,
  PersonaModelNameSchema,
  PlannedTaskSchema,
  SearchContextInput,
  SessionBriefOutput,
  SYMBOL_REFERENCES_MAX_BYTES,
  SymbolReferencesInputSchema,
  SymbolReferencesOutputSchema,
  SymbolSearchInput,
  SymbolSearchInputSchema,
  SymbolSearchOutput,
  UpsertPersonaInput,
  WorktreeStatusInput,
  WorktreeStatusOutput,
} from "../index.js";

const EPIC = "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f";
const EXISTING = "0e1d2c3b-4a59-4687-9a5b-4c3d2e1f0a9b";

describe("registry tool MCP", () => {
  it("mengekspos tool yang didaftarkan server", () => {
    expect([...MCP_TOOL_NAMES].sort()).toEqual(
      [
        "archive_document",
        "cancel_task",
        "claim_task",
        "code_map",
        "complete_handoff",
        "create_epic",
        "create_tasks",
        "epic_run",
        "find_files",
        "get_document",
        "get_project_board",
        "get_project_context",
        "get_ready_tasks",
        "graph_impact",
        "graph_neighbors",
        "graph_summary",
        "interview_setup",
        "list_epics",
        "list_personas",
        "remove_persona",
        "load_skill",
        "manage_roots",
        "manage_task",
        "read_symbol",
        "report_blocker",
        "release_task",
        "request_approval",
        "restore_document",
        "review_pull_request",
        "save_document",
        "save_repo_skill",
        "search_context",
        "session_brief",
        "set_dependencies",
        "symbol_references",
        "symbol_search",
        "update_task",
        "update_epic",
        "upsert_persona",
        "worktree_status",
      ].sort(),
    );
  });

  it("upsert_persona tidak menerima project_id dari agen (selalu proyek dari config)", () => {
    const parsed = UpsertPersonaInput.parse({
      alias: "bambang",
      role: "backend",
      project_id: "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    } as never);
    expect(parsed).toEqual({ alias: "bambang", role: "backend" });
  });

  it("get_ready_tasks memberi limit default dan tidak menerima repo_name dari agen", () => {
    expect(GetReadyTasksInput.parse({})).toEqual({ limit: 10 });
    const parsed = GetReadyTasksInput.parse({ repo_name: "frontend" } as never);
    expect(parsed).not.toHaveProperty("repo_name");
  });

  it("complete_handoff menerima commit lokal dengan atau tanpa pull_request", () => {
    const task_id = EXISTING;
    const lease_id = "3c9f1e2d-8a7b-4c6d-9e5f-1a2b3c4d5e6f";
    const base = {
      task_id,
      lease_id,
      handoff_summary: {
        files_modified: ["apps/api/src/x.ts"],
        key_decisions: ["Keputusan singkat"],
        verification_command: "pnpm test: 12 passed, 0 failed",
        notes_for_next_agent: "Siap review.",
        git_branch: "feat/x",
        last_commit_hash: "a".repeat(40),
      },
    };
    expect(CompleteHandoffInput.safeParse(base).success).toBe(true);
    expect(CompleteHandoffInput.safeParse({ ...base, lease_id: undefined }).success).toBe(false);
    for (const verification_command of [null, "", "pnpm test", "lulus", "ok"]) {
      const res = CompleteHandoffInput.safeParse({
        ...base,
        handoff_summary: { ...base.handoff_summary, verification_command },
      });
      expect(res.success, String(verification_command)).toBe(false);
    }
    for (const verification_command of [
      "pnpm --filter catenext test: Tests 42 passed (42)",
      "vitest run: 3 failed | 40 passed",
      "pytest -q: 17 passed, 1 skipped",
      "go test ./...: lulus=8 gagal=0",
    ]) {
      const res = CompleteHandoffInput.safeParse({
        ...base,
        handoff_summary: { ...base.handoff_summary, verification_command },
      });
      expect(res.success, verification_command).toBe(true);
    }
    expect(
      CompleteHandoffInput.safeParse({
        ...base,
        handoff_summary: {
          ...base.handoff_summary,
          pull_request: {
            url: "https://github.com/org/repo/pull/1",
            base_branch: "main",
            head_sha: "a".repeat(40),
          },
        },
      }).success,
    ).toBe(true);
  });

  it("manage_task: revisi butuh feedback, assign butuh persona atau role", () => {
    const task_id = EXISTING;
    expect(ManageTaskInput.safeParse({ action: "request_revision", task_id }).success).toBe(false);
    expect(
      ManageTaskInput.safeParse({ action: "request_revision", task_id, feedback: "Perbaiki tes" })
        .success,
    ).toBe(true);
    expect(ManageTaskInput.safeParse({ action: "assign", task_id }).success).toBe(false);
    expect(
      ManageTaskInput.safeParse({ action: "assign", task_id, agent_alias: null }).success,
    ).toBe(true);
    const missingExp = ManageTaskInput.safeParse({ action: "force_release", task_id });
    expect(missingExp.success).toBe(false);
    if (!missingExp.success) {
      expect(missingExp.error.issues[0]?.message).toContain(
        "force_release butuh expected_lease_expires_at",
      );
    }
    expect(ManageTaskAgentInput.safeParse({ action: "force_release", task_id }).success).toBe(
      false,
    );
    const expected_lease_expires_at = "2026-12-05T07:30:00.000Z";
    expect(
      ManageTaskInput.safeParse({
        action: "force_release",
        task_id,
        expected_lease_expires_at,
      }).success,
    ).toBe(true);
    expect(
      ManageTaskAgentInput.safeParse({
        action: "force_release",
        task_id,
        expected_lease_expires_at,
      }).success,
    ).toBe(true);
  });

  it("search_context defaults to document/skill/task/epic_summary and allows code source", () => {
    expect(SearchContextInput.parse({ query: "auth" }).sources).toEqual([
      "document",
      "skill",
      "task",
      "epic_summary",
    ]);
    expect(
      SearchContextInput.parse({
        query: "auth",
        sources: ["document", "skill", "task", "code", "epic_summary"],
      }).sources,
    ).toEqual(["document", "skill", "task", "code", "epic_summary"]);
  });

  it("graph_summary applies defaults and enforces depth (1..5), max_hubs, and include_tests", () => {
    expect(GraphSummaryInput.parse({})).toEqual({
      depth: 2,
      max_hubs: 12,
      include_mermaid: true,
      include_tests: false,
    });
    expect(GraphSummaryInput.safeParse({ depth: 0 }).success).toBe(false);
    expect(GraphSummaryInput.safeParse({ depth: 5 }).success).toBe(true);
    expect(GraphSummaryInput.safeParse({ depth: 6 }).success).toBe(false);
    expect(GraphSummaryInput.safeParse({ max_hubs: 0 }).success).toBe(false);
    expect(GraphSummaryInput.safeParse({ max_hubs: 31 }).success).toBe(false);
    expect(GraphSummaryInput.parse({ include_tests: true }).include_tests).toBe(true);
    expect(GraphSummaryInput.parse({ prefix: "apps/cli/src" }).prefix).toBe("apps/cli/src");
    expect(GraphSummaryInput.safeParse({ prefix: "" }).success).toBe(false);
    expect(GraphSummaryInput.safeParse({ prefix: "a".repeat(301) }).success).toBe(false);
  });

  it("graph_neighbors supports single path, batched paths (1..5), direction, include_symbols, and files output", () => {
    expect(GraphNeighborsInput.parse({ path: "src/a.ts" })).toEqual({
      path: "src/a.ts",
      direction: "both",
      depth: 1,
      limit: 20,
    });
    expect(GraphNeighborsInputSchema).toBe(GraphNeighborsInput);
    expect(
      GraphNeighborsInput.parse({
        paths: ["src/a.ts", "src/b.ts"],
        direction: "in",
        include_symbols: true,
        depth: 2,
        limit: 10,
      }),
    ).toEqual({
      paths: ["src/a.ts", "src/b.ts"],
      direction: "in",
      include_symbols: true,
      depth: 2,
      limit: 10,
    });
    expect(GraphNeighborsInput.safeParse({ path: "src/a.ts", direction: "sideways" }).success).toBe(
      false,
    );
    expect(GraphNeighborsInput.safeParse({}).success).toBe(false);
    expect(GraphNeighborsInput.safeParse({ paths: [] }).success).toBe(false);
    expect(
      GraphNeighborsInput.safeParse({
        paths: ["1.ts", "2.ts", "3.ts", "4.ts", "5.ts", "6.ts"],
      }).success,
    ).toBe(false);
    expect(GraphNeighborsInput.safeParse({ path: "src/a.ts", paths: ["src/b.ts"] }).success).toBe(
      false,
    );
    expect(
      GraphNeighborsInput.safeParse({ path: "src/a.ts", paths: ["src/a.ts", "src/b.ts"] }).success,
    ).toBe(true);

    expect(
      GraphNeighborsOutput.parse({
        edges: [],
        files: [
          {
            path: "src/a.ts",
            edges: [{ kind: "imports", from: "src/a.ts", to: "src/b.ts" }],
            symbols: ["Alpha"],
            in_count: 2,
            out_count: 1,
          },
        ],
      }),
    ).toMatchObject({
      files: [{ path: "src/a.ts", symbols: ["Alpha"], in_count: 2, out_count: 1 }],
    });
  });

  it("symbol_search supports kind, path_prefix, and match mode with contains default", () => {
    expect(SymbolSearchInputSchema).toBe(SymbolSearchInput);
    expect(SymbolSearchInput.parse({ query: "User" })).toEqual({
      query: "User",
      limit: 20,
      match: "contains",
    });
    expect(
      SymbolSearchInput.parse({
        query: "load",
        kind: "function",
        path_prefix: "packages/shared",
        match: "prefix",
        limit: 10,
      }),
    ).toEqual({
      query: "load",
      kind: "function",
      path_prefix: "packages/shared",
      match: "prefix",
      limit: 10,
    });
    expect(SymbolSearchInput.safeParse({ query: "User", match: "regex" }).success).toBe(false);
  });

  it("graph_impact validates path or paths (1..5), input bounds, and output freshness hints", () => {
    expect(GraphImpactInputSchema).toBe(GraphImpactInput);
    expect(GraphImpactInput.parse({ path: "src/db.ts" })).toEqual({
      path: "src/db.ts",
      depth: 2,
      limit: 20,
      include_tests: false,
    });
    expect(GraphImpactInput.parse({ paths: ["src/db.ts", "src/api.ts"] })).toEqual({
      paths: ["src/db.ts", "src/api.ts"],
      depth: 2,
      limit: 20,
      include_tests: false,
    });
    expect(GraphImpactInput.safeParse({}).success).toBe(false);
    expect(GraphImpactInput.safeParse({ paths: [] }).success).toBe(false);
    expect(
      GraphImpactInput.safeParse({ paths: ["1.ts", "2.ts", "3.ts", "4.ts", "5.ts", "6.ts"] })
        .success,
    ).toBe(false);
    expect(GraphImpactInput.safeParse({ path: "" }).success).toBe(false);
    expect(GraphImpactInput.safeParse({ path: "src/a.ts", depth: 0 }).success).toBe(false);
    expect(GraphImpactInput.safeParse({ path: "src/a.ts", depth: 3 }).success).toBe(true);
    expect(GraphImpactInput.safeParse({ path: "src/a.ts", depth: 4 }).success).toBe(false);
    expect(GraphImpactInput.safeParse({ path: "src/a.ts", limit: 41 }).success).toBe(false);

    expect(
      GraphImpactOutput.parse({
        target: "src/db.ts",
        indexed: true,
        stale: true,
        stale_reason: "modified_files",
        total_affected: 2,
        truncated: false,
        impacted: [
          { path: "src/service.ts", distance: 1, kind: "direct", symbols_count: 3 },
          {
            path: "src/routes.ts",
            distance: 2,
            kind: "transitive",
            via: "src/service.ts",
            symbols_count: 2,
          },
        ],
      }),
    ).toMatchObject({ stale: true, total_affected: 2 });

    expect(
      GraphNeighborsOutput.parse({ path: "src/a.ts", edges: [], stale: true, stale_reason: "x" }),
    ).toMatchObject({ stale: true });
    expect(
      SymbolSearchOutput.parse({ hits: [], stale: true, stale_reason: "not_indexed" }),
    ).toMatchObject({ stale: true });
  });

  it("claim_task menerima worktree tanpa atau dengan worktree_path dan base_branch", () => {
    const session_id = "3c9f1e2d-8a7b-4c6d-9e5f-1a2b3c4d5e6f";
    expect(
      ClaimTaskInput.safeParse({
        task_id: EXISTING,
        worktree: { session_id, branch: "feat/e1" },
      }).success,
    ).toBe(true);
    expect(
      ClaimTaskInput.parse({
        task_id: EXISTING,
        worktree: {
          session_id,
          branch: "feat/e1",
          worktree_path: "/tmp/worktrees/e1",
          base_branch: "main",
        },
      }),
    ).toEqual({
      task_id: EXISTING,
      worktree: {
        session_id,
        branch: "feat/e1",
        worktree_path: "/tmp/worktrees/e1",
        base_branch: "main",
      },
    });
    expect(
      ClaimTaskInput.safeParse({
        task_id: EXISTING,
        worktree: { session_id, branch: "feat/e1", worktree_path: "" },
      }).success,
    ).toBe(false);
    expect(
      ClaimTaskInput.safeParse({
        task_id: EXISTING,
        worktree: { session_id, branch: "feat/e1", base_branch: "HEAD" },
      }).success,
    ).toBe(false);

    expect(
      ClaimTaskInput.parse({
        task_id: EXISTING,
        include_context: true,
      }),
    ).toEqual({
      task_id: EXISTING,
      include_context: true,
    });

    expect(CLAIM_CONTEXT_PACK_MAX_BYTES).toBe(6144);
    expect(ClaimTaskInputSchema).toBe(ClaimTaskInput);
    const out = ClaimTaskOutput.parse({
      task: {
        id: EXISTING,
        title: "Scoped task",
        prompt_instruction: "Do work",
        status: "IN_PROGRESS",
        revision_count: 0,
        scope_files: [" packages/shared/src/task.ts "],
        verify_command: " pnpm test ",
        doc_refs: [" blueprint "],
      },
      lease_id: session_id,
      lease_expires_at: "2026-11-27T12:00:00.000Z",
      dependencies: [],
      context_pack: {
        epic_summary: "Zero-waste delegation",
        sync_board_excerpt: "DECISIONS: Wave 1",
        skills_hint: ["be-node"],
        doc_hints: [
          {
            slug: "architecture",
            title: "Architecture",
            kind: "architecture",
            excerpt: "Layer rules",
          },
        ],
        graph_slice: [
          {
            path: "packages/shared/src/task.ts",
            edges: [{ kind: "imports", from: "a.ts", to: "b.ts" }],
            symbols: ["TaskSchema"],
            symbol_locations: [{ name: "TaskSchema", line: 12 }],
            in_count: 3,
            out_count: 1,
            impact_count: 5,
          },
        ],
      },
    });
    expect(out.task.scope_files).toEqual(["packages/shared/src/task.ts"]);
    expect(out.task.verify_command).toBe("pnpm test");
    expect(out.task.doc_refs).toEqual(["blueprint"]);
    expect(out.context_pack?.skills_hint).toEqual(["be-node"]);
    expect(out.context_pack?.doc_hints?.[0]?.slug).toBe("architecture");
    expect(out.context_pack?.graph_slice?.[0]?.impact_count).toBe(5);
    expect(out.context_pack?.graph_slice?.[0]?.symbol_locations).toEqual([
      { name: "TaskSchema", line: 12 },
    ]);
  });

  it("code_map and find_files schemas stay flat, bounded, and within tools/list budgets", () => {
    expect(CodeMapInputSchema.parse({})).toEqual({
      direction: "both",
      depth: 1,
      max_bytes: 4096,
    });
    expect(
      CodeMapInputSchema.parse({
        query: " auth ",
        paths: ["src/a.ts"],
        symbols: ["login"],
        include: ["symbols", "edges", "impact", "tests", "docs", "code_hits"],
        direction: "out",
        depth: 2,
        max_bytes: 6144,
      }),
    ).toEqual({
      query: "auth",
      paths: ["src/a.ts"],
      symbols: ["login"],
      include: ["symbols", "edges", "impact", "tests", "docs", "code_hits"],
      direction: "out",
      depth: 2,
      max_bytes: 6144,
    });
    expect(CodeMapInputSchema.safeParse({ max_bytes: 6145 }).success).toBe(false);
    expect(CodeMapInputSchema.safeParse({ depth: 3 }).success).toBe(false);
    expect(CodeMapInputSchema.safeParse({ paths: ["1", "2", "3", "4", "5", "6"] }).success).toBe(
      false,
    );
    expect(CodeMapInputSchema.safeParse({ symbols: ["1", "2", "3", "4", "5", "6"] }).success).toBe(
      false,
    );

    expect(
      CodeMapOutputSchema.parse({
        indexed: true,
        stale: true,
        stale_reason: "modified_files",
        stale_files: ["src/a.ts"],
        files: [
          {
            path: "src/a.ts",
            symbols: [{ name: "login", kind: "function", line: 10 }],
            imports: ["src/db.ts"],
            imported_by: ["src/routes.ts"],
            impact_count: 2,
          },
        ],
        tests: ["src/a.test.ts"],
        hits: [
          {
            source: "document",
            ref: "architecture",
            title: "Architecture",
            snippet: "Auth flow",
            score: 0.9,
          },
        ],
        truncated: false,
      }),
    ).toMatchObject({ indexed: true, truncated: false });

    expect(FindFilesInputSchema.parse({})).toEqual({ limit: 50 });
    expect(
      FindFilesInputSchema.parse({
        prefix: "packages/shared",
        pattern: "*.ts",
        ext: ".ts",
        limit: 100,
      }),
    ).toEqual({
      prefix: "packages/shared",
      pattern: "*.ts",
      ext: ".ts",
      limit: 100,
    });
    expect(FindFilesInputSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(
      FindFilesOutputSchema.parse({
        indexed: true,
        files: [{ path: "src/a.ts", symbol_count: 4, is_test: false }],
        truncated: false,
      }),
    ).toMatchObject({ indexed: true, truncated: false });
  });

  it("symbol_references normalizes input and bounds query scope", () => {
    expect(SymbolReferencesInputSchema.parse({ symbol: " loadUser " })).toEqual({
      symbol: "loadUser",
      limit: 20,
      include_imports: true,
    });
    expect(
      SymbolReferencesInputSchema.parse({
        symbol: "loadUser",
        file_path: "src/repo.ts",
        limit: 50,
        include_imports: false,
      }),
    ).toEqual({
      symbol: "loadUser",
      file_path: "src/repo.ts",
      limit: 50,
      include_imports: false,
    });
    for (const invalid of [
      {},
      { symbol: " " },
      { symbol: "x".repeat(121) },
      { symbol: "x", file_path: " " },
      { symbol: "x", file_path: "x".repeat(501) },
      { symbol: "x", limit: 0 },
      { symbol: "x", limit: 1.5 },
      { symbol: "x", limit: 51 },
      { symbol: "x", include_imports: "false" },
    ]) {
      expect(SymbolReferencesInputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("symbol_references bounds response rows and validates kinds and locations", () => {
    expect(
      SymbolReferencesOutputSchema.parse({
        symbol: "loadUser",
        indexed: true,
        definitions: [{ name: "loadUser", kind: "function", path: "src/repo.ts", line: 1 }],
        references: [
          {
            path: "src/route.ts",
            kind: "imports_symbol",
            line: 1,
            target: "src/repo.ts",
          },
          {
            path: "src/route.ts",
            kind: "references",
            from_symbol: "handler",
            line: 4,
            target: "src/repo.ts",
          },
        ],
        total: 2,
        truncated: false,
      }),
    ).toMatchObject({ indexed: true, total: 2 });
    const definition = { name: "x", kind: "function", path: "b.ts" };
    const reference = { path: "a.ts", kind: "references", target: "b.ts" };
    const output = {
      symbol: "x",
      indexed: true,
      definitions: Array.from({ length: 10 }, () => definition),
      references: Array.from({ length: 50 }, () => reference),
      total: 60,
      truncated: true,
    };
    expect(SymbolReferencesOutputSchema.parse(output)).toEqual(output);
    for (const invalid of [
      { definitions: [...output.definitions, definition] },
      { references: [...output.references, reference] },
      { definitions: [{ ...definition, line: 0 }] },
      { references: [{ ...reference, line: 1.5 }] },
      { references: [{ ...reference, kind: "calls" }] },
      { total: -1 },
    ]) {
      expect(SymbolReferencesOutputSchema.safeParse({ ...output, ...invalid }).success).toBe(false);
    }
  });

  it("graph tool inputs stay flat and within tools/list budgets", () => {
    expect(MCP_TOOLS.symbol_references.input).toBe(SymbolReferencesInputSchema);
    expect(MCP_TOOLS.symbol_references.output).toBe(SymbolReferencesOutputSchema);
    expect(MCP_TOOLS.symbol_references.description.split(/\s+/).length).toBeLessThanOrEqual(12);
    expect(SYMBOL_REFERENCES_MAX_BYTES).toBe(6144);
    for (const name of [
      "code_map",
      "find_files",
      "graph_neighbors",
      "symbol_search",
      "symbol_references",
      "graph_impact",
    ] as const) {
      expect(MCP_TOOLS[name].description.length).toBeLessThanOrEqual(120);
      const jsonSchema = z.toJSONSchema(MCP_TOOLS[name].input, { target: "draft-7", io: "input" });
      expect(jsonSchema).toMatchObject({ type: "object" });
      expect(jsonSchema).not.toHaveProperty("anyOf");
      expect(jsonSchema).not.toHaveProperty("oneOf");
      expect(JSON.stringify(jsonSchema).length).toBeLessThan(1200);
    }
  });

  it("validates start lines and location count in claim only", () => {
    const legacyFile = { path: "src/a.ts", edges: [], symbols: ["run"] };
    const parseClaim = (symbol_locations: unknown) =>
      ClaimContextPackSchema.safeParse({ graph_slice: [{ ...legacyFile, symbol_locations }] });
    const location = { name: "run", line: 1 };
    expect(parseClaim([location]).success).toBe(true);
    expect(parseClaim(Array(4).fill(location)).success).toBe(false);
    for (const line of [undefined, null, 0, -1, 1.5]) {
      expect(parseClaim([{ ...location, line }]).success).toBe(false);
    }
    expect(
      GraphNeighborsOutput.parse({
        edges: [],
        files: [{ ...legacyFile, symbol_locations: [location] }],
      }),
    ).toEqual({ edges: [], files: [legacyFile] });
  });

  it("PlannedTaskSchema validates optional scope_files, verify_command, and doc_refs", () => {
    const valid = PlannedTaskSchema.parse({
      ref: "t1",
      title: "Contracts",
      prompt_instruction: "Extend Zod",
      scope_files: [" packages/shared/src/task.ts "],
      verify_command: " pnpm test ",
      doc_refs: [" sync-board "],
    });
    expect(valid.scope_files).toEqual(["packages/shared/src/task.ts"]);
    expect(valid.verify_command).toBe("pnpm test");
    expect(valid.doc_refs).toEqual(["sync-board"]);

    expect(
      PlannedTaskSchema.safeParse({
        ref: "t1",
        title: "Bad",
        prompt_instruction: "Too many files",
        scope_files: Array.from({ length: 21 }, (_, i) => `f${i}.ts`),
      }).success,
    ).toBe(false);
    expect(
      PlannedTaskSchema.safeParse({
        ref: "t1",
        title: "Bad",
        prompt_instruction: "Too many doc_refs",
        doc_refs: Array.from({ length: 11 }, (_, i) => `doc-${i}`),
      }).success,
    ).toBe(false);
    expect(
      PlannedTaskSchema.safeParse({
        ref: "t1",
        title: "Bad",
        prompt_instruction: "Empty verify",
        verify_command: "   ",
      }).success,
    ).toBe(false);
  });
});

describe("create_tasks", () => {
  const task = (ref: string, depends_on: string[] = []) => ({
    ref,
    title: `Task ${ref}`,
    prompt_instruction: "Kerjakan.",
    depends_on,
  });

  it("menerima DAG dengan ref lokal dan UUID task yang sudah ada", () => {
    const r = CreateTasksInput.safeParse({
      epic_id: EPIC,
      tasks: [task("db"), task("api", ["db", EXISTING]), task("ui", ["api"])],
    });
    expect(r.success).toBe(true);
  });

  it("menolak ref duplikat, dependensi tak dikenal, dan self-dependency", () => {
    expect(
      CreateTasksInput.safeParse({ epic_id: EPIC, tasks: [task("a"), task("a")] }).success,
    ).toBe(false);
    expect(
      CreateTasksInput.safeParse({ epic_id: EPIC, tasks: [task("a", ["ghost"])] }).success,
    ).toBe(false);
    expect(CreateTasksInput.safeParse({ epic_id: EPIC, tasks: [task("a", ["a"])] }).success).toBe(
      false,
    );
  });

  it("menolak dependensi melingkar", () => {
    const r = CreateTasksInput.safeParse({
      epic_id: EPIC,
      tasks: [task("a", ["c"]), task("b", ["a"]), task("c", ["b"])],
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("melingkar");
  });
});

describe("findCycle", () => {
  it("mengembalikan null untuk DAG dan jalur untuk siklus", () => {
    expect(findCycle([{ task: "b", dependsOn: "a" }])).toBeNull();
    expect(
      findCycle([
        { task: "a", dependsOn: "b" },
        { task: "b", dependsOn: "a" },
      ]),
    ).toEqual(["a", "b", "a"]);
  });
});

describe("worktree_status, epic_run, dan get_project_board filtering", () => {
  const SNAPSHOT = "a".repeat(64);

  it("memvalidasi WorktreeStatusInput dan WorktreeStatusOutput", () => {
    expect(WorktreeStatusInput.safeParse({}).success).toBe(true);
    expect(
      WorktreeStatusOutput.safeParse({
        worktrees: [
          {
            path: "/tmp/wt",
            branch: "feat/x",
            head: "abc1234",
            prunable: false,
            dirty_count: 1,
            modified_files: ["src/index.ts"],
            ahead_count: 2,
            ahead_files: ["src/index.ts"],
            lease: { task_id: EXISTING, persona: "be" },
          },
        ],
        overlaps: [{ file: "src/index.ts", worktrees: ["/tmp/wt"] }],
      }).success,
    ).toBe(true);
  });

  it("memvalidasi aksi epic_run preview|start|resume|pause|close", () => {
    expect(
      EpicRunInput.safeParse({
        epic_id: EPIC,
        action: "preview",
        base: "main",
        check: "pnpm test",
      }).success,
    ).toBe(true);
    expect(
      EpicRunInput.safeParse({
        epic_id: EPIC,
        action: "preview",
      }).success,
    ).toBe(false);

    expect(
      EpicRunInput.safeParse({
        epic_id: EPIC,
        action: "start",
        base: "main",
        check: "pnpm test",
        snapshot: SNAPSHOT,
      }).success,
    ).toBe(true);
    expect(
      EpicRunInput.safeParse({
        epic_id: EPIC,
        action: "start",
        base: "main",
        check: "pnpm test",
      }).success,
    ).toBe(false);

    expect(EpicRunInput.safeParse({ epic_id: EPIC, action: "resume" }).success).toBe(true);
    expect(EpicRunInput.safeParse({ epic_id: EPIC, action: "close" }).success).toBe(true);
    expect(
      EpicRunInput.safeParse({ epic_id: EPIC, action: "pause", reason: "waiting on schema" })
        .success,
    ).toBe(true);
    expect(EpicRunInput.safeParse({ epic_id: EPIC, action: "pause" }).success).toBe(false);
    expect(EpicRunInput.safeParse({ epic_id: EPIC, action: "review" }).success).toBe(false);

    expect(
      EpicRunOutput.safeParse({
        snapshot: SNAPSHOT,
        integration_branch: `catenext/run/${EPIC}/integration`,
        status: "RUNNING",
        eligible: [EXISTING],
      }).success,
    ).toBe(true);
  });

  it("memvalidasi filtering get_project_board (epic_id, status, limit, compact)", () => {
    const parsed = GetProjectBoardInput.parse({
      epic_id: EPIC,
      status: ["TODO", "IN_PROGRESS"],
      limit: 25,
      compact: true,
    });
    expect(parsed.epic_id).toBe(EPIC);
    expect(parsed.status).toEqual(["TODO", "IN_PROGRESS"]);
    expect(parsed.limit).toBe(25);
    expect(parsed.compact).toBe(true);
  });
});

describe("PersonaModelNameSchema", () => {
  it.each([
    "inherit",
    "claude-3-7-sonnet",
    "openai/gpt-4o",
    "gemini-2.5-pro",
    "flash_lite",
    "anthropic/claude-3.5-sonnet:beta",
    "model@v1",
  ])("accepts valid model ID %s", (model) => {
    expect(PersonaModelNameSchema.safeParse(model).success).toBe(true);
  });

  it.each([
    "",
    " claude-3-7-sonnet",
    "claude-3-7-sonnet ",
    "claude\nsonnet",
    "claude\rsonnet",
    "claude-3-7-sonnet\n",
    "claude\x00sonnet",
    "claude\tsonnet",
    "claude sonnet",
    "claude: sonnet",
    "claude # comment",
    '"claude"',
    "'claude'",
    "{evil: true}",
    "[a, b]",
    "-leading-dash",
    ":leading-colon",
    "claude\r\nsonnet",
    "claude\u001b[31m",
    "claude\u007fsonnet",
    "#comment",
    "---",
    "> folded",
    "| literal",
    "*alias",
    "&anchor",
    "!tag",
    "back\\slash",
  ])("rejects unsafe or malformed model ID %j", (model) => {
    expect(PersonaModelNameSchema.safeParse(model).success).toBe(false);
    expect(
      UpsertPersonaInput.safeParse({
        alias: "be",
        role: "backend",
        platform_models: { cursor: model === "" ? "bad\nmodel" : model },
      }).success,
    ).toBe(false);
  });
});

describe("PersonaDisplayNameSchema", () => {
  it.each(["Ada", "Back End", "Dr. O'Neil", "a-b", "X1", "a".repeat(40)])("accepts %j", (name) => {
    expect(PersonaDisplayNameSchema.safeParse(name).success).toBe(true);
    expect(
      UpsertPersonaInput.safeParse({
        alias: "be",
        role: "backend",
        platform_display_names: { "claude-code": name },
      }).success,
    ).toBe(true);
  });

  it("accepts empty string only on upsert input (clears)", () => {
    expect(PersonaDisplayNameSchema.safeParse("").success).toBe(false);
    expect(
      UpsertPersonaInput.safeParse({
        alias: "be",
        role: "backend",
        platform_display_names: { cursor: "" },
      }).success,
    ).toBe(true);
  });

  it.each([
    "a".repeat(41),
    " lead",
    "trail ",
    "-dash",
    "line\nbreak",
    "tab\tchar",
    "nul\u0000",
    "colon: yes",
    'quo"te',
    "#hash",
    "a/b",
    "emoji😀",
    "Ünï",
  ])("rejects %j", (name) => {
    expect(PersonaDisplayNameSchema.safeParse(name).success).toBe(false);
    expect(
      UpsertPersonaInput.safeParse({
        alias: "be",
        role: "backend",
        platform_display_names: { cursor: name },
      }).success,
    ).toBe(false);
  });
});

describe("EpicRunOutput", () => {
  const SNAPSHOT = "b".repeat(64);
  const SHA = "a".repeat(40);
  const TASK_A = "11111111-1111-4111-8111-111111111111";
  const TASK_B = "22222222-2222-4222-8222-222222222222";
  const PLAN = {
    epic_id: EPIC,
    repo: "catenext",
    base: "main",
    base_sha: SHA,
    check: "pnpm test",
    tasks: [
      {
        id: TASK_A,
        title: "Task A",
        instruction: "Do A",
        dependencies: [],
        target: "catenext",
        persona: "be",
        role: "backend",
        position: 0,
        requires_approval: false,
        scope: ["packages/shared/src/a.ts"],
        verify: "pnpm test",
        docs: [],
        persona_definition: { role: "backend", rules: ["Write tests"], repos: [] },
      },
      {
        id: TASK_B,
        title: "Task B",
        instruction: "Do B",
        dependencies: [TASK_A],
        target: null,
        persona: "fe",
        role: "frontend",
        position: 1,
        requires_approval: false,
        scope: ["packages/shared/src/b.ts"],
        verify: "pnpm test",
        docs: [],
        persona_definition: { role: "frontend", rules: ["Write tests"], repos: ["catenext"] },
      },
    ],
  };

  it("validates preview and runView payloads and rejects unknown keys", () => {
    expect(
      EpicRunOutput.safeParse({
        plan: PLAN,
        snapshot: SNAPSHOT,
        integration_branch: `catenext/run/${EPIC}/integration`,
        max_worktrees: 2,
        max_revisions_per_task: 2,
      }).success,
    ).toBe(true);

    expect(
      EpicRunOutput.safeParse({
        plan: PLAN,
        snapshot: SNAPSHOT,
        authorized_at: "2026-11-28T14:00:00.000Z",
        status: "RUNNING",
        reviews: [],
        verification: [],
        integration_branch: `catenext/run/${EPIC}/integration`,
        host_mode: "stepped",
        unattended_supported: false,
        eligible: [TASK_A],
        tasks: [
          {
            id: TASK_A,
            status: "TODO",
            revision: 0,
            branch: `catenext/run/${EPIC}/${TASK_A}`,
            head: null,
          },
          {
            id: TASK_B,
            status: "TODO",
            revision: 0,
            branch: `catenext/run/${EPIC}/${TASK_B}`,
            head: SHA,
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      EpicRunOutput.safeParse({
        snapshot: SNAPSHOT,
        integration_branch: `catenext/run/${EPIC}/integration`,
        unexpected_field: "not-allowed",
      }).success,
    ).toBe(false);
  });

  it("validates compact board, context sections, and brief optional fields", () => {
    expect(GetProjectBoardInput.parse({ include_done_epics: true }).include_done_epics).toBe(true);
    expect(
      GetProjectBoardOutput.safeParse({
        epics: [{ id: EPIC, title: "E1", counts: { TODO: 1 } }],
        done_epic_count: 2,
        repos: [],
        personas: [],
        tasks: [{ id: EXISTING, title: "T1", epic_id: EPIC, status: "TODO" }],
        truncated: false,
      }).success,
    ).toBe(true);

    expect(
      GetProjectContextInput.parse({ compact: true, sections: ["project", "epic_summary"] }),
    ).toEqual({ compact: true, sections: ["project", "epic_summary"] });
    expect(
      GetProjectContextOutput.safeParse({
        epic_summary: "Short summary",
        recent_handoffs: [
          {
            task_id: EXISTING,
            title: "Prev",
            compact_handoff: {
              files_modified: ["a.ts"],
              key_decisions: ["k1"],
              notes_for_next_agent: "done",
            },
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      SessionBriefOutput.safeParse({
        lines: [],
        ready_count: 0,
        blocked_count: 0,
        draft_count: 1,
        pending_approvals: [
          {
            task_id: EXISTING,
            title: "Plan",
            status: "DRAFT",
            summary: "Review plan",
          },
        ],
        done_epics_unarchived_count: 3,
      }).success,
    ).toBe(true);
  });
});

describe("ApprovalCardOutcomeSchema response_ms", () => {
  const base = {
    task_id: "3c9f1e2d-8a7b-4c6d-9e5f-1a2b3c4d5e6f",
    action: "approve_plan" as const,
    status: "declined" as const,
  };

  it("accepts outcomes with and without response_ms", () => {
    expect(ApprovalCardOutcomeSchema.parse(base)).not.toHaveProperty("response_ms");
    expect(ApprovalCardOutcomeSchema.parse({ ...base, response_ms: 0 }).response_ms).toBe(0);
    expect(
      ApprovalCardOutcomeSchema.parse({
        ...base,
        status: "cancelled",
        response_ms: 42,
        message: "x",
      }).response_ms,
    ).toBe(42);
  });

  it("rejects negative or non-integer response_ms", () => {
    expect(ApprovalCardOutcomeSchema.safeParse({ ...base, response_ms: -1 }).success).toBe(false);
    expect(ApprovalCardOutcomeSchema.safeParse({ ...base, response_ms: 1.5 }).success).toBe(false);
  });
});

describe("save_document section contract", () => {
  const input = MCP_TOOLS.save_document.input;
  const base = { slug: "sync-board", section: "History", expected_version: 1 };
  it("accepts legacy whole-document input and explicit section variants", () => {
    expect(
      input.safeParse({ slug: "sync-board", title: "Sync Board", kind: "other", content: "Body" })
        .success,
    ).toBe(true);
    expect(input.safeParse({ ...base, op: "replace", content: "Body" }).success).toBe(true);
    expect(
      input.safeParse({ ...base, op: "append", content: "Body", auto_archive: true }).success,
    ).toBe(true);
    expect(input.safeParse({ ...base, op: "archive", summary: "Old history" }).success).toBe(true);
  });
  it.each([
    { ...base, op: "replace", content: "Body", expected_version: undefined },
    { ...base, op: "append", content: "Body", expected_version: 0 },
    { ...base, op: "append" },
    { ...base, op: "archive", content: "Body" },
    { ...base, op: "archive", summary: "multi\nline" },
    { ...base, op: "archive", auto_archive: true },
    { ...base, content: "Body" },
    { slug: "sync-board", content: "Body" },
  ])("rejects invalid or incomplete input %j", (args) => {
    expect(input.safeParse(args).success).toBe(false);
  });
});
