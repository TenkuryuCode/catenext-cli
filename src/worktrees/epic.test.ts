import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { epicIntegrationBranch, epicTaskBranch } from "@catenext/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  assertCleanCheckout,
  assertGitVersion,
  ensureEpicWorktree,
  gitVersionAtLeast,
  integrateTaskSha,
  integrationTipStatus,
  parkEpicCheckout,
  parseMergeTreeNameOnly,
  switchToBranch,
  switchToNewTaskBranch,
} from "./epic.js";
import { createWorktreeTestHarness, git } from "./test-helpers.js";

const config = { project_id: "7a41815c-0000-4000-8000-000000000001", repo_name: "fixture" };
const EPIC = "54360016-0000-4000-8000-000000000001";
const TASK_A = "9c9d8a77-0000-4000-8000-00000000000a";
const TASK_B = "9c9d8a77-0000-4000-8000-00000000000b";
const INTEG = epicIntegrationBranch(EPIC);

const harness = createWorktreeTestHarness();
beforeAll(() => harness.setupAll());
afterEach(() => harness.teardownEach());
afterAll(() => harness.teardownAll());

async function setup() {
  const { dir, root } = await harness.initGitRepo();
  const path = join(dir, "epic");
  const result = await ensureEpicWorktree(root, { config, epicId: EPIC, baseBranch: "main", path });
  return { dir, root, path, result };
}

async function commitFile(cwd: string, file: string, content: string, message = file) {
  await writeFile(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return {
      code: (error as { code?: string }).code,
      details: (error as { details?: unknown }).details,
    };
  }
  throw new Error("expected rejection");
}

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return {
      code: (error as { code?: string }).code,
      message: (error as { message?: string }).message ?? "",
      details: (error as { details?: unknown }).details,
    };
  }
  throw new Error("expected rejection");
}

describe("git version", () => {
  it("compares against 2.38", async () => {
    expect(gitVersionAtLeast("git version 2.38.0")).toBe(true);
    expect(gitVersionAtLeast("git version 2.54.0 (Apple Git-157)")).toBe(true);
    expect(gitVersionAtLeast("git version 2.37.9")).toBe(false);
    expect(gitVersionAtLeast("git version 1.99")).toBe(false);
    expect(gitVersionAtLeast("garbage")).toBe(false);
    const { root } = await harness.initGitRepo();
    await expect(assertGitVersion(root)).resolves.toMatch(/git version/);
  });
});

describe("ensureEpicWorktree", () => {
  it("creates integration worktree with marker and reuses it", async () => {
    const { root, path, result } = await setup();
    expect(result.created).toBe(true);
    expect(result.integrationBranch).toBe(INTEG);
    expect(result.marker).toMatchObject({
      kind: "epic",
      epic_id: EPIC,
      base_branch: "main",
      base_sha: git(root, "rev-parse", "main"),
    });
    expect(git(path, "branch", "--show-current")).toBe(INTEG);
    const again = await ensureEpicWorktree(root, {
      config,
      epicId: EPIC,
      baseBranch: "main",
      path,
    });
    expect(again.created).toBe(false);
    expect(again.branch).toBe(INTEG);
  });

  it("refuses existing path or orphan integration branch", async () => {
    const { dir, root } = await harness.initGitRepo();
    const path = join(dir, "taken");
    await mkdir(path);
    await expect(
      ensureEpicWorktree(root, { config, epicId: EPIC, baseBranch: "main", path }),
    ).rejects.toThrow(/must not exist/);
    git(root, "branch", INTEG);
    await expect(
      ensureEpicWorktree(root, { config, epicId: EPIC, baseBranch: "main", path: join(dir, "x") }),
    ).rejects.toThrow(/already exists/);
  });

  it("refuses reuse for another epic", async () => {
    const { root, path } = await setup();
    const other = "54360016-0000-4000-8000-000000000002";
    await expect(
      ensureEpicWorktree(root, { config, epicId: other, baseBranch: "main", path }),
    ).rejects.toThrow(/not managed/);
  });

  it("refuses missing local base branch or base branch mismatch on reuse with fix suggestion", async () => {
    const { dir, root } = await harness.initGitRepo();
    await expect(
      ensureEpicWorktree(root, {
        config,
        epicId: EPIC,
        baseBranch: "missing-base",
        path: join(dir, "missing"),
      }),
    ).rejects.toThrow(/does not exist locally.*git fetch origin missing-base:missing-base/i);

    const path = join(dir, "epic");
    await ensureEpicWorktree(root, { config, epicId: EPIC, baseBranch: "main", path });
    git(root, "branch", "develop");
    await expect(
      ensureEpicWorktree(root, { config, epicId: EPIC, baseBranch: "develop", path }),
    ).rejects.toThrow(/base branch mismatch.*expected "main".*got "develop"/i);
  });
});

