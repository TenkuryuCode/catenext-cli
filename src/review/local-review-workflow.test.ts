import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Persona } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalServiceError } from "../core/errors.js";
import type { LocalProject, LocalReview, LocalTask } from "../core/state.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  enrichReviewResult,
  offlineReview,
  prepareReviewPullRequest,
  resolveRepoDefaultBranch,
  reviewPullRequest,
  reviseTask,
} from "./workflow.js";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const ISO = new Date(NOW).toISOString();

function makeTask(overrides: Partial<LocalTask> = {}): LocalTask {
  return {
    id: randomUUID(),
    epicId: randomUUID(),
    title: "Reviewable task",
    instruction: "Implement feature",
    status: "NEEDS_REVIEW",
    dependencies: [],
    target: "be",
    role: "backend",
    persona: "dev",
    position: 0,
    requiresApproval: true,
    revision: 0,
    stale: false,
    handoff: {
      files_modified: ["src/index.ts"],
      key_decisions: ["Keep clean"],
      notes_for_next_agent: "Please inspect edge cases",
      verification_command: "pnpm test",
      git_branch: "feat/review",
      last_commit_hash: HEAD_A,
      pull_request: {
        url: "https://github.com/org/repo/pull/1",
        base_branch: "main",
        head_sha: HEAD_A,
      },
    },
    ...overrides,
  };
}

function makeReview(overrides: Partial<LocalReview> = {}): LocalReview {
  return {
    ref: {
      url: "https://github.com/org/repo/pull/1",
      base_branch: "main",
      head_sha: HEAD_A,
    },
    repo: "be",
    author: "dev",
    updatedAt: ISO,
    approvedLocally: false,
    ...overrides,
  };
}

function makeWorkflow(
  tasksList: LocalTask[],
  opts: {
    repoRoot?: string;
    repo?: string;
    now?: number;
    personas?: Persona[];
    overrides?: { default_role?: string; default_agent_alias?: string };
  } = {},
) {
  const personas: Persona[] = opts.personas ?? [
    { alias: "dev", role: "backend", rules: [], repos: ["be"] },
    { alias: "rev", role: "reviewer", rules: [], repos: ["be"] },
    { alias: "rev-other", role: "reviewer", rules: [], repos: ["fe"] },
  ];
  const project: LocalProject = {
    repos: ["be", "fe"],
    epics: [{ id: tasksList[0]?.epicId ?? randomUUID(), title: "Epic", description: null }],
    personas,
    tasks: tasksList,
    documents: [],
    permissions: [],
    workspace_roots: [],
    session_prefs: {},
    platform_setup: [],
  };
  const tasks = new Map(tasksList.map((t) => [t.id, t]));
  const dirty = vi.fn();
  const recordEvent = vi.fn();
  return {
    project,
    tasks,
    dirty,
    recordEvent,
    ctx: {
      project,
      tasks,
      repoRoot: opts.repoRoot ?? "/nonexistent-repo-root",
      repo: opts.repo ?? "be",
      overrides: opts.overrides,
      now: opts.now ?? NOW,
      iso: new Date(opts.now ?? NOW).toISOString(),
      personaForAlias: (alias: string) => {
        const found = personas.find((p) => p.alias === alias);
        if (!found) throw new LocalServiceError("persona_not_found", `Missing ${alias}`);
        return found;
      },
      dirty,
      recordEvent,
    },
  };
}

function baseHandoff() {
  const handoff = makeTask().handoff;
  if (!handoff) throw new Error("makeTask() must include a handoff");
  return handoff;
}

