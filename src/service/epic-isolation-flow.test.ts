import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatenextConfig,
  CatenextConfigSchema,
  epicIntegrationBranch,
  epicTaskBranch,
} from "@catenext/shared";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished } from "vitest";
import { LocalStore } from "../db/store.js";
import { slow } from "../test-helpers/slow.js";
import { createWorktreeTestHarness, git } from "../worktrees/test-helpers.js";
import { LocalService } from "./index.js";
import { handoff, plan } from "./test-helpers.js";

/**
 * End-to-end epic isolation (adr-isolation-per-epic v2, amendment A1) on temp Git fixtures:
 * sequential tasks reuse one checkout, setup runs only on lockfile change, approval integrates
 * the exact handoff SHA, failed setup is retry-safe, max_worktrees counts idle checkouts, and
 * legacy configs without `isolation` keep the single-checkout task path.
 */

const h = createWorktreeTestHarness();
beforeAll(() => h.setupAll());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

function commit(cwd: string, message: string) {
  git(cwd, "add", "--all");
  git(
    cwd,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    message,
  );
  return git(cwd, "rev-parse", "HEAD");
}

async function fixture(
  overrides: Partial<CatenextConfig> = {},
  epicMode = true,
  refs: readonly string[] = ["first", "second", "third"],
) {
  const { dir, root } = await h.initGitRepo();
  await writeFile(join(root, "go.sum"), "lock v1\n");
  const base = commit(root, "add lockfile");
  const counter = join(dir, "setup-runs.log");
  // Stub installer outside the checkout: one line per run, no network.
  const installer = [
    process.execPath,
    "-e",
    `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'run\\n')`,
  ];
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    repo_name: "test",
    ...(epicMode ? { isolation: { mode: "epic", max_worktrees: 1 } } : {}),
    setup: { install: installer, timeout_s: 30 },
    ...overrides,
  });
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  const { epic } = await service.callTool("create_epic", { title: "Epic flow" });
  const { created } = await service.callTool("create_tasks", {
    epic_id: epic.id,
    tasks: refs.map((ref) => plan(ref)),
  });
  const ids = created.map((task) => task.task_id);
  for (const id of ids) {
    await service.callTool("manage_task", { task_id: id, action: "approve_plan" });
  }
  const store = new LocalStore(service.stateFile);
  const task = (id: string) =>
    store.read(config.project_id, (project) => project.tasks.find((t) => t.id === id));
  const runs = async () =>
    existsSync(counter) ? (await readFile(counter, "utf8")).split("\n").filter(Boolean).length : 0;
  const approve = async (id: string, local = service) => {
    const { snapshot } = await local.approvalPreview(id, "approve");
    return local.callTool(
      "manage_task",
      { task_id: id, action: "approve" },
      { approvalSnapshot: snapshot },
    );
  };
  return { dir, root, base, config, service, epic, ids, task, runs, approve };
}

async function work(path: string, file: string, content: string) {
  await writeFile(join(path, file), content);
  return commit(path, `work ${file}`);
}