describe("assertCleanCheckout", () => {
  it("passes on clean expected branch", async () => {
    const { path } = await setup();
    await expect(assertCleanCheckout(path, INTEG)).resolves.toBeUndefined();
  });

  it("rejects untracked, modified, staged and wrong branch", async () => {
    const { path } = await setup();
    await mkdir(join(path, "deep"));
    await writeFile(join(path, "deep", "new.txt"), "x");
    const untracked = await codeOf(assertCleanCheckout(path, INTEG));
    expect(untracked).toEqual({ code: "checkout_dirty", details: { paths: ["deep/new.txt"] } });
    git(path, "add", "deep/new.txt");
    expect((await codeOf(assertCleanCheckout(path, INTEG))).code).toBe("checkout_dirty");
    git(path, "rm", "-q", "--cached", "deep/new.txt");
    await writeFile(join(path, "deep", "new.txt"), "");
    git(path, "commit", "-q", "--allow-empty", "-m", "noop");
    await writeFile(join(path, "shared.ts"), "changed\n");
    expect((await codeOf(assertCleanCheckout(path, INTEG))).code).toBe("checkout_dirty");
    expect((await codeOf(assertCleanCheckout(join(path), "main"))).details).toMatchObject({
      expected: "main",
      actual: INTEG,
    });
  });

  it("rejects in-progress merge", async () => {
    const { path } = await setup();
    const base = git(path, "rev-parse", "HEAD");
    git(path, "switch", "-q", "-c", "side");
    await commitFile(path, "shared.ts", "side\n");
    git(path, "switch", "-q", INTEG);
    await commitFile(path, "shared.ts", "integ\n");
    try {
      git(path, "merge", "-q", "side");
    } catch {
      // conflict expected
    }
    expect((await codeOf(assertCleanCheckout(path, INTEG))).code).toBe("git_op_in_progress");
    git(path, "merge", "--abort");
    expect(base).toMatch(/^[0-9a-f]{40}/);
  });
});

describe("branch switches", () => {
  it("creates task branch from integration and switches back", async () => {
    const { path } = await setup();
    const taskBranch = epicTaskBranch(EPIC, TASK_A);
    const integSha = git(path, "rev-parse", INTEG);
    await expect(
      switchToNewTaskBranch(path, { taskBranch, integrationBranch: INTEG }),
    ).resolves.toBe(integSha);
    expect(git(path, "branch", "--show-current")).toBe(taskBranch);
    const h = await commitFile(path, "a.txt", "a\n");
    await expect(switchToBranch(path, { branch: INTEG, fromBranch: taskBranch })).resolves.toBe(
      integSha,
    );
    expect(git(path, "branch", "--show-current")).toBe(INTEG);
    await expect(switchToBranch(path, { branch: taskBranch, fromBranch: INTEG })).resolves.toBe(h);
  });

  it("refuses dirty checkout, existing task branch, missing target", async () => {
    const { path } = await setup();
    const taskBranch = epicTaskBranch(EPIC, TASK_A);
    await writeFile(join(path, "dirty.txt"), "x");
    expect(
      (await codeOf(switchToNewTaskBranch(path, { taskBranch, integrationBranch: INTEG }))).code,
    ).toBe("checkout_dirty");
    expect(git(path, "branch", "--show-current")).toBe(INTEG);
    git(path, "add", "dirty.txt");
    git(path, "commit", "-q", "-m", "dirty");
    git(path, "branch", taskBranch);
    await expect(
      switchToNewTaskBranch(path, { taskBranch, integrationBranch: INTEG }),
    ).rejects.toThrow(/already exists/);
    await expect(
      switchToBranch(path, { branch: epicTaskBranch(EPIC, TASK_B), fromBranch: INTEG }),
    ).rejects.toThrow(/does not exist/);
    await expect(switchToBranch(path, { branch: "-bad", fromBranch: INTEG })).rejects.toThrow(
      /not a valid/,
    );
  });
});

