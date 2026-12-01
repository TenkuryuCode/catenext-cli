import { describe, expect, it } from "vitest";
import {
  BRIEF_LIMITS,
  briefText,
  CodeMapInputSchema,
  CodeMapOutputSchema,
  FindFilesInputSchema,
  FindFilesOutputSchema,
  findScopeFileOverlaps,
  GraphImpactInputSchema,
  GraphNeighborsInputSchema,
  SessionBriefOutput,
  SymbolSearchInputSchema,
} from "../index.js";

describe("findScopeFileOverlaps", () => {
  const caseTasks = [
    { id: "t1", scope_files: ["Src\\Api\\Route.ts", "SRC/Shared/"] },
    { id: "t2", scope_files: ["src/api/route.ts", "src/shared/util.ts"] },
  ];

  it("case-folds comparison on win32 while emitting the original-case path", () => {
    expect(findScopeFileOverlaps(caseTasks, { caseInsensitive: true })).toEqual([
      { path: "Src/Api/Route.ts", task_ids: ["t1", "t2"] },
      { path: "src/shared/util.ts", task_ids: ["t1", "t2"] },
    ]);
    expect(
      findScopeFileOverlaps(
        [
          { id: "t1", scope_files: ["SRC/**/*.TS"] },
          { id: "t2", scope_files: ["src/api/route.ts"] },
        ],
        { caseInsensitive: true },
      ),
    ).toEqual([{ path: "src/api/route.ts", task_ids: ["t1", "t2"] }]);
  });

  it("stays case-sensitive on POSIX (backslashes still normalized)", () => {
    expect(findScopeFileOverlaps(caseTasks, { caseInsensitive: false })).toEqual([]);
    expect(
      findScopeFileOverlaps(
        [
          { id: "t1", scope_files: ["src\\a.ts"] },
          { id: "t2", scope_files: ["src/a.ts"] },
        ],
        { caseInsensitive: false },
      ),
    ).toEqual([{ path: "src/a.ts", task_ids: ["t1", "t2"] }]);
  });

  it("defaults to the host platform when no option is given", () => {
    const platform = (globalThis as { process?: { platform?: string } }).process?.platform;
    const expectOverlap = platform === "win32";
    expect(findScopeFileOverlaps(caseTasks).length > 0).toBe(expectOverlap);
  });

  it("normalizes slashes, leading ./, and trailing slashes across file and directory scopes", () => {
    const overlaps = findScopeFileOverlaps([
      { id: "t1", scope_files: ["./src\\api\\route.ts", "src/shared/"] },
      { id: "t2", scope_files: ["src/api/route.ts", "./src/shared/util.ts"] },
    ]);

    expect(overlaps).toEqual([
      { path: "src/api/route.ts", task_ids: ["t1", "t2"] },
      { path: "src/shared/util.ts", task_ids: ["t1", "t2"] },
    ]);
  });

  it("matches glob-vs-file patterns including **, *, ?, and regex metacharacters", () => {
    const overlaps = findScopeFileOverlaps([
      { id: "t1", scope_files: ["src/**/*.ts", "apps/cli/v1+2/a?.ts"] },
      {
        id: "t2",
        scope_files: ["src/api/route.ts", "src/root.ts", "apps/cli/v1+2/ab.ts", "other/x.ts"],
      },
      { id: "t3", scope_files: ["src/nested/deep/file.tsx"] },
    ]);

    expect(overlaps).toEqual([
      { path: "apps/cli/v1+2/ab.ts", task_ids: ["t1", "t2"] },
      { path: "src/api/route.ts", task_ids: ["t1", "t2"] },
      { path: "src/root.ts", task_ids: ["t1", "t2"] },
    ]);
  });

  it("treats identical normalized globs as overlapping; glob-vs-glob compares literal prefixes (ADR C)", () => {
    expect(
      findScopeFileOverlaps([
        { id: "t1", scope_files: ["./src/**/*.ts"] },
        { id: "t2", scope_files: ["src/**/*.ts"] },
      ]),
    ).toEqual([{ path: "src/**/*.ts", task_ids: ["t1", "t2"] }]);

    expect(
      findScopeFileOverlaps([
        { id: "t1", scope_files: ["src/**/*.ts"] },
        { id: "t2", scope_files: ["src/api/*.ts"] },
      ]),
    ).toEqual([{ path: "src/api/*.ts", task_ids: ["t1", "t2"] }]);

    expect(
      findScopeFileOverlaps([
        { id: "t1", scope_files: ["src/**/*.ts"] },
        { id: "t2", scope_files: ["lib/*.ts"] },
      ]),
    ).toEqual([]);
  });

  it("compares null/unnamed target_repo against named repos, and skips mismatched named repos", () => {
    const overlaps = findScopeFileOverlaps([
      { id: "t-null", target_repo: null, scope_files: ["src/index.ts"] },
      { id: "t-api-1", target_repo: "api", scope_files: ["src/index.ts"] },
      { id: "t-api-2", target_repo: "api", scope_files: ["src/index.ts"] },
      { id: "t-web", target_repo: "web", scope_files: ["src/index.ts"] },
    ]);

    expect(overlaps).toEqual([
      { path: "src/index.ts", task_ids: ["t-null", "t-api-1", "t-api-2", "t-web"] },
    ]);

    expect(
      findScopeFileOverlaps([
        { id: "t-api", target_repo: "api", scope_files: ["src/index.ts"] },
        { id: "t-web", target_repo: "web", scope_files: ["src/index.ts"] },
      ]),
    ).toEqual([]);
  });

  it("skips direct dependencies while still flagging transitive pairs not directly linked", () => {
    const overlaps = findScopeFileOverlaps([
      { id: "a", scope_files: ["src/shared.ts"] },
      { id: "b", dependencies: ["a"], scope_files: ["src/shared.ts"] },
      { id: "c", dependencies: ["b"], scope_files: ["src/shared.ts"] },
    ]);

    expect(overlaps).toEqual([{ path: "src/shared.ts", task_ids: ["a", "c"] }]);
  });

  it("returns empty when fewer than two tasks have non-empty scope_files", () => {
    expect(findScopeFileOverlaps([{ id: "t1", scope_files: ["src/a.ts"] }])).toEqual([]);
    expect(
      findScopeFileOverlaps([
        { id: "t1", scope_files: ["src/a.ts"] },
        { id: "t2", scope_files: [] },
        { id: "t3" },
      ]),
    ).toEqual([]);
  });
});

