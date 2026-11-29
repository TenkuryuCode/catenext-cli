import { describe, expect, it } from "vitest";
import { findPlannedScopeOverlaps, findScopeFileOverlaps } from "../index.js";

type Planned = Parameters<typeof findPlannedScopeOverlaps>[0][number];

const t = (id: string, scope: string[], extra: Partial<Planned> = {}): Planned => ({
  id,
  status: "TODO",
  scope_files: scope,
  ...extra,
});

describe("findPlannedScopeOverlaps", () => {
  it("C1 same file across TODO tasks reports exact match", () => {
    expect(findPlannedScopeOverlaps([t("a", ["src/x.ts"]), t("b", ["src/x.ts"])])).toEqual([
      { path: "src/x.ts", task_ids: ["a", "b"], match: "exact" },
    ]);
  });

  it("prefix/dir overlap and no overlap", () => {
    expect(findPlannedScopeOverlaps([t("a", ["src/"]), t("b", ["src/x.ts"])])).toEqual([
      { path: "src/x.ts", task_ids: ["a", "b"], match: "prefix" },
    ]);
    expect(findPlannedScopeOverlaps([t("a", ["src/a.ts"]), t("b", ["lib/a.ts"])])).toEqual([]);
  });

  it("C2 direct and transitive dependency pairs are skipped", () => {
    const all = [
      t("a", ["f.ts"]),
      t("b", ["g.ts"], { dependencies: ["a"] }),
      t("c", ["f.ts"], { dependencies: ["b"] }),
    ];
    expect(findPlannedScopeOverlaps(all)).toEqual([]);
    expect(
      findPlannedScopeOverlaps([all[0] as Planned, all[2] as Planned], { allTasks: all }),
    ).toEqual([]);
    expect(findPlannedScopeOverlaps([all[0] as Planned, all[2] as Planned])).toHaveLength(1);
  });

  it("C3 glob rules: glob vs path, glob vs glob via literal prefix, most specific reported", () => {
    const f = (a: string, b: string) =>
      findScopeFileOverlaps(
        [
          { id: "a", scope_files: [a] },
          { id: "b", scope_files: [b] },
        ],
        { caseInsensitive: false, withMatch: true },
      );
    expect(f("src/**/*.ts", "src/a/b.ts")).toEqual([
      { path: "src/a/b.ts", task_ids: ["a", "b"], match: "glob" },
    ]);
    expect(f("src/**", "src/api/*.ts")).toEqual([
      { path: "src/api/*.ts", task_ids: ["a", "b"], match: "glob" },
    ]);
    expect(f("src/api/*.ts", "src/**")[0]?.path).toBe("src/api/*.ts");
    expect(f("src/*.ts", "lib/*.ts")).toEqual([]);
    expect(f("src/ab*/x.ts", "src/cd*/x.ts")).not.toEqual([]);
    expect(f("src/api/*.ts", "src/apix/*.ts")).toEqual([]);
  });

  it("C4 repo filter, C5 DRAFT excluded and REVISION_REQUESTED/IN_PROGRESS included", () => {
    expect(
      findPlannedScopeOverlaps(
        [t("a", ["x.ts"], { target_repo: "other" }), t("b", ["x.ts"], { target_repo: "me" })],
        { repo: "me" },
      ),
    ).toEqual([]);
    expect(
      findPlannedScopeOverlaps([t("a", ["x.ts"], { status: "DRAFT" }), t("b", ["x.ts"])]),
    ).toEqual([]);
    expect(
      findPlannedScopeOverlaps([
        t("a", ["x.ts"], { status: "REVISION_REQUESTED" }),
        t("b", ["x.ts"], { status: "IN_PROGRESS" }),
        t("c", ["x.ts"], { status: "DONE" }),
        t("d", ["x.ts"], { archived_at: "2026-01-01T00:00:00.000Z" }),
      ])[0]?.task_ids,
    ).toEqual(["b", "a"]);
  });

  it("C10 win32 case fold keeps original case", () => {
    expect(
      findPlannedScopeOverlaps([t("a", ["Src/X.ts"]), t("b", ["src/x.ts"])], {
        caseInsensitive: true,
      }),
    ).toEqual([{ path: "Src/X.ts", task_ids: ["a", "b"], match: "exact" }]);
    expect(
      findPlannedScopeOverlaps([t("a", ["Src/X.ts"]), t("b", ["src/x.ts"])], {
        caseInsensitive: false,
      }),
    ).toEqual([]);
  });

  it("C11 caps: 20 results and 50 candidates (IN_PROGRESS first)", () => {
    const many = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, "0")}.ts`);
    expect(findPlannedScopeOverlaps([t("a", many), t("b", many)])).toHaveLength(20);
    const crowd = Array.from({ length: 60 }, (_, i) => t(`t${i}`, ["same.ts"]));
    crowd.push(t("late", ["same.ts"], { status: "IN_PROGRESS" }));
    const ids = findPlannedScopeOverlaps(crowd)[0]?.task_ids ?? [];
    expect(ids).toHaveLength(50);
    expect(ids).toContain("late");
    expect(ids).not.toContain("t59");
  });

  it("existing findScopeFileOverlaps output has no match by default", () => {
    expect(
      findScopeFileOverlaps([
        { id: "a", scope_files: ["x"] },
        { id: "b", scope_files: ["x"] },
      ]),
    ).toEqual([{ path: "x", task_ids: ["a", "b"] }]);
  });
});
