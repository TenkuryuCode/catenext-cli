import { execFileSync } from "node:child_process";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MCP_TOOLS, type McpToolOutput } from "@catenext/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { readConfig } from "../core/config.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import {
  createStdioHarness,
  pruneReportSchema,
  worktreeListSchema,
} from "../test-helpers/stdio-helpers.js";

const h = createStdioHarness("catenext-worktree-stdio-");

beforeAll(() => h.setupAll({ withGitTemplate: true }));
beforeEach(() => h.setupEach());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

describe("CLI stdio — worktree lifecycle & parallel claims", () => {
  it(
    "previews inplace isolation without writes and persists it with --yes",
    async () => {
      const args = ["init", "--platform", "claude-code"];
      expect(h.cli([...args, "--dry-run"])).toContain("+isolation:\n+  mode: inplace");
      await expect(lstat(join(h.root, ".catenext"))).rejects.toMatchObject({ code: "ENOENT" });
      h.cli([...args, "--yes"]);
      expect((await readConfig(h.root)).isolation).toEqual({
        mode: "inplace",
        max_worktrees: 2,
        max_parallel: 2,
        epic_branch: true,
      });
    },
    slow(60_000),
  );

  it(
    "lets the service create exactly one epic checkout when configured for epic mode",
    async () => {
      const makeTask = await h.initWorktreeProject();
      const configPath = join(h.root, ".catenext/config.yaml");
      const fresh = await readFile(configPath, "utf8");
      await writeFile(configPath, fresh.replace("mode: inplace", "mode: epic"));
      const taskId = await makeTask("Epic lane");
      const primarySha = h.git("rev-parse", "HEAD");
      const first = h.cliJson("claim_task", ["claim", taskId, "--create-worktree"]);
      const worktree = first.worktree;
      if (!worktree?.epic_id) throw new Error("Missing epic checkout");
      expect(worktree).toMatchObject({
        kind: "epic",
        created: true,
        branch: `catenext/epic/${worktree.epic_id}/${taskId}`,
        integration_branch: `catenext/epic/${worktree.epic_id}/integration`,
      });
      expect((await lstat(worktree.path)).isDirectory()).toBe(true);
      expect(h.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
      expect(h.git("branch", "--list", `catenext/${taskId}`)).toBe("");
      expect(h.git("rev-parse", "HEAD")).toBe(primarySha);
      expect(h.cli(["worktree", "list"])).toContain("Isolasi claim (default proyek): epic");
      const status = h.cliJson("worktree_status", ["worktree", "status"]);
      expect(status.worktrees).toContainEqual(
        expect.objectContaining({ path: worktree.path, kind: "epic", branch: worktree.branch }),
      );
      expect(h.cliJson("session_brief", ["brief"]).hints).toEqual(
        expect.arrayContaining([expect.stringContaining("one coding task per epic at a time")]),
      );

      h.cliJson("complete_handoff", [
        "done",
        taskId,
        "--lease",
        first.lease_id,
        "--notes",
        "Fixture handoff",
        "--verify",
        "pnpm test: 3 passed, 0 failed",
      ]);
      const idle = h.cliJson("worktree_status", ["worktree", "status"]);
      expect(idle.worktrees).toContainEqual(
        expect.objectContaining({ path: worktree.path, kind: "epic", branch: null }),
      );
      expect(h.cli(["worktree", "list"])).toContain("(detached)");
      expect(h.cli(["worktree", "status"])).toContain("[epic, clean]");
      expect(h.cli(["worktree", "prune", "--help"])).toContain("verify.integrate");
      expect(h.cli(["worktree", "prune"])).toContain("Pratinjau saja");
      expect((await lstat(worktree.path)).isDirectory()).toBe(true);
    },
    slow(60_000),
  );

  it(
    "overrides legacy task mode with --isolation epic",
    async () => {
      const makeTask = await h.initWorktreeProject();
      const taskId = await makeTask("Override lane");
      const configPath = join(h.root, ".catenext/config.yaml");
      const fresh = await readFile(configPath, "utf8");
      await writeFile(configPath, fresh.replace(/isolation:\n(?: {2}[^\n]+\n)+/, ""));
      expect((await readConfig(h.root)).isolation).toBeUndefined();
      const claim = h.cliJson("claim_task", ["claim", taskId, "--isolation", "epic"]);
      expect(claim.worktree).toMatchObject({ kind: "epic", created: true });
      expect(h.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
      expect(h.git("branch", "--list", `catenext/${taskId}`)).toBe("");
    },
    slow(60_000),
  );
  it(
    "covers claim --create-worktree, worktree list|prune preview, and doctor read-only glue",
    async () => {
      const makeTask = await h.initWorktreeProject();
      // Exercise a config from before isolation was introduced.
      const configPath = join(h.root, ".catenext/config.yaml");
      const fresh = await readFile(configPath, "utf8");
      await writeFile(configPath, fresh.replace(/isolation:\n(?: {2}[^\n]+\n)+/, ""));
      expect((await readConfig(h.root)).isolation).toBeUndefined();
      const activeId = await makeTask("active lane");
      const orphanId = await makeTask("orphan lane");

      const active = h.claimNew(activeId, "active-lane");
      expect(h.cli(["worktree", "list"])).toContain("Isolasi claim (default proyek): task");
      expect(h.cliJson("worktree_status", ["worktree", "status"]).worktrees).toContainEqual(
        expect.objectContaining({ path: active.worktree.worktree_path, kind: "task" }),
      );
      expect(active.worktree.branch).toBe("feat/active-lane");
      expect((await lstat(active.worktree.worktree_path)).isDirectory()).toBe(true);

      const listed = worktreeListSchema.parse(JSON.parse(h.cli(["worktree", "list", "--json"])));
      expect(listed.worktrees).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: await realpath(h.root),
            status: "primary",
            eligible: false,
          }),
          expect.objectContaining({
            path: active.worktree.worktree_path,
            branch: "feat/active-lane",
            status: "active",
            managed: true,
            eligible: false,
          }),
        ]),
      );

      const orphan = h.claimNew(orphanId, "orphan-lane");
      h.cli(["release", orphanId, "--lease", orphan.lease_id]);

      const preview = pruneReportSchema.parse(JSON.parse(h.cli(["worktree", "prune", "--json"])));
      expect(preview).toMatchObject({ apply: false, removed: [], skipped: [] });
      expect(preview.worktrees).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: active.worktree.worktree_path,
            status: "active",
            eligible: false,
          }),
          expect.objectContaining({
            path: orphan.worktree.worktree_path,
            status: "orphaned",
            eligible: true,
          }),
        ]),
      );
      expect((await lstat(orphan.worktree.worktree_path)).isDirectory()).toBe(true);

      const textPreview = h.cli(["worktree", "prune"]);
      expect(textPreview).toContain("Pratinjau saja");
      expect(textPreview).toContain("--apply");

      // Reclaim from the dedicated checkout with --worktree (no second create).
      const reclaimed = MCP_TOOLS.claim_task.output.parse(
        JSON.parse(
          h.cli(["claim", orphanId, "--worktree", "--json"], undefined, {
            cwd: orphan.worktree.worktree_path,
          }),
        ),
      );
      expect(reclaimed.lease_id).not.toBe(orphan.lease_id);
      h.cli(["release", orphanId, "--lease", reclaimed.lease_id]);

      const applied = pruneReportSchema.parse(
        JSON.parse(h.cli(["worktree", "prune", "--apply", "--json"])),
      );
      expect(applied).toMatchObject({
        apply: true,
        removed: [orphan.worktree.worktree_path],
        skipped: [],
      });
      await expect(lstat(orphan.worktree.worktree_path)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(active.worktree.worktree_path)).isDirectory()).toBe(true);
      expect((await lstat(h.root)).isDirectory()).toBe(true);

      const healthy = h.doctor();
      expect(healthy.report.checks).toContainEqual(
        expect.objectContaining({
          id: "git.worktrees",
          status: "ok",
          message: expect.stringContaining("no prunable"),
        }),
      );

      const ghost = join(h.fixtureDir, "ghost-checkout");
      h.git("worktree", "add", "-qb", "ghost-lane", ghost);
      await rmTemp(ghost);
      const warned = h.doctor("--fix");
      expect(warned.report.checks).toContainEqual(
        expect.objectContaining({
          id: "git.worktrees",
          status: "warning",
          message: expect.stringMatching(/1 prunable worktree registration/),
        }),
      );
      expect(warned.stdout).toContain("doctor never prunes");
      expect(h.git("worktree", "list", "--porcelain")).toContain("ghost-lane");
      expect((await lstat(active.worktree.worktree_path)).isDirectory()).toBe(true);
    },
    slow(60_000),
  );

  it(
    "supports parallel multi-agent --create-worktree claims, bounded context_pack, and done handoffs without touching main",
    async () => {
      await h.setupEach({ cloneGitTemplate: true });
      await mkdir(join(h.root, "src"), { recursive: true });
      await writeFile(join(h.root, "src/a.ts"), "export const a = 1;\n", "utf8");
      await writeFile(
        join(h.root, "src/a.test.ts"),
        'import { a } from "../a.js";\nexport const okA = a === 1;\n',
        "utf8",
      );
      await writeFile(join(h.root, "src/b.ts"), "export const b = 1;\n", "utf8");
      await writeFile(
        join(h.root, "src/b.test.ts"),
        'import { b } from "../b.js";\nexport const okB = b === 1;\n',
        "utf8",
      );
      h.git("add", "src");
      h.git(
        "-c",
        "user.name=Catenext Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "Initial parallel worktree fixture",
      );
      const mainSha = h.git("rev-parse", "main");

      const service = await h.seedProject(["claude-code"]);
      h.cli(["index"]);

      const { epic } = (await service.callTool("create_epic", {
        title: "Parallel Worktree E2E",
      })) as McpToolOutput<"create_epic">;
      const { created } = (await service.callTool("create_tasks", {
        epic_id: epic.id,
        tasks: [
          {
            ref: "be-task",
            title: "Backend parallel task",
            prompt_instruction: "Update src/a.ts",
            persona: "be",
            scope_files: ["src/a.ts"],
            verify_command: "pnpm test src/a.test.ts",
          },
          {
            ref: "fe-task",
            title: "Frontend parallel task",
            prompt_instruction: "Update src/b.ts",
            persona: "fe",
            scope_files: ["src/b.ts"],
            verify_command: "pnpm test src/b.test.ts",
          },
        ],
      })) as McpToolOutput<"create_tasks">;
      expect(created).toHaveLength(2);
      const [beTask, feTask] = created;
      if (!beTask || !feTask) throw new Error("Expected two created tasks");

      await h.approveInProcess("approve_plan", beTask.task_id);
      await h.approveInProcess("approve_plan", feTask.task_id);

      const claimSchema = MCP_TOOLS.claim_task.output.extend({
        worktree: z.object({
          branch: z.string(),
          base_branch: z.string(),
          worktree_path: z.string(),
          session_id: z.string(),
        }),
      });

      const claimBe = claimSchema.parse(
        JSON.parse(
          h.cli([
            "claim",
            beTask.task_id,
            "--as",
            "be",
            "--isolation",
            "task",
            "--create-worktree",
            "--json",
          ]),
        ),
      );
      const claimFe = claimSchema.parse(
        JSON.parse(
          h.cli([
            "claim",
            feTask.task_id,
            "--as",
            "fe",
            "--isolation",
            "task",
            "--create-worktree",
            "--json",
          ]),
        ),
      );

      expect(claimBe.worktree.branch).not.toBe("main");
      expect(claimFe.worktree.branch).not.toBe("main");
      expect(claimBe.worktree.branch).not.toBe(claimFe.worktree.branch);
      expect(claimBe.worktree.worktree_path).not.toBe(claimFe.worktree.worktree_path);
      expect(claimBe.persona?.rules).toEqual([]);
      expect(claimFe.persona?.rules).toEqual([]);

      expect(claimBe.context_pack).toBeDefined();
      expect(claimFe.context_pack).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(claimBe.context_pack), "utf8")).toBeLessThanOrEqual(
        4096,
      );
      expect(Buffer.byteLength(JSON.stringify(claimFe.context_pack), "utf8")).toBeLessThanOrEqual(
        4096,
      );

      const gitIn = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, {
          cwd,
          env: h.env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();

      await writeFile(
        join(claimBe.worktree.worktree_path, "src/a.ts"),
        "export const a = 2;\n",
        "utf8",
      );
      gitIn(claimBe.worktree.worktree_path, "add", "src/a.ts");
      gitIn(
        claimBe.worktree.worktree_path,
        "-c",
        "user.name=BE Agent",
        "-c",
        "user.email=be@example.invalid",
        "commit",
        "-m",
        "Update a.ts",
      );
      const beSha = gitIn(claimBe.worktree.worktree_path, "rev-parse", "HEAD");

      await writeFile(
        join(claimFe.worktree.worktree_path, "src/b.ts"),
        "export const b = 2;\n",
        "utf8",
      );
      gitIn(claimFe.worktree.worktree_path, "add", "src/b.ts");
      gitIn(
        claimFe.worktree.worktree_path,
        "-c",
        "user.name=FE Agent",
        "-c",
        "user.email=fe@example.invalid",
        "commit",
        "-m",
        "Update b.ts",
      );
      const feSha = gitIn(claimFe.worktree.worktree_path, "rev-parse", "HEAD");

      const doneBe = h.cliJson(
        "complete_handoff",
        [
          "done",
          beTask.task_id,
          "--lease",
          claimBe.lease_id,
          "--notes",
          "Updated src/a.ts",
          "--verify",
          "pnpm test src/a.test.ts: 2 passed, 0 failed",
        ],
        undefined,
        { cwd: claimBe.worktree.worktree_path },
      );
      const doneFe = h.cliJson(
        "complete_handoff",
        [
          "done",
          feTask.task_id,
          "--lease",
          claimFe.lease_id,
          "--notes",
          "Updated src/b.ts",
          "--verify",
          "pnpm test src/b.test.ts: 2 passed, 0 failed",
        ],
        undefined,
        { cwd: claimFe.worktree.worktree_path },
      );

      expect(doneBe.status).toBe("NEEDS_REVIEW");
      expect(doneFe.status).toBe("NEEDS_REVIEW");
      expect(h.git("symbolic-ref", "--short", "HEAD")).toBe("main");
      expect(h.git("rev-parse", "main")).toBe(mainSha);

      const board = h.cliJson("get_project_board", ["board"]);
      const beEntry = board.tasks.find((t) => t.id === beTask.task_id);
      const feEntry = board.tasks.find((t) => t.id === feTask.task_id);
      expect(beEntry?.status).toBe("NEEDS_REVIEW");
      expect(feEntry?.status).toBe("NEEDS_REVIEW");
      expect(h.git("rev-parse", claimBe.worktree.branch)).toBe(beSha);
      expect(h.git("rev-parse", claimFe.worktree.branch)).toBe(feSha);
    },
    slow(30_000),
  );

  it(
    "supports inplace isolation in worktree list, brief hints, and sequential root-branch claims",
    async () => {
      const makeTask = await h.initWorktreeProject();
      const firstId = await makeTask("Inplace first");
      const secondId = await makeTask("Inplace second");
      const configPath = join(h.root, ".catenext/config.yaml");
      const fresh = await readFile(configPath, "utf8");
      await writeFile(configPath, fresh.replace("mode: epic", "mode: inplace"));
      expect((await readConfig(h.root)).isolation?.mode).toBe("inplace");
      h.git("add", "-A");
      h.git("commit", "-m", "chore: commit catenext init files");

      const listOut = h.cli(["worktree", "list"]);
      expect(listOut).toContain("Isolasi claim (default proyek): inplace");
      expect(listOut).toContain("Mode inplace:");

      expect(h.cliJson("session_brief", ["brief"]).hints).toEqual(
        expect.arrayContaining([
          "Inplace isolation: up to 2 disjoint coding tasks in parallel on a per-epic branch (same epic only); no worktrees.",
        ]),
      );

      const refused = h.runCli(["claim", firstId, "--create-worktree", "--json"]);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("Mode inplace");

      const claimed = h.cliJson("claim_task", ["claim", firstId]);
      expect(claimed.worktree).toBeUndefined();
      expect(h.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);

      const busy = h.runCli(["claim", secondId, "--json"]);
      expect(busy.status).not.toBe(0);
      expect(busy.stderr).toContain("repo_busy");
    },
    slow(60_000),
  );
});