it(
  "runs two sequential tasks in one reused checkout with exact-SHA integration",
  async () => {
    const { root, base, service, epic, ids, task, runs, approve } = await fixture({}, true, [
      "first",
      "second",
    ]);
    const [first, second] = ids as [string, string];
    const integration = epicIntegrationBranch(epic.id);

    const a = await service.callTool("claim_task", { task_id: first });
    const path = a.worktree?.path;
    if (!path) throw new Error("Missing epic checkout");
    expect(a.worktree).toMatchObject({
      kind: "epic",
      created: true,
      branch: epicTaskBranch(epic.id, first),
      integration_branch: integration,
      setup: { ran: true, lockfile: "go.sum" },
    });
    expect(await runs()).toBe(1);
    expect(git(root, "rev-parse", integration)).toBe(base);
    expect(git(root, "branch", "--show-current")).toBe("main");

    // Only one coding lease per epic checkout.
    await expect(service.callTool("claim_task", { task_id: second })).rejects.toMatchObject({
      code: "epic_busy",
    });

    const shaA = await work(path, "a.txt", "from first\n");
    // Handoff must name the exact checked-out HEAD; a stale SHA is rejected without state change.
    await expect(
      service.callTool("complete_handoff", {
        task_id: first,
        lease_id: a.lease_id,
        handoff_summary: handoff({ git_branch: a.worktree?.branch, last_commit_hash: base }),
      }),
    ).rejects.toMatchObject({ code: "handoff_head_mismatch" });
    expect((await task(first))?.status).toBe("IN_PROGRESS");
    await service.callTool("complete_handoff", {
      task_id: first,
      lease_id: a.lease_id,
      handoff_summary: handoff({ git_branch: a.worktree?.branch, last_commit_hash: shaA }),
    });
    // A1: checkout idles detached at the integration tip; integration is untouched until approval.
    expect(git(path, "branch", "--show-current")).toBe("");
    expect(git(path, "rev-parse", "HEAD")).toBe(base);
    expect(git(root, "rev-parse", integration)).toBe(base);

    await expect(approve(first)).resolves.toMatchObject({ status: "DONE" });
    const i1 = git(root, "rev-parse", integration);
    expect(git(root, "rev-list", "--parents", "-n1", integration)).toBe(`${i1} ${base} ${shaA}`);
    expect((await task(first))?.integrated_commit).toEqual({ branch: integration, sha: i1 });
    expect(git(root, "rev-parse", "main")).toBe(base);
    // Sibling still open, cleanup never runs mid-epic.
    expect(existsSync(path)).toBe(true);

    const b = await service.callTool("claim_task", { task_id: second });
    expect(b.worktree).toMatchObject({
      path,
      created: false,
      branch: epicTaskBranch(epic.id, second),
      setup: { ran: false, lockfile: "go.sum" },
    });
    expect(await runs()).toBe(1);
    expect(git(path, "rev-parse", "HEAD")).toBe(i1);
    expect((await readFile(join(path, "a.txt"), "utf8")).replaceAll("\r\n", "\n")).toBe(
      "from first\n",
    );
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  },
  slow(30_000),
);

it(
  "reruns setup only after the lockfile fingerprint changes on integration",
  async () => {
    const { root, config, service, ids, runs, approve } = await fixture();
    const [first, second, third] = ids as [string, string, string];
    const a = await service.callTool("claim_task", { task_id: first });
    const path = a.worktree?.path;
    if (!path) throw new Error("Missing epic checkout");
    const hashA = a.worktree?.setup?.hash;
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    const shaA = await work(path, "go.sum", "lock v2\n");
    await service.callTool("complete_handoff", {
      task_id: first,
      lease_id: a.lease_id,
      handoff_summary: handoff({ git_branch: a.worktree?.branch, last_commit_hash: shaA }),
    });
    await approve(first);

    const b = await service.callTool("claim_task", { task_id: second });
    expect(b.worktree?.setup).toMatchObject({ ran: true, lockfile: "go.sum" });
    expect(b.worktree?.setup?.hash).not.toBe(hashA);
    expect(await runs()).toBe(2);
    await service.callTool("release_task", { task_id: second, lease_id: b.lease_id });

    // Unchanged lockfile: no reinstall even on a fresh task branch.
    const c = await service.callTool("claim_task", { task_id: third });
    expect(c.worktree?.setup).toMatchObject({ ran: false, hash: b.worktree?.setup?.hash });
    expect(await runs()).toBe(2);

    // A changed install command is a new fingerprint even with the same lockfile.
    await service.callTool("release_task", { task_id: third, lease_id: c.lease_id });
    const counter2 = join(path, "..", "setup-runs-alt.log");
    const altered = new LocalService(root, {
      ...config,
      setup: {
        install: [
          process.execPath,
          "-e",
          `require('node:fs').appendFileSync(${JSON.stringify(counter2)}, 'x')`,
        ],
        timeout_s: 30,
      },
    });
    const d = await altered.callTool("claim_task", { task_id: third });
    expect(d.worktree?.setup).toMatchObject({ ran: true });
    expect(existsSync(counter2)).toBe(true);
  },
  slow(30_000),
);

