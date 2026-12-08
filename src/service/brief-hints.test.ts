import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRIEF_LIMITS,
  CatenextConfigSchema,
  epicIntegrationBranch,
  InitAnswersSchema,
} from "@catenext/shared";
import { afterEach, expect, it, vi } from "vitest";
import { generatorVersion } from "../agents/subagents.js";
import { AGENTS_MD, upsertAgentsBlock } from "../init/agents-md.js";
import { buildProjectContext } from "../init/answers.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import * as worktreeCreate from "../worktrees/create.js";
import { ensureEpicWorktree } from "../worktrees/epic.js";
import * as gitParsers from "../worktrees/git-parsers.js";
import { countPrunableWorktrees } from "../worktrees/index.js";
import { readPrunableHint, sessionBriefHints } from "./brief-hints.js";
import type { ServiceContext } from "./types.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it("kills and awaits the scan child on timeout so none survives the hint", async () => {
  let pid = 0;
  let exited: Promise<void> = Promise.resolve();
  const count = (signal: AbortSignal) =>
    new Promise<number>((_, reject) => {
      // Injected spawner: a long-lived child tied to the signal, like the Git inventory scan.
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        stdio: "ignore",
        signal,
        killSignal: "SIGKILL",
      });
      pid = child.pid ?? 0;
      exited = new Promise((resolve) => child.once("close", () => resolve()));
      child.once("error", reject);
    });
  expect(await readPrunableHint(count, 100)).toBe(0);
  await exited;
  expect(pid).toBeGreaterThan(0);
  expect(alive(pid)).toBe(false);
});

it("returns the count and aborts the signal after a normal finish", async () => {
  let seen: AbortSignal | undefined;
  const n = await readPrunableHint(async (signal) => {
    seen = signal;
    return 3;
  });
  expect(n).toBe(3);
  expect(seen?.aborted).toBe(true);
});

async function driftFixture() {
  const dir = await mkdtemp(join(tmpdir(), "catenext-drift-hint-"));
  const root = join(dir, "primary");
  git(dir, "init", "-q", "-b", "main", root);
  await writeFile(join(root, "a.txt"), "a\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");
  const integration = epicIntegrationBranch("11111111-2222-4333-8444-555555555555");
  git(root, "branch", integration, base);
  git(root, "switch", "-q", "-c", "task", base);
  await writeFile(join(root, "b.txt"), "b\n");
  git(root, "add", "b.txt");
  git(root, "commit", "-qm", "task work");
  const handoffSha = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-q", "main");
  // Integrated: integration tip now contains the handoff commit, while task stays NEEDS_REVIEW.
  git(root, "update-ref", `refs/heads/${integration}`, handoffSha, base);
  await writeFile(join(root, "c.txt"), "c\n");
  git(root, "add", "c.txt");
  git(root, "commit", "-qm", "unrelated main work");
  const unintegratedSha = git(root, "rev-parse", "HEAD");
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: "22222222-3333-4444-8555-666666666666",
    repo_name: "test",
  });
  const ctx = {
    repoRoot: root,
    config,
    caller: "human",
    store: {
      inspect: async () => {
        throw new Error("no db");
      },
    },
  } as unknown as ServiceContext;
  return { dir, ctx, integration, handoffSha, unintegratedSha };
}

it("emits integration_drift only for a handoff already contained in integration", async () => {
  const { dir, ctx, integration, handoffSha, unintegratedSha } = await driftFixture();
  try {
    const hintsFor = (sha: string) =>
      sessionBriefHints(
        ctx,
        {
          graphRoots: [],
          integrationCandidates: [{ taskId: "task-drift", branch: integration, sha }],
        },
        { gitTimeoutMs: slow(10_000) },
      );
    const drift = await hintsFor(handoffSha);
    expect(drift.filter((h) => h.startsWith("integration_drift"))).toHaveLength(1);
    expect(drift.join(" ")).toContain("task task-drift is integrated but still NEEDS_REVIEW");
    const clean = await hintsFor(unintegratedSha);
    expect(clean.join(" ")).not.toContain("integration_drift");
    const missingRef = await sessionBriefHints(
      ctx,
      {
        graphRoots: [],
        integrationCandidates: [
          { taskId: "task-x", branch: "catenext/epic/none/integration", sha: handoffSha },
        ],
      },
      { gitTimeoutMs: slow(10_000) },
    );
    expect(missingRef.join(" ")).not.toContain("integration_drift");
  } finally {
    await rmTemp(dir);
  }
});

