import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { LocalTask } from "../core/state.js";
import { LocalService } from "../service/index.js";
import { formatWorktreeStatus, plannedOverlapsForTasks, readWorktreeStatus } from "./index.js";
import { createWorktreeTestHarness, git } from "./test-helpers.js";

const h = createWorktreeTestHarness();
beforeAll(() => h.setupAll());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

const task = (id: string, scope: string[], over: Partial<LocalTask> = {}): LocalTask =>
  ({
    id,
    status: "TODO",
    dependencies: [],
    target: null,
    scope_files: scope,
    ...over,
  }) as unknown as LocalTask;

const commit = (cwd: string, msg: string) =>
  git(
    cwd,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    msg,
  );

describe("plannedOverlapsForTasks", () => {
  it("returns overlaps with match and skips archived, DRAFT and other repos", () => {
    const out = plannedOverlapsForTasks(
      [
        task("a", ["src/x.ts"]),
        task("b", ["src/"]),
        task("c", ["src/x.ts"], { status: "DRAFT" }),
        task("d", ["src/x.ts"], { archived_at: "2026-01-01T00:00:00.000Z" }),
        task("e", ["src/x.ts"], { target: "other" }),
      ],
      "me",
    );
    expect(out).toEqual([{ path: "src/x.ts", task_ids: ["a", "b"], match: "prefix" }]);
  });
});

describe("readWorktreeStatus planned + merged", () => {
  it("C7 renders planned overlaps and omits the section when not requested", async () => {
    const { root } = await h.initGitRepo();
    const without = await readWorktreeStatus(root);
    expect(without.planned_overlaps).toBeUndefined();
    const planned = [{ path: "src/x.ts", task_ids: ["a", "b"], match: "exact" as const }];
    const result = await readWorktreeStatus(root, { plannedOverlaps: planned });
    expect(result.planned_overlaps).toEqual(planned);
    const text = formatWorktreeStatus(result);
    expect(text).toContain("PLANNED OVERLAP: src/x.ts [exact]");
    expect(text).not.toContain("\u001b[");
    const empty = formatWorktreeStatus(await readWorktreeStatus(root, { plannedOverlaps: [] }));
    expect(empty).toContain("No planned scope_files overlaps.");
  });

  // Lease base is a stale ref (like an un-fetched origin/main), so <base>...HEAD still lists
  // commits that are already merged into the local default branch.
  const staleLease = (wt: string, branch: string) => ({
    task_id: "t-1",
    persona: "dx",
    branch,
    baseBranch: "old-base",
    worktreePaths: [wt],
  });
  const advanceMain = async (root: string) => {
    await writeFile(join(root, "main-only.ts"), "export const m = 1;\n");
    git(root, "add", "main-only.ts");
    commit(root, "main moves on");
  };

  it("C8 branch merged into local default drops ahead files; unmerged still overlaps", async () => {
    const { dir, root } = await h.initGitRepo();
    const wt1 = join(dir, "wt-merged");
    const wt2 = join(dir, "wt-live");
    git(root, "branch", "old-base", "main");
    git(root, "worktree", "add", "-b", "feat/merged", "--", wt1, "main");
    git(root, "worktree", "add", "-b", "feat/live", "--", wt2, "main");
    await writeFile(join(wt1, "shared.ts"), "export const a = 11;\n");
    git(wt1, "add", "shared.ts");
    commit(wt1, "merged work");
    await writeFile(join(wt2, "shared.ts"), "export const a = 22;\n");
    git(wt2, "add", "shared.ts");
    commit(wt2, "live work");
    const leases = [staleLease(wt1, "feat/merged"), staleLease(wt2, "feat/live")];

    const before = await readWorktreeStatus(root, { leases });
    expect(before.overlaps).toHaveLength(1);
    expect(before.overlaps[0]?.file).toBe("shared.ts");

    git(root, "merge", "--ff-only", "feat/merged");
    await advanceMain(root);
    const after = await readWorktreeStatus(root, { leases });
    expect(after.worktrees.find((w) => w.path === wt1)).toMatchObject({
      merged: true,
      ahead_count: 0,
      ahead_files: [],
    });
    expect(after.worktrees.find((w) => w.path === wt2)).toMatchObject({ ahead_count: 1 });
    expect(after.worktrees.find((w) => w.path === wt2)?.merged).toBeUndefined();
    expect(after.worktrees.find((w) => w.path === root)?.merged).toBeUndefined();
    expect(after.overlaps).toEqual([]);
    expect(formatWorktreeStatus(after)).toContain("merged");
  });

  it("C9 merged branch with dirty files is still reported as overlap", async () => {
    const { dir, root } = await h.initGitRepo();
    const wt1 = join(dir, "wt-merged-dirty");
    const wt2 = join(dir, "wt-other");
    git(root, "branch", "old-base", "main");
    git(root, "worktree", "add", "-b", "feat/md", "--", wt1, "main");
    git(root, "worktree", "add", "-b", "feat/other", "--", wt2, "main");
    await writeFile(join(wt1, "new.ts"), "export const n = 1;\n");
    git(wt1, "add", "new.ts");
    commit(wt1, "md work");
    git(root, "merge", "--ff-only", "feat/md");
    await advanceMain(root);
    await writeFile(join(wt1, "shared.ts"), "export const a = 99;\n");
    await writeFile(join(wt2, "shared.ts"), "export const a = 98;\n");
    const result = await readWorktreeStatus(root, {
      leases: [staleLease(wt1, "feat/md"), staleLease(wt2, "feat/other")],
    });
    expect(result.worktrees.find((w) => w.path === wt1)).toMatchObject({
      merged: true,
      dirty_count: 1,
      ahead_count: 0,
    });
    expect(result.overlaps).toHaveLength(1);
    expect(result.overlaps[0]?.file).toBe("shared.ts");
  });

  it("fresh worktree with no commits is not flagged merged", async () => {
    const { dir, root } = await h.initGitRepo();
    const wt = join(dir, "wt-fresh");
    git(root, "worktree", "add", "-b", "feat/fresh", "--", wt, "main");
    const result = await readWorktreeStatus(root);
    expect(result.worktrees.find((w) => w.path === wt)?.merged).toBeUndefined();
  });
});

describe("worktree_status planned via MCP", () => {
  it("C7 planned:true returns planned_overlaps; omitted otherwise", async () => {
    const { root } = await h.initGitRepo();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: randomUUID(),
      repo_name: "fixture",
      layout: "monorepo",
    });
    await mkdir(join(root, ".catenext"), { recursive: true });
    await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
    const service = new LocalService(root, config);
    await service.callTool("upsert_persona", { alias: "be", role: "backend", rules: ["x"] });
    const { epic } = await service.callTool("create_epic", { title: "Plan" });
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        { ref: "a", title: "A", prompt_instruction: "A", persona: "be", scope_files: ["src/x.ts"] },
        { ref: "b", title: "B", prompt_instruction: "B", persona: "be", scope_files: ["src/"] },
      ],
    });
    for (const c of created) {
      await service.callTool("manage_task", { task_id: c.task_id, action: "approve_plan" });
    }
    const on = await service.callTool("worktree_status", { planned: true });
    expect(on.planned_overlaps).toEqual([
      { path: "src/x.ts", task_ids: created.map((c) => c.task_id), match: "prefix" },
    ]);
    const off = await service.callTool("worktree_status", {});
    expect(off.planned_overlaps).toBeUndefined();
  });
});