describe("parkEpicCheckout", () => {
  it("refuses integration drift detected before switching", async () => {
    const { root, path } = await setup();
    const taskBranch = epicTaskBranch(EPIC, TASK_A);
    const start = await switchToNewTaskBranch(path, { taskBranch, integrationBranch: INTEG });
    const sha = await commitFile(path, "task.txt", "work\n");
    await expect(
      parkEpicCheckout(path, {
        taskBranch,
        integrationBranch: INTEG,
        handoffSha: sha,
        beforeSwitch: async () => {
          git(root, "update-ref", `refs/heads/${INTEG}`, sha, start);
        },
      }),
    ).rejects.toMatchObject({ code: "integration_moved" });
    expect(git(path, "branch", "--show-current")).toBe(taskBranch);
    expect(git(path, "rev-parse", "HEAD")).toBe(sha);
  });

  it("refuses handoff SHA mismatch and symlinked dependency dirs with fix suggestions", async () => {
    const { dir, path } = await setup();
    const taskBranch = epicTaskBranch(EPIC, TASK_A);
    const start = await switchToNewTaskBranch(path, { taskBranch, integrationBranch: INTEG });
    const sha = await commitFile(path, "task.txt", "work\n");

    const mismatch = await errorOf(
      parkEpicCheckout(path, {
        taskBranch,
        integrationBranch: INTEG,
        handoffSha: start,
        beforeSwitch: async () => {},
      }),
    );
    expect(mismatch.code).toBe("handoff_head_mismatch");
    expect(mismatch.message).toContain(start.slice(0, 8));
    expect(mismatch.message).toContain(sha.slice(0, 8));
    expect(mismatch.message).toContain(`re-run handoff with ${sha}`);

    const external = join(dir, "ext-deps");
    await mkdir(external);
    await symlink(external, join(path, "node_modules"));
    const symErr = await errorOf(
      parkEpicCheckout(path, {
        taskBranch,
        integrationBranch: INTEG,
        handoffSha: sha,
        beforeSwitch: async () => {},
      }),
    );
    expect(symErr.code).toBe("setup_failed");
    expect(symErr.message).toMatch(/node_modules.*symlink.*rm node_modules/i);
  });
});