it("emits integration_moved when integration left the last approved SHA", async () => {
  const { dir, ctx, integration, unintegratedSha } = await driftFixture();
  try {
    const base = git(ctx.repoRoot, "rev-parse", "main~1");
    const approved = (sha: string | undefined) =>
      ({
        ...ctx,
        store: {
          inspect: async (fn: (db: unknown) => unknown) =>
            fn({
              exec: () => undefined,
              prepare: () => ({ get: () => (sha ? { sha } : undefined) }),
            }),
        },
      }) as unknown as ServiceContext;
    const hintsFor = (local: ServiceContext) =>
      sessionBriefHints(
        local,
        {
          graphRoots: [],
          integrationCandidates: [
            { taskId: "task-moved", branch: integration, sha: unintegratedSha },
          ],
        },
        { gitTimeoutMs: slow(10_000) },
      );
    // Integration tip (handoffSha) is not the approved base: fail-closed hint with recovery guidance.
    const moved = await hintsFor(approved(base));
    const movedText = moved.join(" ");
    expect(movedText).toContain(`integration_moved: ${integration}`);
    expect(movedText).toContain("task-moved");
    expect(movedText).toMatch(/inspect.*restore.*re-run/i);
    for (const h of moved) expect(h.length).toBeLessThanOrEqual(BRIEF_LIMITS.line);
    // Tip equals the last approved SHA: no hint.
    const tip = git(ctx.repoRoot, "rev-parse", integration);
    expect((await hintsFor(approved(tip))).join(" ")).not.toContain("integration_moved");
    // No approval history and no epic marker: unknown is not evidence.
    expect((await hintsFor(ctx)).join(" ")).not.toContain("integration_moved");
  } finally {
    await rmTemp(dir);
  }
});

it("does not start any Git scan when the signal is already aborted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catenext-hint-"));
  try {
    const controller = new AbortController();
    controller.abort();
    await expect(
      countPrunableWorktrees({
        root: dir,
        config: { project_id: "p", repo_name: "r", state_file: "x" },
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  } finally {
    await rmTemp(dir);
  }
});

it("emits context_drift hints for stale fingerprint, missing folder_map, and stale AGENTS.md prompts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catenext-ctx-drift-"));
  try {
    await mkdir(join(dir, "api"), { recursive: true });
    await writeFile(join(dir, "go.mod"), "module example.com/app\n");
    const answers = InitAnswersSchema.parse({
      schema_version: 1,
      locale: "en",
      work_style: "balanced",
      platforms: ["cursor"],
      persona_seed: "matched",
      stack: ["go"],
      commands: { test_scoped: ["go", "test", "./api/..."] },
      folder_map: [{ glob: "api/**", persona: "be" }],
      conventions: { commit: "conventional" },
      docs_index: [],
      confirmed: true,
    });
    const projectContext = await buildProjectContext(dir, answers);
    await writeFile(
      join(dir, AGENTS_MD),
      upsertAgentsBlock(null, projectContext, ["go"], generatorVersion()),
    );
    const makeCtx = (confirmed = true) =>
      ({
        repoRoot: dir,
        caller: "agent",
        config: CatenextConfigSchema.parse({
          schema_version: 1,
          project_id: "22222222-3333-4444-8555-666666666666",
          repo_name: "test",
          project_context: { ...projectContext, confirmed },
        }),
        store: {
          inspect: async () => undefined,
        },
      }) as unknown as ServiceContext;

    // 1. Clean repo matches fingerprint, folders, and prompt version -> no context_drift hint.
    expect(
      (await sessionBriefHints(makeCtx(), { graphRoots: [] })).filter((h) =>
        h.startsWith("context_drift:"),
      ),
    ).toEqual([]);

    // 2. Stale AGENTS.md version -> prompts drift hint.
    const currentAgents = upsertAgentsBlock(null, projectContext, ["go"], "0.0.0-stale");
    await writeFile(join(dir, AGENTS_MD), currentAgents);
    expect(await sessionBriefHints(makeCtx(), { graphRoots: [] })).toContain(
      "context_drift: generated prompts differ; run catenext sync --dry-run.",
    );

    // 3. Missing folder_map directory (with valid AGENTS.md version) -> folder_map reconfigure hint.
    await writeFile(
      join(dir, AGENTS_MD),
      upsertAgentsBlock(null, projectContext, ["go"], generatorVersion()),
    );
    await rename(join(dir, "api"), join(dir, "backend"));
    expect(await sessionBriefHints(makeCtx(), { graphRoots: [] })).toContain(
      "context_drift: repo context changed; run catenext init --reconfigure folder_map --answers <file>.",
    );

    // 4. Stale manifest fingerprint -> commands reconfigure hint.
    await rename(join(dir, "backend"), join(dir, "api"));
    await writeFile(join(dir, "go.mod"), "module example.com/app\ngo 1.23\n");
    expect(await sessionBriefHints(makeCtx(), { graphRoots: [] })).toContain(
      "context_drift: repo context changed; run catenext init --reconfigure commands --answers <file>.",
    );

    // 5. Unconfirmed project_context suppresses context_drift.
    expect(
      (await sessionBriefHints(makeCtx(false), { graphRoots: [] })).filter((h) =>
        h.startsWith("context_drift:"),
      ),
    ).toEqual([]);
  } finally {
    await rmTemp(dir);
  }
});