describe("briefText", () => {
  it("collapses whitespace and preserves text within max length", () => {
    expect(briefText("  hello \n\t  world  ")).toBe("hello world");
    const exact = "x".repeat(BRIEF_LIMITS.line);
    expect(briefText(exact)).toBe(exact);
  });

  it("truncates text exceeding max length with an ellipsis", () => {
    expect(briefText("abcdef", 5)).toBe("abcd…");
    expect(briefText("abcdef", 1)).toBe("…");
    expect(briefText("a".repeat(BRIEF_LIMITS.line + 10))).toBe(
      `${"a".repeat(BRIEF_LIMITS.line - 1)}…`,
    );
  });
});

describe("SessionBriefOutput approval grouping", () => {
  it("accepts additive epic/handoff card fields and approvals_by_epic, and stays backward compatible", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const base = { lines: [], ready_count: 0, blocked_count: 0, draft_count: 0 };
    const card = {
      task_id: id,
      title: "t",
      status: "NEEDS_REVIEW" as const,
      summary: "s",
      epic_id: id,
      files_modified_count: 3,
      notes_excerpt: "short",
    };
    const parsed = SessionBriefOutput.parse({
      ...base,
      pending_approvals: [card],
      approvals_by_epic: [{ epic_id: id, epic_title: "E", draft: 1, needs_review: 1 }],
    });
    expect(parsed.approvals_by_epic?.[0]?.needs_review).toBe(1);
    expect(
      SessionBriefOutput.safeParse({
        ...base,
        pending_approvals: [{ ...card, notes_excerpt: "x".repeat(81) }],
      }).success,
    ).toBe(false);
    expect(SessionBriefOutput.parse(base).approvals_by_epic).toBeUndefined();
  });
});

describe("Fase 1 brief graph & discovery schemas", () => {
  it("exports upgraded graph_* and new code_map / find_files schemas from index", () => {
    expect(CodeMapInputSchema.parse({ query: "lease" }).max_bytes).toBe(4096);
    expect(
      CodeMapOutputSchema.parse({
        indexed: false,
        files: [],
        tests: [],
        truncated: false,
      }).indexed,
    ).toBe(false);
    expect(FindFilesInputSchema.parse({ ext: ".ts" }).limit).toBe(50);
    expect(
      FindFilesOutputSchema.parse({ indexed: true, files: [], truncated: false }).indexed,
    ).toBe(true);
    expect(GraphNeighborsInputSchema.parse({ path: "a.ts" }).direction).toBe("both");
    expect(SymbolSearchInputSchema.parse({ query: "foo" }).match).toBe("contains");
    expect(GraphImpactInputSchema.parse({ paths: ["a.ts"] }).paths).toEqual(["a.ts"]);
  });
});