it("fails claim on setup error without a lease or locked checkout, then retries cleanly", async () => {
  const { root, config, ids, task, runs } = await fixture({}, true, ["first"]);
  const [first] = ids as [string];
  const failing = new LocalService(root, {
    ...config,
    setup: { install: [process.execPath, "-e", "process.exit(9)"], timeout_s: 30 },
  });
  await expect(failing.callTool("claim_task", { task_id: first })).rejects.toMatchObject({
    code: "setup_failed",
  });
  expect(await task(first)).toMatchObject({ status: "TODO" });
  expect((await task(first))?.lease).toBeFalsy();
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
  expect(git(root, "branch", "--show-current")).toBe("main");

  const retried = await new LocalService(root, config).callTool("claim_task", { task_id: first });
  expect(retried.worktree).toMatchObject({ kind: "epic", setup: { ran: true } });
  expect(await runs()).toBe(1);
  expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
});

it("counts an idle detached epic checkout against isolation.max_worktrees", async () => {
  const { service, ids } = await fixture({}, true, ["first"]);
  const [first] = ids as [string];
  const a = await service.callTool("claim_task", { task_id: first });
  const path = a.worktree?.path;
  if (!path) throw new Error("Missing epic checkout");
  const sha = await work(path, "a.txt", "x\n");
  await service.callTool("complete_handoff", {
    task_id: first,
    lease_id: a.lease_id,
    handoff_summary: handoff({ git_branch: a.worktree?.branch, last_commit_hash: sha }),
  });
  const { epic: other } = await service.callTool("create_epic", { title: "Other epic" });
  const {
    created: [otherTask],
  } = await service.callTool("create_tasks", { epic_id: other.id, tasks: [plan("other")] });
  if (!otherTask) throw new Error("Missing other task");
  await service.callTool("manage_task", { task_id: otherTask.task_id, action: "approve_plan" });
  await expect(
    service.callTool("claim_task", { task_id: otherTask.task_id }),
  ).rejects.toMatchObject({ code: "epic_worktree_limit" });
});