describe("local-review-workflow", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(tempDirs.splice(0).map((dir) => rmTemp(dir)));
  });

  describe("reviewPullRequest list", () => {
    it("filters by repo, status, decision, and applies limit including <= 0", () => {
      const pending1 = makeTask({ title: "Pending 1", review: makeReview() });
      const pending2 = makeTask({ title: "Pending 2", review: makeReview() });
      const decided = makeTask({
        title: "Decided",
        review: makeReview({
          decision: { value: "approve", reviewer: "rev", feedback: "LGTM" },
        }),
      });
      const wrongRepo = makeTask({
        title: "Other repo",
        review: makeReview({ repo: "fe" }),
      });
      const wrongStatus = makeTask({ status: "DONE", review: makeReview() });

      const { ctx } = makeWorkflow([pending1, pending2, decided, wrongRepo, wrongStatus]);

      const all = reviewPullRequest({ action: "list", limit: 10 }, ctx);
      expect(all).toEqual({
        reviews: [
          expect.objectContaining({ task_id: pending1.id }),
          expect.objectContaining({ task_id: pending2.id }),
        ],
      });

      expect(reviewPullRequest({ action: "list", limit: 1 }, ctx)).toEqual({
        reviews: [expect.objectContaining({ task_id: pending1.id })],
      });
      expect(reviewPullRequest({ action: "list", limit: 0 }, ctx)).toEqual({ reviews: [] });
      expect(reviewPullRequest({ action: "list", limit: -3 }, ctx)).toEqual({ reviews: [] });
    });
  });

  describe("reviewPullRequest guards and refresh", () => {
    it("throws not_found or review_not_pending for missing/wrong-repo/non-review tasks", () => {
      const noReview = makeTask({ review: undefined });
      const wrongRepo = makeTask({ review: makeReview({ repo: "fe" }) });
      const todoTask = makeTask({ status: "TODO", review: makeReview() });
      const { ctx } = makeWorkflow([noReview, wrongRepo, todoTask]);

      expect(() =>
        reviewPullRequest({ action: "refresh", task_id: randomUUID() }, ctx),
      ).toThrowError(expect.objectContaining({ code: "not_found" }));
      expect(() => reviewPullRequest({ action: "list", limit: 0 }, ctx)).not.toThrow();
      expect(() =>
        reviewPullRequest({ action: "refresh", task_id: wrongRepo.id }, ctx),
      ).toThrowError(expect.objectContaining({ code: "not_found" }));
      expect(() =>
        reviewPullRequest({ action: "refresh", task_id: todoTask.id }, ctx),
      ).toThrowError(expect.objectContaining({ code: "review_not_pending" }));
    });

    it("refresh reads handoff-only task without a review record (regression: Review tidak ditemukan)", () => {
      const noReview = makeTask({ review: undefined });
      const noPr = makeTask({
        review: undefined,
        handoff: { ...baseHandoff(), pull_request: undefined },
      });
      const shortHash = makeTask({
        review: undefined,
        handoff: { ...baseHandoff(), pull_request: undefined, last_commit_hash: "abc1234" },
      });
      const noHandoff = makeTask({ review: undefined, handoff: undefined });
      const { ctx, dirty } = makeWorkflow([noReview, noPr, shortHash, noHandoff]);

      const viaPr = reviewPullRequest({ action: "refresh", task_id: noReview.id }, ctx);
      expect(viaPr).toMatchObject({ task_id: noReview.id, status: "NEEDS_REVIEW" });
      expect((viaPr as { review: { head_sha: string } }).review.head_sha).toBe(HEAD_A);
      const viaCommit = reviewPullRequest({ action: "refresh", task_id: noPr.id }, ctx);
      expect((viaCommit as { review: { head_sha: string; stage: string } }).review).toMatchObject({
        head_sha: HEAD_A,
        stage: "awaiting_review",
      });
      for (const t of [shortHash, noHandoff])
        expect(() => reviewPullRequest({ action: "refresh", task_id: t.id }, ctx)).toThrowError(
          expect.objectContaining({ code: "not_found" }),
        );
      expect(noReview.review).toBeUndefined();
      expect(dirty).not.toHaveBeenCalled();
    });

    it("refresh synthetic review uses repo default branch, falling back to main", async () => {
      const repoDir = await mkdtemp(join(tmpdir(), "catenext-rev-default-"));
      tempDirs.push(repoDir);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, stdio: ["ignore", "pipe", "pipe"] });
      git("init", "-b", "trunk");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      await writeFile(join(repoDir, "a.txt"), "x\n");
      git("add", ".");
      git("commit", "-m", "init");
      git("branch", "master");
      git("checkout", "-b", "feat/x");
      const mk = () =>
        makeTask({
          review: undefined,
          handoff: { ...baseHandoff(), pull_request: undefined },
        });
      const t1 = mk();
      const withRepo = makeWorkflow([t1], { repoRoot: repoDir });
      const r1 = reviewPullRequest({ action: "refresh", task_id: t1.id }, withRepo.ctx) as {
        review: { base_branch: string };
      };
      expect(r1.review.base_branch).toBe("master");
      const t2 = mk();
      const noRepo = makeWorkflow([t2]);
      const r2 = reviewPullRequest({ action: "refresh", task_id: t2.id }, noRepo.ctx) as {
        review: { base_branch: string };
      };
      expect(r2.review.base_branch).toBe("main");
    });

    it("resolveRepoDefaultBranch spawns the resolved absolute git and falls back to main", () => {
      const calls: Array<{ bin: unknown; shell: unknown }> = [];
      const exec = ((bin: string, args: string[], opts: { shell?: boolean }) => {
        calls.push({ bin, shell: opts.shell });
        if (args[0] === "symbolic-ref") throw new Error("no origin");
        if (args.includes("refs/heads/main^{commit}")) throw new Error("no main");
        return "abc\n";
      }) as unknown as typeof execFileSync;
      const branch = resolveRepoDefaultBranch("/repo", {
        resolveGit: () => "/usr/bin/git",
        exec,
      });
      expect(branch).toBe("master");
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c.bin === "/usr/bin/git" && c.shell === false)).toBe(true);

      const never = vi.fn();
      expect(
        resolveRepoDefaultBranch("/repo", {
          resolveGit: () => null,
          exec: never as unknown as typeof execFileSync,
        }),
      ).toBe("main");
      expect(never).not.toHaveBeenCalled();
      expect(
        resolveRepoDefaultBranch("/repo", {
          resolveGit: () => {
            throw new Error("boom");
          },
        }),
      ).toBe("main");
    });

    it("detects stale_commit on refresh and builds review_context_pack from real git repo", async () => {
      const repoDir = await mkdtemp(join(tmpdir(), "catenext-rev-wf-"));
      tempDirs.push(repoDir);
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: repoDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      await mkdir(join(repoDir, "src"), { recursive: true });
      await writeFile(join(repoDir, "src/index.ts"), "export const v = 1;\n");
      git("add", ".");
      git("commit", "-m", "init");
      git("checkout", "-b", "feat/review");
      await writeFile(join(repoDir, "src/index.ts"), "export const v = 2;\n");
      git("add", ".");
      git("commit", "-m", "feat");
      const headSha = git("rev-parse", "HEAD");

      const task = makeTask({
        scope_files: ["src/index.ts"],
        handoff: {
          files_modified: ["src/index.ts"],
          key_decisions: ["Bump v to 2"],
          notes_for_next_agent: "Check diff",
          verification_command: "pnpm test",
          git_branch: "feat/review",
          last_commit_hash: headSha,
          pull_request: {
            base_branch: "main",
            head_sha: headSha,
          },
        },
        review: makeReview({
          ref: { base_branch: "main", head_sha: headSha },
        }),
      });
      const { ctx } = makeWorkflow([task], { repoRoot: repoDir });

      expect(
        reviewPullRequest({ action: "refresh", task_id: task.id, head_sha: HEAD_B }, ctx),
      ).toMatchObject({
        stale_commit: true,
        warning: expect.stringContaining(offlineReview),
      });

      const packed = reviewPullRequest(
        {
          action: "refresh",
          task_id: task.id,
          include_context: true,
          compact: true,
        },
        ctx,
      );
      expect(packed).toMatchObject({
        notice: offlineReview,
        byte_length: expect.any(Number),
        review_context_pack: {
          task_id: task.id,
          head_sha: headSha,
          diff_meta: { source: "git_diff" },
        },
      });
    });

    it("prepareReviewPullRequest + enrichReviewResult produces identical ReviewContextPack outside the transaction", async () => {
      const repoDir = await mkdtemp(join(tmpdir(), "catenext-rev-prep-"));
      tempDirs.push(repoDir);
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: repoDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      await mkdir(join(repoDir, "src"), { recursive: true });
      await writeFile(join(repoDir, "src/index.ts"), "export const v = 1;\n");
      git("add", ".");
      git("commit", "-m", "init");
      git("checkout", "-b", "feat/review");
      await writeFile(join(repoDir, "src/index.ts"), "export const v = 2;\nexport const ok = 1;\n");
      git("add", ".");
      git("commit", "-m", "feat");
      const headSha = git("rev-parse", "HEAD");

      const makeTargetTask = () =>
        makeTask({
          scope_files: ["src/index.ts"],
          handoff: {
            files_modified: ["src/index.ts"],
            key_decisions: ["Bump v to 2"],
            notes_for_next_agent: "Check diff",
            verification_command: "pnpm test",
            git_branch: "feat/review",
            last_commit_hash: headSha,
            pull_request: {
              base_branch: "main",
              head_sha: headSha,
            },
          },
          review: makeReview({
            ref: { base_branch: "main", head_sha: headSha },
          }),
        });

      const syncTask = makeTargetTask();
      const asyncTask = makeTask({ ...makeTargetTask(), id: syncTask.id, epicId: syncTask.epicId });
      const { ctx: syncCtx } = makeWorkflow([syncTask], { repoRoot: repoDir });
      const { ctx: asyncCtx } = makeWorkflow([asyncTask], { repoRoot: "/nonexistent-inside-tx" });

      // Refresh comparison (non-compact & compact)
      for (const compact of [false, true]) {
        const expected = reviewPullRequest(
          { action: "refresh", task_id: syncTask.id, include_context: true, compact },
          syncCtx,
        );
        const prepared = prepareReviewPullRequest(
          { action: "refresh", task_id: asyncTask.id, include_context: true, compact },
          asyncCtx,
        );
        expect(prepared.contextSnapshot).toBeDefined();
        expect(prepared.result).not.toHaveProperty("review_context_pack");
        const enriched = await enrichReviewResult(prepared, repoDir);
        expect(enriched).toEqual(expected);
      }
    });
  });

  describe("reviseTask", () => {
    it("resets review state, increments revision, clears integrated_commit, and preserves handoff", () => {
      const task = makeTask({
        status: "NEEDS_REVIEW",
        revision: 0,
        integrated_commit: { branch: "main", sha: HEAD_A },
        review: makeReview({
          approvedLocally: true,
          decision: { value: "approve", reviewer: "rev", feedback: "Old" },
        }),
      });
      const updated = reviseTask(task, [task], "Needs fixes", "2026-01-02T00:00:00.000Z");
      expect(updated).toEqual([]);
      expect(task.status).toBe("REVISION_REQUESTED");
      expect(task.revision).toBe(1);
      expect(task.feedback).toBe("Needs fixes");
      expect(task.integrated_commit).toBeUndefined();
      expect(task.handoff).toBeDefined();
      expect(task.review?.decision).toBeUndefined();
      expect(task.review?.approvedLocally).toBe(false);
      expect(task.review?.updatedAt).toBe("2026-01-02T00:00:00.000Z");
    });

    it("throws invalid_transition for non-revisable statuses", () => {
      const todo = makeTask({ status: "TODO" });
      expect(() => reviseTask(todo, [todo], "Nope", ISO)).toThrowError(
        expect.objectContaining({ code: "invalid_transition" }),
      );
    });

    it("BFS marks active/done descendants stale, skips DRAFT/TODO while traversing to grandchildren, and is cycle-safe", () => {
      const rootTask = makeTask({ status: "DONE" });
      const childInProgress = makeTask({
        status: "IN_PROGRESS",
        dependencies: [rootTask.id],
      });
      const childDraft = makeTask({
        status: "DRAFT",
        dependencies: [rootTask.id],
      });
      const childTodo = makeTask({
        status: "TODO",
        dependencies: [rootTask.id],
      });
      const grandFromTodo = makeTask({
        status: "DONE",
        dependencies: [childTodo.id],
      });
      const grandFromDraft = makeTask({
        status: "NEEDS_REVIEW",
        dependencies: [childDraft.id],
      });
      // Introduce a cycle back to rootTask and between descendants to verify cycle safety.
      rootTask.dependencies = [grandFromTodo.id];
      childInProgress.dependencies.push(grandFromDraft.id);

      const all = [rootTask, childInProgress, childDraft, childTodo, grandFromTodo, grandFromDraft];
      const staleIds = reviseTask(rootTask, all, "Re-open upstream", ISO);

      expect(staleIds.sort()).toEqual(
        [childInProgress.id, grandFromTodo.id, grandFromDraft.id].sort(),
      );
      expect(childInProgress.stale).toBe(true);
      expect(grandFromTodo.stale).toBe(true);
      expect(grandFromDraft.stale).toBe(true);
      expect(childDraft.stale).toBe(false);
      expect(childTodo.stale).toBe(false);
    });
  });

  describe("secret scrubbing", () => {
    it("scrubs secrets from reviewEntry title, base_branch, and notes_for_next_agent", () => {
      const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234";
      const task = makeTask({
        title: `Fix leak ${token} in auth`,
        handoff: {
          files_modified: ["src/index.ts"],
          key_decisions: ["Keep clean"],
          notes_for_next_agent: `Check token ${token} before merge ${"x".repeat(160)}`,
          verification_command: "pnpm test",
          git_branch: "feat/review",
          last_commit_hash: HEAD_A,
          pull_request: {
            url: "https://github.com/org/repo/pull/1",
            base_branch: `release/${token}`,
            head_sha: HEAD_A,
          },
        },
        review: makeReview({
          ref: {
            url: "https://github.com/org/repo/pull/1",
            base_branch: `release/${token}`,
            head_sha: HEAD_A,
          },
        }),
      });

      const { ctx } = makeWorkflow([task]);

      const listed = reviewPullRequest({ action: "list", limit: 10 }, ctx);
      expect(JSON.stringify(listed)).not.toContain(token);
      if (!("reviews" in listed)) throw new Error("expected reviews list");
      expect(listed.reviews[0]).toMatchObject({
        title: "Fix leak [REDACTED:github_token] in auth",
        review: { base_branch: "release/[REDACTED:github_token]" },
      });

      const refreshed = reviewPullRequest({ action: "refresh", task_id: task.id }, ctx);
      expect(JSON.stringify(refreshed)).not.toContain(token);
      expect(refreshed).toMatchObject({
        title: "Fix leak [REDACTED:github_token] in auth",
        review: { base_branch: "release/[REDACTED:github_token]" },
      });

      const compact = reviewPullRequest(
        { action: "refresh", task_id: task.id, compact: true },
        ctx,
      );
      expect(JSON.stringify(compact)).not.toContain(token);
    });
  });
});