describe("integrateTaskSha", () => {
  async function twoTasks() {
    const ctx = await setup();
    const a = epicTaskBranch(EPIC, TASK_A);
    const b = epicTaskBranch(EPIC, TASK_B);
    await switchToNewTaskBranch(ctx.path, { taskBranch: a, integrationBranch: INTEG });
    const ha = await commitFile(ctx.path, "shared.ts", "from a\n");
    await switchToBranch(ctx.path, { branch: INTEG, fromBranch: a });
    await switchToNewTaskBranch(ctx.path, { taskBranch: b, integrationBranch: INTEG });
    const hb = await commitFile(ctx.path, "other.ts", "from b\n");
    await switchToBranch(ctx.path, { branch: INTEG, fromBranch: b });
    return { ...ctx, a, b, ha, hb };
  }

  it("merges via plumbing, is idempotent, leaves checkout untouched", async () => {
    const { root, path, a, b, ha, hb } = await twoTasks();
    const i0 = git(root, "rev-parse", INTEG);
    const first = await integrateTaskSha(root, {
      integrationBranch: INTEG,
      taskBranch: a,
      sha: ha,
      message: "catenext: merge a",
    });
    expect(first.status).toBe("merged");
    expect(git(root, "rev-parse", INTEG)).toBe(first.integration_sha);
    expect(git(root, "rev-list", "--parents", "-n1", INTEG).split(" ")).toEqual([
      first.integration_sha,
      i0,
      ha,
    ]);
    const second = await integrateTaskSha(root, {
      integrationBranch: INTEG,
      taskBranch: b,
      sha: hb,
      message: "catenext: merge b",
    });
    expect(second.status).toBe("merged");
    expect(git(root, "show", `${INTEG}:shared.ts`)).toBe("from a");
    expect(git(root, "show", `${INTEG}:other.ts`)).toBe("from b");
    const again = await integrateTaskSha(root, {
      integrationBranch: INTEG,
      taskBranch: a,
      sha: ha,
      message: "x",
    });
    expect(again).toEqual({
      status: "already_integrated",
      integration_sha: second.integration_sha,
    });
    // Ref moved but the checkout's index/worktree were not touched.
    expect(git(path, "rev-parse", "HEAD")).toBe(second.integration_sha);
    expect(git(path, "diff", "--cached", "--name-only")).not.toBe("");
  });

  it("reports conflict paths without changing state", async () => {
    const { root, path, a, ha } = await twoTasks();
    const c = epicTaskBranch(EPIC, "9c9d8a77-0000-4000-8000-00000000000c");
    await switchToNewTaskBranch(path, { taskBranch: c, integrationBranch: INTEG });
    const hc = await commitFile(path, "shared.ts", "from c\n");
    await integrateTaskSha(root, {
      integrationBranch: INTEG,
      taskBranch: a,
      sha: ha,
      message: "a",
    });
    const before = git(root, "rev-parse", INTEG);
    const failed = await codeOf(
      integrateTaskSha(root, { integrationBranch: INTEG, taskBranch: c, sha: hc, message: "c" }),
    );
    expect(failed).toEqual({ code: "integration_conflict", details: { paths: ["shared.ts"] } });
    expect(git(root, "rev-parse", INTEG)).toBe(before);
  });

  it("fails CAS with integration_moved when ref moves mid-integrate", async () => {
    const { root, a, ha } = await twoTasks();
    const moved = await codeOf(
      integrateTaskSha(root, {
        integrationBranch: INTEG,
        taskBranch: a,
        sha: ha,
        message: "a",
        beforeUpdateRef: async () => {
          git(
            root,
            "update-ref",
            `refs/heads/${INTEG}`,
            git(root, "commit-tree", "-p", INTEG, "-m", "race", `${INTEG}^{tree}`),
          );
        },
      }),
    );
    expect(moved.code).toBe("integration_moved");
    expect(git(root, "branch", "--list", "--contains", ha, INTEG)).toBe("");
  });

  it("refuses merge-tree when a custom merge driver is configured with recovery guidance", async () => {
    const { root, a, ha } = await twoTasks();
    const marker = join(root, "..", "driver-ran");
    git(root, "config", "merge.evil.driver", `touch ${marker}`);
    await writeFile(join(root, ".git", "info", "attributes"), "* merge=evil\n");
    const before = git(root, "rev-parse", INTEG);
    const err = await errorOf(
      integrateTaskSha(root, {
        integrationBranch: INTEG,
        taskBranch: a,
        sha: ha,
        message: "a",
      }),
    );
    expect({ code: err.code, details: err.details }).toEqual({
      code: "integration_conflict",
      details: { merge_drivers: ["merge.evil.driver"] },
    });
    expect(err.message).toMatch(/unset .*merge\.<name>\.driver/i);
    expect(err.message).toContain("merge.evil.driver");
    expect(err.message).toMatch(/integrate manually/i);
    expect(git(root, "rev-parse", INTEG)).toBe(before);
    expect(existsSync(marker)).toBe(false);
  });

  it("fails closed with integration_moved and recovery steps when integration left the expected SHA", async () => {
    const { root, a, b, ha, hb } = await twoTasks();
    const i0 = git(root, "rev-parse", INTEG);
    const foreign = git(root, "commit-tree", "-p", i0, "-m", "foreign", `${INTEG}^{tree}`);
    git(root, "update-ref", `refs/heads/${INTEG}`, foreign, i0);
    const movedErr = await errorOf(
      integrateTaskSha(root, {
        integrationBranch: INTEG,
        taskBranch: a,
        sha: ha,
        message: "a",
        expectedIntegrationSha: i0,
      }),
    );
    expect({ code: movedErr.code, details: movedErr.details }).toEqual({
      code: "integration_moved",
      details: { expected: i0, actual: foreign },
    });
    expect(movedErr.message).toContain(INTEG);
    expect(movedErr.message).toContain(i0);
    expect(movedErr.message).toMatch(/inspect.*restore.*re-run approval/i);
    expect(git(root, "rev-parse", INTEG)).toBe(foreign);
    // Pinned to the real tip: merges normally.
    git(root, "update-ref", `refs/heads/${INTEG}`, i0, foreign);
    const merged = await integrateTaskSha(root, {
      integrationBranch: INTEG,
      taskBranch: a,
      sha: ha,
      message: "a",
      expectedIntegrationSha: i0,
    });
    expect(merged.status).toBe("merged");
    // Own merge of exactly this SHA (DB commit lost) is recoverable, not moved.
    await expect(
      integrateTaskSha(root, {
        integrationBranch: INTEG,
        taskBranch: a,
        sha: ha,
        message: "a",
        expectedIntegrationSha: i0,
      }),
    ).resolves.toMatchObject({ status: "already_integrated" });
    // But that merge does not authorize a different task against the stale expectation.
    expect(
      await codeOf(
        integrateTaskSha(root, {
          integrationBranch: INTEG,
          taskBranch: b,
          sha: hb,
          message: "b",
          expectedIntegrationSha: i0,
        }),
      ),
    ).toMatchObject({ code: "integration_moved" });
    expect(await integrationTipStatus(root, merged.integration_sha, i0, ha)).toBe("recovered");
    expect(await integrationTipStatus(root, i0, i0, undefined)).toBe("expected");
    expect(await integrationTipStatus(root, foreign, i0, ha)).toBe("moved");
  });

  it("rejects manual fast-forward on integration branch with recovery guidance", async () => {
    const { root, a, ha, hb } = await twoTasks();
    const i0 = git(root, "rev-parse", INTEG);
    git(root, "update-ref", `refs/heads/${INTEG}`, hb, i0);
    expect(await integrationTipStatus(root, hb, i0, ha)).toBe("moved");
    const err = await errorOf(
      integrateTaskSha(root, {
        integrationBranch: INTEG,
        taskBranch: a,
        sha: ha,
        message: "a",
        expectedIntegrationSha: i0,
      }),
    );
    expect(err.code).toBe("integration_moved");
    expect(err.message).toContain(INTEG);
    expect(err.message).toContain(i0);
    expect(err.message).toMatch(/restore.*git update-ref/i);
  });

  it("rejects tip mismatch", async () => {
    const { root, a, hb } = await twoTasks();
    await expect(
      integrateTaskSha(root, { integrationBranch: INTEG, taskBranch: a, sha: hb, message: "x" }),
    ).rejects.toThrow(/tip does not match/);
  });
});

describe("parseMergeTreeNameOnly", () => {
  it("parses tree and dedupes conflict paths", () => {
    const tree = "a".repeat(40);
    expect(parseMergeTreeNameOnly(`${tree}\0x.ts\0x.ts\0y.ts\0\0`)).toEqual({
      tree,
      paths: ["x.ts", "y.ts"],
    });
    expect(parseMergeTreeNameOnly(`${tree}\0`)).toEqual({ tree, paths: [] });
  });
});