it("emits scope overlap, epic isolation, and missing --role hints while capping at BRIEF_LIMITS.hints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catenext-brief-other-"));
  const prevRole = process.env.CATENEXT_MCP_ROLE;
  process.env.CATENEXT_MCP_ROLE = "";
  try {
    const ctx = {
      repoRoot: dir,
      caller: "agent",
      config: CatenextConfigSchema.parse({
        schema_version: 1,
        project_id: "22222222-3333-4444-8555-666666666666",
        repo_name: "test",
        isolation: { mode: "epic", max_worktrees: 2 },
      }),
      store: { inspect: async () => undefined },
    } as unknown as ServiceContext;

    const hints = await sessionBriefHints(ctx, {
      graphRoots: [],
      scopeOverlaps: [
        { path: "src/a.ts", task_ids: ["t1", "t2"] },
        { path: "src/b.ts", task_ids: ["t1", "t2"] },
        { path: "src/c.ts", task_ids: ["t1", "t2"] },
        { path: "src/d.ts", task_ids: ["t1", "t2"] },
      ],
      plannedScopeOverlaps: [{ path: "src/p1.ts", task_ids: ["t3", "t4"] }],
    });
    expect(
      hints.some((h) =>
        h.includes(
          "Parallel scope_files overlap (4 across 2 tasks): src/a.ts, src/b.ts, src/c.ts, +1 more",
        ),
      ),
    ).toBe(true);
    expect(hints.some((h) => h.includes("Planned scope_files overlap (1): src/p1.ts"))).toBe(true);
    expect(hints.some((h) => h.startsWith("Epic isolation:"))).toBe(true);
    expect(hints.some((h) => h.includes("MCP launched without --role"))).toBe(true);

    const inplaceHints = await sessionBriefHints(
      {
        ...ctx,
        config: CatenextConfigSchema.parse({
          schema_version: 2,
          project_id: "22222222-3333-4444-8555-666666666666",
          repo_name: "test",
          isolation: { mode: "inplace" },
        }),
      } as unknown as ServiceContext,
      { graphRoots: [] },
    );
    expect(inplaceHints).toContain(
      "Inplace isolation: up to 2 disjoint coding tasks in parallel on a per-epic branch (same epic only); no worktrees.",
    );

    const inplaceSerialCurrentHints = await sessionBriefHints(
      {
        ...ctx,
        config: CatenextConfigSchema.parse({
          schema_version: 2,
          project_id: "22222222-3333-4444-8555-666666666666",
          repo_name: "test",
          isolation: { mode: "inplace", max_parallel: 1, epic_branch: false },
        }),
      } as unknown as ServiceContext,
      { graphRoots: [] },
    );
    expect(inplaceSerialCurrentHints).toContain(
      "Inplace isolation: one coding task at a time on the current branch; no worktrees.",
    );
  } finally {
    if (prevRole === undefined) delete process.env.CATENEXT_MCP_ROLE;
    else process.env.CATENEXT_MCP_ROLE = prevRole;
    await rmTemp(dir);
  }
});

it(
  "caches git worktree registration, marker, and branch tip lookups within one sessionBriefHints call",
  async () => {
    const { dir, ctx, handoffSha } = await driftFixture();
    try {
      const epicA = "33333333-4444-4555-8666-777777777771";
      const epicB = "33333333-4444-4555-8666-777777777772";
      const branchA = epicIntegrationBranch(epicA);
      const branchB = epicIntegrationBranch(epicB);
      await ensureEpicWorktree(ctx.repoRoot, {
        config: ctx.config,
        epicId: epicA,
        baseBranch: "main",
        path: join(dir, "epic-a"),
      });
      await ensureEpicWorktree(ctx.repoRoot, {
        config: ctx.config,
        epicId: epicB,
        baseBranch: "main",
        path: join(dir, "epic-b"),
      });
      const localCtx = {
        ...ctx,
        store: {
          inspect: async () => undefined,
        },
      } as unknown as ServiceContext;

      const regSpy = vi.spyOn(gitParsers, "readGitWorktreeRegistrations");
      const markerSpy = vi.spyOn(worktreeCreate, "readManagedCheckout");
      const gitSpy = vi.spyOn(gitParsers, "runGit");

      await sessionBriefHints(
        localCtx,
        {
          graphRoots: [],
          integrationCandidates: [
            { taskId: "t1", branch: branchA, sha: handoffSha },
            { taskId: "t2", branch: branchA, sha: handoffSha },
            { taskId: "t3", branch: branchB, sha: handoffSha },
          ],
        },
        { gitTimeoutMs: slow(10_000) },
      );

      // Shared across all integration candidates AND countPrunableWorktrees/readWorktreeInventory.
      const rootRegCalls = regSpy.mock.calls.filter(([cwd]) => cwd === ctx.repoRoot);
      expect(rootRegCalls).toHaveLength(1);
      // Two linked worktrees scanned once across both branchA and branchB candidates.
      expect(markerSpy).toHaveBeenCalledTimes(2);
      // rev-parse tip check runs once per unique branch (branchA + branchB).
      const revParseCalls = gitSpy.mock.calls.filter(([, args]) => args[0] === "rev-parse");
      expect(revParseCalls).toHaveLength(2);
    } finally {
      await rmTemp(dir);
    }
  },
  slow(30_000),
);