it(
  "keeps the epic checkout after all tasks are DONE when cleanup is not configured",
  async () => {
    const { root, service, epic, ids, approve } = await fixture({}, true, ["first", "second"]);
    const integration = epicIntegrationBranch(epic.id);
    let path = "";
    for (const id of ids) {
      const claim = await service.callTool("claim_task", { task_id: id });
      path = claim.worktree?.path ?? "";
      const sha = await work(path, `${id}.txt`, `${id}\n`);
      await service.callTool("complete_handoff", {
        task_id: id,
        lease_id: claim.lease_id,
        handoff_summary: handoff({ git_branch: claim.worktree?.branch, last_commit_hash: sha }),
      });
      await expect(approve(id)).resolves.toMatchObject({ status: "DONE" });
    }
    expect(existsSync(path)).toBe(true);
    for (const id of ids) {
      expect(git(root, "rev-parse", epicTaskBranch(epic.id, id))).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(git(root, "rev-parse", integration)).not.toBe(git(root, "rev-parse", "main"));
  },
  slow(30_000),
);

it("legacy config without isolation claims in place and creates no epic artifacts", async () => {
  const { root, config, service, ids } = await fixture({}, false, ["first"]);
  expect(config.isolation).toBeUndefined();
  const [first] = ids as [string];
  const claim = await service.callTool("claim_task", { task_id: first });
  expect(claim.worktree).toBeUndefined();
  expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(git(root, "for-each-ref", "refs/heads/catenext/epic/")).toBe("");
  expect(git(root, "branch", "--show-current")).toBe("main");
});

it(
  "recovers an integration_conflict via revision: agent merges integration, approve lands new SHA",
  async () => {
    const { root, base, service, epic, ids, task, approve } = await fixture({}, true, [
      "first",
      "second",
    ]);
    const [first, second] = ids as [string, string];
    const integration = epicIntegrationBranch(epic.id);

    const a = await service.callTool("claim_task", { task_id: first });
    const path = a.worktree?.path;
    if (!path) throw new Error("Missing epic checkout");
    const shaA = await work(path, "shared.txt", "from first\n");
    await service.callTool("complete_handoff", {
      task_id: first,
      lease_id: a.lease_id,
      handoff_summary: handoff({ git_branch: a.worktree?.branch, last_commit_hash: shaA }),
    });

    // Sibling starts before first is approved, so both branch from the same integration tip.
    const b = await service.callTool("claim_task", { task_id: second });
    expect(git(path, "rev-parse", "HEAD")).toBe(base);
    const shaB = await work(path, "shared.txt", "from second\n");
    await service.callTool("complete_handoff", {
      task_id: second,
      lease_id: b.lease_id,
      handoff_summary: handoff({ git_branch: b.worktree?.branch, last_commit_hash: shaB }),
    });
    await expect(approve(first)).resolves.toMatchObject({ status: "DONE" });
    const i1 = git(root, "rev-parse", integration);

    await expect(approve(second)).rejects.toMatchObject({
      code: "integration_conflict",
      details: { paths: ["shared.txt"] },
    });
    expect(git(root, "rev-parse", integration)).toBe(i1);
    expect(await task(second)).toMatchObject({
      status: "NEEDS_REVIEW",
      handoff: { last_commit_hash: shaB },
    });

    await service.callTool("manage_task", {
      task_id: second,
      action: "request_revision",
      feedback: "Resolve conflict in shared.txt against integration.",
    });
    const again = await service.callTool("claim_task", { task_id: second });
    expect(again.worktree).toMatchObject({ path, created: false, branch: b.worktree?.branch });
    expect(git(path, "rev-parse", "HEAD")).toBe(shaB);

    // Agent-side resolution: merge the integration ref, resolve, commit on the task branch.
    expect(() => git(path, "merge", "--no-edit", `refs/heads/${integration}`)).toThrow();
    await writeFile(join(path, "shared.txt"), "from first\nfrom second\n");
    const resolved = commit(path, "merge integration into task");
    expect(git(root, "rev-parse", integration)).toBe(i1);

    // The old SHA is no longer the task tip; the new handoff must name the resolved commit.
    await expect(
      service.callTool("complete_handoff", {
        task_id: second,
        lease_id: again.lease_id,
        handoff_summary: handoff({ git_branch: again.worktree?.branch, last_commit_hash: shaB }),
      }),
    ).rejects.toMatchObject({ code: "handoff_head_mismatch" });
    await service.callTool("complete_handoff", {
      task_id: second,
      lease_id: again.lease_id,
      handoff_summary: handoff({ git_branch: again.worktree?.branch, last_commit_hash: resolved }),
    });
    await expect(approve(second)).resolves.toMatchObject({ status: "DONE" });
    const i2 = git(root, "rev-parse", integration);
    // Resolved commit already descends from i1, so integration records it as the merged parent.
    expect(git(root, "merge-base", "--is-ancestor", resolved, i2)).toBe("");
    expect(git(root, "show", `${i2}:shared.txt`)).toBe("from first\nfrom second");
    expect((await task(second))?.integrated_commit).toEqual({ branch: integration, sha: i2 });
    expect(git(root, "rev-parse", "main")).toBe(base);
  },
  slow(60_000),
);

it(
  "cleanup integrate waits for the last epic task, then frees the max_worktrees slot",
  async () => {
    const verified = join(tmpdir(), `catenext-flow-verified-${randomUUID()}`);
    onTestFinished(() => rm(verified, { force: true }));
    const { root, base, service, epic, ids, approve } = await fixture(
      {
        cleanup: { after: "integrate" },
        verify: {
          integrate: [
            process.execPath,
            "-e",
            `require('node:fs').appendFileSync(${JSON.stringify(verified)}, require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}))`,
          ],
          max_workers: 2,
        },
      },
      true,
      ["first", "second"],
    );
    const integration = epicIntegrationBranch(epic.id);
    const [first, second] = ids as [string, string];
    let path = "";
    for (const [index, id] of [first, second].entries()) {
      const claim = await service.callTool("claim_task", { task_id: id });
      path = claim.worktree?.path ?? "";
      const sha = await work(path, `${id}.txt`, `${id}\n`);
      await service.callTool("complete_handoff", {
        task_id: id,
        lease_id: claim.lease_id,
        handoff_summary: handoff({ git_branch: claim.worktree?.branch, last_commit_hash: sha }),
      });
      const out = await approve(id);
      expect(out).toMatchObject({ status: "DONE" });
      expect(out).not.toHaveProperty("cleanup_warning");
      // Mid-epic: checkout and verify untouched until every task is DONE.
      if (index < 1) {
        expect(existsSync(path)).toBe(true);
        expect(existsSync(verified)).toBe(false);
      }
    }
    const tip = git(root, "rev-parse", integration);
    expect(existsSync(path)).toBe(false);
    expect((await readFile(verified, "utf8")).trim()).toBe(tip);
    for (const id of ids) {
      expect(git(root, "branch", "--list", epicTaskBranch(epic.id, id))).toBe("");
    }
    // Integration is kept for the human INTEGRATE READY decision; default branch untouched.
    expect(git(root, "merge-base", "--is-ancestor", base, tip)).toBe("");
    expect(git(root, "rev-parse", "main")).toBe(base);

    // max_worktrees: 1 — the freed slot admits another epic.
    const { epic: other } = await service.callTool("create_epic", { title: "Next epic" });
    const {
      created: [next],
    } = await service.callTool("create_tasks", { epic_id: other.id, tasks: [plan("next")] });
    if (!next) throw new Error("Missing next task");
    await service.callTool("manage_task", { task_id: next.task_id, action: "approve_plan" });
    await expect(service.callTool("claim_task", { task_id: next.task_id })).resolves.toMatchObject({
      worktree: { kind: "epic", epic_id: other.id, created: true },
    });
  },
  slow(30_000),
);

it(
  "pins integration to the last approved SHA: a foreign commit fails approval closed",
  async () => {
    const { root, service, epic, ids, task, approve } = await fixture({}, true, [
      "first",
      "second",
    ]);
    const [first, second] = ids as [string, string];
    const integration = epicIntegrationBranch(epic.id);
    for (const id of [first, second]) {
      const claim = await service.callTool("claim_task", { task_id: id });
      const sha = await work(claim.worktree?.path ?? "", `${id}.txt`, `${id}\n`);
      await service.callTool("complete_handoff", {
        task_id: id,
        lease_id: claim.lease_id,
        handoff_summary: handoff({ git_branch: claim.worktree?.branch, last_commit_hash: sha }),
      });
      if (id === first) await approve(first);
    }
    const i1 = git(root, "rev-parse", integration);
    const foreign = git(root, "commit-tree", "-p", i1, "-m", "foreign", `${i1}^{tree}`);
    git(root, "update-ref", `refs/heads/${integration}`, foreign, i1);
    await expect(approve(second)).rejects.toMatchObject({
      code: "integration_moved",
      details: { expected: i1, actual: foreign },
    });
    expect(git(root, "rev-parse", integration)).toBe(foreign);
    expect((await task(second))?.status).toBe("NEEDS_REVIEW");
    expect((await service.callTool("session_brief", {})).hints?.join(" ")).toContain(
      `integration_moved: ${integration}`,
    );
    git(root, "update-ref", `refs/heads/${integration}`, i1, foreign);
    await expect(approve(second)).resolves.toMatchObject({ status: "DONE" });
    expect((await service.callTool("session_brief", {})).hints?.join(" ") ?? "").not.toContain(
      "integration_moved",
    );
  },
  slow(30_000),
);
