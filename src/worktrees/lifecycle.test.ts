import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CatenextConfigSchema, type CleanupAfter } from "@catenext/shared";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { LocalService } from "../service/index.js";
import { handoff, plan } from "../service/test-helpers.js";
import { pruneWorktrees } from "./lifecycle.js";
import { createWorktreeTestHarness, git } from "./test-helpers.js";

const h = createWorktreeTestHarness();
beforeAll(() => h.setupAll());
afterEach(() => {
  vi.unstubAllEnvs();
  return h.teardownEach();
});
afterAll(() => h.teardownAll());

async function fixture(
  after: CleanupAfter,
  verification: "pass" | "fail" | "drift" | "env" = "pass",
  sibling = false,
) {
  const { dir, root } = await h.initGitRepo();
  const result = join(dir, "verified");
  const verifier = join(dir, "verify.cjs");
  await writeFile(
    verifier,
    `
      const fs=require('node:fs'), {execFileSync}=require('node:child_process');
      const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
      if (git('branch','--show-current') || fs.readFileSync('integrated.txt','utf8').replace(/\\r\\n/g,'\\n')!=='from task\\n') process.exit(2);
      fs.writeFileSync(${JSON.stringify(result)}, git('rev-parse','HEAD'));
      if (${JSON.stringify(verification)} === 'env') fs.writeFileSync(${JSON.stringify(result)} + '.env', JSON.stringify(Object.keys(process.env)));
      if (${JSON.stringify(verification)} === 'fail') process.exit(1);
      if (${JSON.stringify(verification)} === 'drift') {
        const ref=git('for-each-ref','--format=%(refname)','refs/heads/catenext/epic/').split('\\n').find(x=>x.endsWith('/integration'));
        git('update-ref',ref,git('rev-parse','HEAD^'),git('rev-parse','HEAD'));
      }
    `,
  );
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    repo_name: "test",
    isolation: { mode: "epic" },
    cleanup: { after },
    verify: { integrate: [process.execPath, verifier] },
  });
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  const { epic } = await service.callTool("create_epic", { title: "Epic cleanup" });
  const {
    created: [task],
  } = await service.callTool("create_tasks", {
    epic_id: epic.id,
    tasks: sibling ? [plan("cleanup"), plan("sibling")] : [plan("cleanup")],
  });
  if (!task) throw new Error("Missing task");
  const id = task.task_id;
  await service.callTool("manage_task", { task_id: id, action: "approve_plan" });
  const res = await service.callTool("claim_task", { task_id: id });
  if (!res.worktree?.integration_branch) throw new Error("Missing epic worktree");
  const { path, branch, integration_branch: integration } = res.worktree;
  const i0 = git(root, "rev-parse", integration);
  await writeFile(join(path, "integrated.txt"), "from task\n");
  git(path, "add", "integrated.txt");
  git(
    path,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "task work",
  );
  const sha = git(path, "rev-parse", "HEAD");
  await service.callTool("complete_handoff", {
    task_id: id,
    lease_id: res.lease_id,
    handoff_summary: handoff({ git_branch: branch, last_commit_hash: sha }),
  });
  const { snapshot } = await service.approvalPreview(id, "approve");
  const approve = () =>
    service.callTool(
      "manage_task",
      { task_id: id, action: "approve" },
      { approvalSnapshot: snapshot },
    );
  return {
    dir,
    root,
    config,
    service,
    id,
    approve,
    result,
    integration,
    path,
    branch,
    i0,
    sha,
    opts: { root, config, cwd: root },
  };
}

it("automatically verifies the exact integrated SHA and removes only integrated managed artifacts", async () => {
  const { root, approve, result, integration, path, branch, i0, sha, dir } =
    await fixture("integrate");
  git(root, "branch", `${branch}-r1`, sha);
  const orphan = git(
    root,
    "commit-tree",
    git(root, "rev-parse", "HEAD^{tree}"),
    "-m",
    "Unmerged object",
  );
  git(root, "branch", `${branch}-r2`, orphan);
  git(root, "update-ref", `refs/remotes/origin/${branch}`, sha);
  const other = join(dir, "unmanaged");
  git(root, "worktree", "add", "--detach", other, i0);
  await expect(approve()).resolves.not.toHaveProperty("cleanup_warning");
  expect(existsSync(path)).toBe(false);
  expect(existsSync(other)).toBe(true);
  expect(await readFile(result, "utf8")).toBe(git(root, "rev-parse", integration));
  expect(git(root, "rev-parse", "HEAD")).toBe(i0);
  expect(git(root, "branch", "--list", branch, `${branch}-r1`)).toBe("");
  expect(git(root, "rev-parse", `${branch}-r2`)).toBe(orphan);
  expect(git(root, "rev-parse", `refs/remotes/origin/${branch}`)).toBe(sha);
});

