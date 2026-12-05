import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { LOCK_LEASE_MS } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as worktreeStatus from "../worktrees/index.js";
import { LocalService } from "./index.js";
import {
  createServiceContext,
  handoff,
  heads,
  plan,
  readTaskJsonField,
  start,
  testSecret,
} from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService lease hashing", () => {
  it("menyimpan hash di state, menerima token plaintext claim, menolak token/hash palsu", async () => {
    const { id } = await ctx.draft([plan("hashed")]);
    await ctx.manage("approve_plan", id("hashed"));
    const { lease_id } = await ctx.service.callTool("claim_task", { task_id: id("hashed") });
    expect(lease_id).not.toMatch(/^sha256\./);

    const stored = readTaskJsonField(
      ctx.service.stateFile,
      ctx.config.project_id,
      id("hashed"),
      "lease_json",
    )?.id as string | undefined;
    expect(stored).toMatch(/^sha256\.[0-9a-f]{64}$/);
    expect(stored).not.toBe(lease_id);

    await expect(ctx.service.callTool("get_ready_tasks", { lease_id })).resolves.toMatchObject({
      tasks: [],
    });
    await expect(
      ctx.service.callTool("release_task", { task_id: id("hashed"), lease_id }),
    ).resolves.toMatchObject({ status: "TODO" });

    const again = await ctx.service.callTool("claim_task", { task_id: id("hashed") });
    const storedAgain = readTaskJsonField(
      ctx.service.stateFile,
      ctx.config.project_id,
      id("hashed"),
      "lease_json",
    )?.id as string | undefined;
    if (storedAgain === undefined) throw new Error("Missing hashed lease in state");
    expect(storedAgain).toMatch(/^sha256\.[0-9a-f]{64}$/);
    await expect(
      ctx.service.callTool("release_task", {
        task_id: id("hashed"),
        lease_id: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "not_lock_holder" });
    // Hash di state bukan UUID: input schema menolak sebelum sampai held().
    await expect(
      ctx.service.callTool("release_task", {
        task_id: id("hashed"),
        lease_id: storedAgain,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      ctx.service.callTool("release_task", {
        task_id: id("hashed"),
        lease_id: again.lease_id,
      }),
    ).resolves.toMatchObject({ status: "TODO" });
  });

  it("menyimpan hash review lease dan menolak submit dengan token palsu", async () => {
    const { id } = await ctx.draft([plan("revhash")]);
    const task_id = id("revhash");
    await ctx.manage("approve_plan", task_id);
    const { lease_id: claimLease } = await ctx.service.callTool("claim_task", { task_id });
    await ctx.service.callTool("complete_handoff", {
      lease_id: claimLease,
      task_id,
      handoff_summary: handoff({
        pull_request: {
          url: "https://github.com/example/ctx.repo/pull/7",
          head_sha: heads.current,
          base_branch: "main",
        },
      }),
    });

    const claimed = await ctx.service.callTool("review_pull_request", {
      request: { action: "claim", task_id },
    });
    if (!("lease_id" in claimed)) throw new Error("Missing review lease");
    expect(claimed.lease_id).not.toMatch(/^sha256\./);

    const review = readTaskJsonField(
      ctx.service.stateFile,
      ctx.config.project_id,
      task_id,
      "review_json",
    );
    const stored = (review?.lease as { id?: string } | undefined)?.id;
    if (stored === undefined) throw new Error("Missing hashed review lease in state");
    expect(stored).toMatch(/^sha256\.[0-9a-f]{64}$/);
    expect(stored).not.toBe(claimed.lease_id);

    expect(
      await ctx.service.callTool("review_pull_request", {
        request: {
          action: "submit",
          task_id,
          head_sha: heads.current,
          lease_id: randomUUID(),
          decision: "request_changes",
          feedback: "Token palsu tidak boleh lolos.",
        },
      }),
    ).toMatchObject({ warning: expect.stringContaining("lease atau head SHA") });
    await expect(
      ctx.service.callTool("review_pull_request", {
        request: {
          action: "submit",
          task_id,
          head_sha: heads.current,
          lease_id: stored,
          decision: "request_changes",
          feedback: "Hash dari state tidak boleh dipakai sebagai token.",
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    expect(
      await ctx.service.callTool("review_pull_request", {
        request: {
          action: "submit",
          task_id,
          head_sha: heads.current,
          lease_id: claimed.lease_id,
          decision: "request_changes",
          feedback: "Perbaiki dulu sebelum approve.",
        },
      }),
    ).toMatchObject({ status: "REVISION_REQUESTED" });
  });
});

describe("LocalService lease expiry", () => {
  it("menerima handoff terlambat dari holder lama selama belum ada claim baru", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { id } = await ctx.draft([plan("late")]);
    await ctx.manage("approve_plan", id("late"));
    const { lease_id } = await ctx.service.callTool("claim_task", { task_id: id("late") });
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    await expect(
      ctx.service.callTool("complete_handoff", {
        lease_id,
        task_id: id("late"),
        handoff_summary: handoff(),
      }),
    ).resolves.toMatchObject({ status: "NEEDS_REVIEW" });
  });

  it("menolak handoff dengan lease_id lama setelah task diambil ulang", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { id } = await ctx.draft([plan("reclaim")]);
    await ctx.manage("approve_plan", id("reclaim"));
    const old = await ctx.service.callTool("claim_task", { task_id: id("reclaim") });
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const fresh = await ctx.service.callTool("claim_task", { task_id: id("reclaim") });
    expect(fresh.lease_id).not.toBe(old.lease_id);
    await expect(
      ctx.service.callTool("complete_handoff", {
        lease_id: old.lease_id,
        task_id: id("reclaim"),
        handoff_summary: handoff(),
      }),
    ).rejects.toMatchObject({ code: "not_lock_holder" });
  });

  it("menyaring lease kedaluwarsa di session_brief dan get_project_board serta menyimpan worktree_path/base_branch", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const mono = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
    const { id } = await ctx.draft([plan("wt")], mono);
    await ctx.manage("approve_plan", id("wt"), {}, mono);

    // Path mengandung pola mirip token agar teruji tidak tersensor oleh scrubber.
    const worktreePath = `/tmp/worktrees/wt-${testSecret}`;
    const sessionId = randomUUID();
    await mono.callTool("claim_task", {
      task_id: id("wt"),
      worktree: {
        session_id: sessionId,
        branch: "feat/wt",
        worktree_path: worktreePath,
        base_branch: "main",
      },
    });

    const storedLease = readTaskJsonField(
      mono.stateFile,
      ctx.config.project_id,
      id("wt"),
      "lease_json",
    );
    expect(storedLease?.worktree).toEqual({
      session: sessionId,
      worktree_path: worktreePath,
      base_branch: "main",
    });

    const activeBrief = await mono.callTool("session_brief", {});
    expect(activeBrief.lines.filter((line) => line.kind === "worktree")).toMatchObject([
      {
        task_id: id("wt"),
        text: expect.stringContaining(
          "feat/wt (base=main) · path=/tmp/worktrees/wt-[REDACTED:github_token]",
        ),
      },
    ]);
    expect(await mono.callTool("get_project_board", {})).toMatchObject({
      tasks: [{ id: id("wt"), locked_by_repo: "be" }],
    });

    // Setelah lease kedaluwarsa: bukan locked_by_repo, tapi brief menandainya STALE(expired).
    clock.mockReturnValue(start + LOCK_LEASE_MS + 1);
    const expiredBrief = await mono.callTool("session_brief", {});
    expect(expiredBrief.lines.filter((line) => line.kind === "worktree")).toMatchObject([
      {
        task_id: id("wt"),
        lease_state: "expired",
        text: expect.stringContaining("STALE(expired)"),
      },
    ]);
    expect(await mono.callTool("get_project_board", {})).toMatchObject({
      tasks: [{ id: id("wt"), status: "IN_PROGRESS" }],
    });
    expect((await mono.callTool("get_project_board", {})).tasks[0]?.locked_by_repo).toBeUndefined();
  });

  it("allows another claim to commit while session_brief awaits its worktree hint", async () => {
    const mono = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
    const { id } = await ctx.draft([plan("first"), plan("second"), plan("parallel")], mono);
    const claim = (ref: string, client = mono) =>
      client.callTool("claim_task", {
        task_id: id(ref),
        worktree: { session_id: randomUUID(), branch: `feat/${ref}` },
      });
    for (const ref of ["first", "second", "parallel"]) {
      await ctx.manage("approve_plan", id(ref), {}, mono);
    }
    await claim("first");
    await claim("second");

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let finish!: (overlaps: worktreeStatus.WorktreeFileOverlap[]) => void;
    const pendingHint = new Promise<worktreeStatus.WorktreeFileOverlap[]>((resolve) => {
      finish = resolve;
    });
    const scanner = vi.spyOn(worktreeStatus, "readWorktreeOverlapHint").mockImplementation(() => {
      markStarted();
      return pendingHint;
    });
    const pendingBrief = mono.callTool("session_brief", {});
    try {
      await Promise.race([
        started,
        pendingBrief.then(() => {
          throw new Error("Brief returned before the scanner started");
        }),
      ]);
      await expect(access(`${mono.stateFile}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
      expect(scanner).toHaveBeenCalledWith(ctx.root, [
        {
          task_id: id("first"),
          branch: "feat/first",
          baseBranch: null,
          persona: null,
          worktreePaths: [],
        },
        {
          task_id: id("second"),
          branch: "feat/second",
          baseBranch: null,
          persona: null,
          worktreePaths: [],
        },
      ]);
      const other = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
      await expect(claim("parallel", other)).resolves.toMatchObject({
        task: { id: id("parallel"), status: "IN_PROGRESS" },
      });
    } finally {
      finish([{ file: "shared.ts", worktrees: ["first", "second"] }]);
      await pendingBrief;
    }
    expect(await pendingBrief).toMatchObject({
      ready_count: 1,
      hints: [expect.stringContaining("Worktree file overlap detected (1): shared.ts")],
    });

    scanner.mockRejectedValue(new Error("Git unavailable"));
    const failedHint = await mono.callTool("session_brief", {});
    expect(failedHint.ready_count).toBe(0);
    expect(failedHint.hints).toBeUndefined();
  });

  it("mengisi integrated_commit pada dependency handoff bila tersedia di state dan memigrasikan DB lama", async () => {
    const { id } = await ctx.draft([plan("up"), plan("down", { depends_on: ["up"] })]);
    await ctx.manage("approve_plan", id("up"));
    await ctx.manage("approve_plan", id("down"));
    const claim = await ctx.service.callTool("claim_task", { task_id: id("up") });
    await ctx.service.callTool("complete_handoff", {
      lease_id: claim.lease_id,
      task_id: id("up"),
      handoff_summary: handoff(),
    });
    await ctx.manage("approve", id("up"));

    const integrated = { branch: "main", sha: heads.next };
    const db = new DatabaseSync(ctx.service.stateFile);
    try {
      db.prepare("UPDATE tasks SET integrated_commit_json = ? WHERE project_id = ? AND id = ?").run(
        JSON.stringify(integrated),
        ctx.config.project_id,
        id("up"),
      );
    } finally {
      db.close();
    }

    const context = await ctx.service.callTool("get_project_context", {});
    expect(context.recent_handoffs).toMatchObject([
      { task_id: id("up"), integrated_commit: integrated },
    ]);
    const downClaim = await ctx.service.callTool("claim_task", { task_id: id("down") });
    expect(downClaim.dependencies).toMatchObject([
      { task_id: id("up"), integrated_commit: integrated },
    ]);
    await ctx.service.callTool("release_task", {
      task_id: id("down"),
      lease_id: downClaim.lease_id,
    });

    // Revisi menghapus integrated_commit lama agar tidak usang.
    await ctx.manage("request_revision", id("up"), { feedback: "Perlu perbaikan kontrak." });
    expect(
      readTaskJsonField(
        ctx.service.stateFile,
        ctx.config.project_id,
        id("up"),
        "integrated_commit_json",
      ),
    ).toBeUndefined();
  });

  it("uses config.lease.ttl_minutes for claim, tick renewal, and review claim", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const customMs = 5 * 60 * 1000;
    const customSvc = new LocalService(ctx.root, { ...ctx.config, lease: { ttl_minutes: 5 } });
    const { id } = await ctx.draft([plan("ttl")], customSvc);
    await ctx.manage("approve_plan", id("ttl"), {}, customSvc);

    const claim = await customSvc.callTool("claim_task", { task_id: id("ttl") });
    expect(claim.lease_expires_at).toBe(new Date(start + customMs).toISOString());

    clock.mockReturnValue(start + 60_000);
    await customSvc.callTool("get_ready_tasks", { lease_id: claim.lease_id });
    const renewed = readTaskJsonField(
      customSvc.stateFile,
      ctx.config.project_id,
      id("ttl"),
      "lease_json",
    );
    expect(renewed?.expiresAt).toBe(new Date(start + 60_000 + customMs).toISOString());

    await customSvc.callTool("complete_handoff", {
      lease_id: claim.lease_id,
      task_id: id("ttl"),
      handoff_summary: handoff({
        pull_request: {
          url: "https://github.com/example/ctx.repo/pull/8",
          head_sha: heads.current,
          base_branch: "main",
        },
      }),
    });
    const revClaim = await customSvc.callTool("review_pull_request", {
      request: { action: "claim", task_id: id("ttl") },
    });
    if (!("lease_expires_at" in revClaim)) throw new Error("Missing review lease_expires_at");
    expect(revClaim.lease_expires_at).toBe(new Date(start + 60_000 + customMs).toISOString());
  });
});