it("ask makes preview read-only, and explicit apply does not delete branches absent --delete-branch", async () => {
  const { root, opts, approve, result, integration, path, branch, sha, i0 } = await fixture("ask");
  await approve();
  expect(existsSync(path)).toBe(true);
  expect(existsSync(result)).toBe(false);
  expect(
    (await pruneWorktrees(opts)).worktrees.find((entry) => entry.path === path)?.eligible,
  ).toBe(true);
  expect(git(path, "rev-parse", "HEAD")).toBe(i0);
  expect(existsSync(result)).toBe(false);
  await expect(pruneWorktrees(opts, { apply: true })).resolves.toMatchObject({
    removed: [path],
    branches_deleted: [],
  });
  expect(await readFile(result, "utf8")).toBe(git(root, "rev-parse", integration));
  expect(git(root, "rev-parse", branch)).toBe(sha);
});

it("never and incomplete epics skip automatic verification and deletion", async () => {
  for (const [policy, sibling] of [
    ["never", false],
    ["integrate", true],
  ] as const) {
    const { approve, path, result } = await fixture(policy, "pass", sibling);
    await expect(approve()).resolves.toMatchObject({ status: "DONE" });
    expect(existsSync(path)).toBe(true);
    expect(existsSync(result)).toBe(false);
  }
});

it.each(["fail", "drift"] as const)(
  "keeps approval DONE and preserves checkout when verification reports %s",
  async (mode) => {
    const { root, service, id, approve, result, path, branch } = await fixture("integrate", mode);
    await expect(approve()).resolves.toMatchObject({
      status: "DONE",
      cleanup_warning: expect.stringContaining("Approval recorded"),
    });
    expect((await service.callTool("get_project_board", { task_id: id })).tasks[0]?.status).toBe(
      "DONE",
    );
    expect(existsSync(path)).toBe(true);
    expect(existsSync(result)).toBe(true);
    expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
    expect(git(root, "branch", "--list", branch)).toBe(branch);
  },
);

it("does not touch dirty or interrupted checkouts on explicit prune", async () => {
  const { root, opts, approve, path, result } = await fixture("ask");
  await approve();
  await writeFile(join(path, "untracked.txt"), "keep\n");
  await expect(pruneWorktrees(opts, { apply: true, deleteBranch: true })).resolves.toMatchObject({
    removed: [],
  });
  expect(await readFile(join(path, "untracked.txt"), "utf8")).toBe("keep\n");
  git(root, "worktree", "lock", "--reason", "interrupted cleanup", path);
  await expect(pruneWorktrees(opts, { apply: true, deleteBranch: true })).resolves.toMatchObject({
    removed: [],
  });
  expect(git(root, "worktree", "list", "--porcelain")).toContain("locked interrupted cleanup");
  expect(existsSync(result)).toBe(false);
});

it("keeps unintegrated detached commits even when the checkout is clean", async () => {
  const { root, opts, approve, path, result } = await fixture("ask");
  await approve();
  git(
    path,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "Detached local work",
  );
  const tip = git(path, "rev-parse", "HEAD");
  await expect(pruneWorktrees(opts, { apply: true, deleteBranch: true })).resolves.toMatchObject({
    removed: [],
  });
  expect(existsSync(result)).toBe(false);
  expect(git(path, "rev-parse", "HEAD")).toBe(tip);
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("locked");
});

it("runs integrate verification with the allowlisted env only", async () => {
  vi.stubEnv("FIXTURE_SERVICE_API_KEY", "leak");
  vi.stubEnv("FIXTURE_DEPLOY_TOKEN", "leak");
  vi.stubEnv("git_trace_fixture", "leak");
  vi.stubEnv("HTTPS_PROXY", "http://user:pass@proxy.internal:8443");
  vi.stubEnv("NO_PROXY", "localhost,127.0.0.1");
  vi.stubEnv("NODE_EXTRA_CA_CERTS", "/etc/ssl/corp-ca.pem");
  vi.stubEnv("SSL_CERT_FILE", "/etc/ssl/cert.pem");
  vi.stubEnv("SSL_CERT_DIR", "/etc/ssl/certs");
  const { approve, result } = await fixture("integrate", "env");
  await expect(approve()).resolves.not.toHaveProperty("cleanup_warning");
  const keys = JSON.parse(await readFile(`${result}.env`, "utf8")) as string[];
  expect(keys).toContain("PATH");
  expect(keys).toContain("CATENEXT_VERIFY_MAX_WORKERS");
  expect(keys).toContain("NO_PROXY");
  expect(keys).toContain("NODE_EXTRA_CA_CERTS");
  expect(keys).toContain("SSL_CERT_FILE");
  expect(keys).toContain("SSL_CERT_DIR");
  expect(keys).not.toContain("HTTPS_PROXY");
  expect(keys).not.toContain("FIXTURE_SERVICE_API_KEY");
  expect(keys).not.toContain("FIXTURE_DEPLOY_TOKEN");
  expect(keys.some((key) => /^GIT_/i.test(key))).toBe(false);
});
