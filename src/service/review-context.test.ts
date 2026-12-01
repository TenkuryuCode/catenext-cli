import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_LEASE_MS } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { LocalService } from "./index.js";
import { createServiceContext, handoff, heads, plan, start, testSecret } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService reviews and context", () => {
  it(
    "records PR review locally, refuses stale lease/SHA and never asserts remote merge",
    async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
      await ctx.service.callTool("upsert_persona", {
        alias: "qori",
        role: "reviewer",
        repos: ["be"],
      });
      await ctx.service.callTool("upsert_persona", {
        alias: "reviewer-two",
        role: "reviewer",
        repos: ["be"],
      });
      const { id } = await ctx.draft([plan("pr")]);
      const task_id = id("pr");
      const agent = new LocalService(ctx.root, ctx.config, "agent");
      const review = (request: Record<string, unknown>) =>
        agent.callTool("review_pull_request", { request: { task_id, ...request } });
      const pr = {
        url: "https://github.com/example/ctx.repo/pull/42",
        head_sha: heads.current,
        base_branch: "main",
      };
      await ctx.manage("approve_plan", task_id);
      const { lease_id: qoriLease } = await ctx.service.callTool("claim_task", {
        task_id,
        agent_alias: "qori",
      });
      await ctx.service.callTool("complete_handoff", {
        lease_id: qoriLease,
        task_id,
        handoff_summary: handoff({ pull_request: pr }),
      });
      expect(await review({ action: "list" })).toMatchObject({
        reviews: [{ task_id, review: { stage: "awaiting_review", merge_sha: null } }],
      });
      await expect(review({ action: "claim", agent_alias: "qori" })).rejects.toMatchObject({
        code: "self_review",
      });
      const first = await review({ action: "claim", agent_alias: "reviewer-two" });
      expect(first).toMatchObject({
        review: { stage: "in_review", reviewer: "reviewer-two" },
        notice: expect.any(String),
      });
      expect(first).not.toHaveProperty("warning");
      if (!("lease_id" in first)) throw new Error("Missing review lease");
      expect(await review({ action: "claim" })).not.toHaveProperty("lease_id");
      expect(
        await review({
          action: "submit",
          lease_id: first.lease_id,
          head_sha: heads.next,
          decision: "approve",
          feedback: "Looks good",
        }),
      ).toHaveProperty("warning");
      clock.mockReturnValue(start + LOCK_LEASE_MS);
      expect(
        await review({
          action: "submit",
          lease_id: first.lease_id,
          head_sha: heads.current,
          decision: "approve",
          feedback: "Looks good",
        }),
      ).toHaveProperty("warning");
      const second = await review({ action: "claim", agent_alias: "reviewer-two" });
      if (!("lease_id" in second)) throw new Error("Missing replacement review lease");
      expect(
        await review({
          action: "submit",
          lease_id: second.lease_id,
          head_sha: heads.current,
          decision: "request_changes",
          feedback: "Add edge case coverage.",
        }),
      ).toMatchObject({ status: "REVISION_REQUESTED", review: { stage: "changes_requested" } });
      const revisionClaim = await ctx.service.callTool("claim_task", { task_id });
      expect(revisionClaim).toMatchObject({
        revision: { review_feedback: "Add edge case coverage." },
      });
      await ctx.service.callTool("complete_handoff", {
        lease_id: revisionClaim.lease_id,
        task_id,
        handoff_summary: handoff({
          pull_request: { ...pr, head_sha: heads.next },
          last_commit_hash: heads.next,
        }),
      });
      const third = await review({ action: "claim", agent_alias: "reviewer-two" });
      if (!("lease_id" in third)) throw new Error("Missing next-head review lease");
      expect(
        await review({
          action: "submit",
          lease_id: third.lease_id,
          head_sha: heads.next,
          decision: "approve",
          feedback: "Looks good",
        }),
      ).toMatchObject({ status: "NEEDS_REVIEW", review: { stage: "awaiting_human_approval" } });
      expect(await ctx.service.readTaskEvents({ taskId: task_id, event: "approve" })).toEqual([]);
      expect(await ctx.manage("approve", task_id)).toMatchObject({ status: "DONE" });
      expect(await review({ action: "refresh" })).toMatchObject({
        status: "DONE",
        notice: expect.stringContaining("tidak diperiksa"),
        review: { stage: "approved_locally", merge_sha: null, head_sha: heads.next },
      });
      expect(fetch).not.toHaveBeenCalled();
    },
    slow(30_000),
  );

  it(
    "supports complete_handoff and review_pull_request with pull_request without url for local review",
    async () => {
      await ctx.service.callTool("upsert_persona", {
        alias: "dev",
        role: "backend",
        repos: ["be"],
      });
      await ctx.service.callTool("upsert_persona", {
        alias: "rev",
        role: "reviewer",
        repos: ["be"],
      });
      const { id } = await ctx.draft([plan("local-rev")]);
      const task_id = id("local-rev");
      await ctx.manage("approve_plan", task_id);
      const { lease_id } = await ctx.service.callTool("claim_task", {
        task_id,
        agent_alias: "dev",
      });

      const done = await ctx.service.callTool("complete_handoff", {
        lease_id,
        task_id,
        handoff_summary: handoff({
          pull_request: { base_branch: "main", head_sha: heads.current },
        }),
      });
      expect(done).toMatchObject({
        status: "NEEDS_REVIEW",
        next_step_hint: expect.stringContaining("Review lokal"),
      });

      const listed = await ctx.service.callTool("review_pull_request", {
        request: { action: "list" },
      });
      expect(listed).toMatchObject({
        reviews: [
          {
            task_id,
            status: "NEEDS_REVIEW",
            review: {
              base_branch: "main",
              head_sha: heads.current,
              stage: "awaiting_review",
              merge_sha: null,
            },
          },
        ],
      });
      if ("reviews" in listed) {
        expect(listed.reviews[0]?.review.url).toBeUndefined();
      }

      const claimed = await ctx.service.callTool("review_pull_request", {
        request: { action: "claim", task_id, agent_alias: "rev" },
      });
      if (!("lease_id" in claimed) || !claimed.lease_id) throw new Error("Missing review lease");

      const submitted = await ctx.service.callTool("review_pull_request", {
        request: {
          action: "submit",
          task_id,
          lease_id: claimed.lease_id,
          head_sha: heads.current,
          decision: "approve",
          feedback: "Local review approved.",
        },
      });
      expect(submitted).toMatchObject({
        status: "NEEDS_REVIEW",
        review: { stage: "awaiting_human_approval", head_sha: heads.current },
      });
    },
    slow(30_000),
  );

  it(
    "searches versioned project documents, tasks and local skill index without remote services",
    async () => {
      const doc = {
        slug: "design",
        kind: "architecture",
        title: "Quota Design",
        content: `Quota applies to every request. ${testSecret}`,
      };
      expect(
        await ctx.service.callTool("save_document", { ...doc, expected_version: 0 }),
      ).toMatchObject({
        created: true,
        document: { version: 1 },
      });
      await expect(ctx.service.callTool("save_document", doc)).rejects.toMatchObject({
        code: "document_version_conflict",
        details: { current_version: 1 },
      });
      const result = await Promise.allSettled([
        ctx.service.callTool("save_document", {
          ...doc,
          expected_version: 1,
          content: `${doc.content} Updated.`,
        }),
        new LocalService(ctx.root, ctx.config).callTool("save_document", {
          ...doc,
          expected_version: 1,
          content: `${doc.content} Alternative.`,
        }),
      ]);
      expect(result.map((item) => item.status).sort()).toEqual(["fulfilled", "rejected"]);
      await ctx.service.callTool("save_repo_skill", {
        name: "limits",
        when_to_use: "Quota and rate limit checks",
        content: "Run pnpm test.",
      });
      expect(await ctx.service.callTool("load_skill", { name: "limits" })).toMatchObject({
        name: "limits",
        content: "Run pnpm test.",
      });
      await ctx.draft([
        plan("quota", { title: "Quota response", prompt_instruction: "Implement quota response." }),
      ]);
      const restarted = new LocalService(ctx.root, ctx.config);
      expect(await restarted.callTool("get_document", { slug: doc.slug })).toMatchObject({
        version: 2,
        content: expect.stringContaining("[REDACTED:github_token]"),
      });
      const { hits } = await restarted.callTool("search_context", { query: "quota" });
      expect(hits.map(({ source }) => source).sort()).toEqual(["document", "skill", "task"]);
      expect(
        await restarted.callTool("search_context", {
          query: "quota",
          sources: ["skill"],
          limit: 1,
        }),
      ).toMatchObject({ hits: [{ ref: "be:limits" }], reranked: false });
      expect(await restarted.callTool("get_project_context", {})).toMatchObject({
        project: { name: "Offline" },
        documents: [{ slug: doc.slug, version: 2 }],
        skills: [{ name: "limits" }],
      });
      expect(await restarted.callTool("list_epics", {})).toMatchObject({
        epics: [{ title: "Delivery", task_counts: { DRAFT: 1 } }],
      });
      const foreign = await ctx.repo("fe", randomUUID());
      expect(await foreign.callTool("search_context", { query: "quota" })).toMatchObject({
        hits: [],
      });
      await expect(foreign.callTool("get_document", { slug: doc.slug })).rejects.toMatchObject({
        code: "not_found",
      });
    },
    slow(30_000),
  );

  it(
    "includes native project skills in get_project_context, search_context, and claim skills_hint with collision provenance",
    async () => {
      await ctx.service.callTool("save_repo_skill", {
        name: "shared-skill",
        when_to_use: "Backend repo skill for quota service",
        content: "Repo skill body.",
      });
      const claudeShared = join(ctx.root, ".claude", "skills", "shared-skill");
      await mkdir(claudeShared, { recursive: true });
      await writeFile(
        join(claudeShared, "SKILL.md"),
        "---\ndescription: Claude native skill for quota ctx.service\n---\nClaude skill body.\n",
      );
      const claudeOnly = join(ctx.root, ".claude", "skills", "be-native-helper");
      await mkdir(claudeOnly, { recursive: true });
      await writeFile(
        join(claudeOnly, "SKILL.md"),
        "---\ndescription: Native backend helper for API routes\n---\nUse Hono middleware.\n",
      );

      const projCtx = await ctx.service.callTool("get_project_context", {});
      expect(projCtx.skills).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "shared-skill",
            source_id: "repo:.catenext/skills",
            source_kind: "repo",
            collision: true,
          }),
          expect.objectContaining({
            name: "shared-skill",
            source_id: "claude-code:project:.claude/skills",
            source_kind: "project",
            collision: true,
          }),
          expect.objectContaining({
            name: "be-native-helper",
            source_id: "claude-code:project:.claude/skills",
            source_kind: "project",
          }),
        ]),
      );

      const loadedNative = await ctx.service.callTool("load_skill", {
        name: "shared-skill",
        source_id: "claude-code:project:.claude/skills",
      });
      expect(loadedNative).toMatchObject({
        name: "shared-skill",
        source_id: "claude-code:project:.claude/skills",
        content: "Claude skill body.",
        collision: true,
      });

      const searchRes = await ctx.service.callTool("search_context", {
        query: "quota",
        sources: ["skill"],
      });
      expect(searchRes.hits.map((h) => h.ref)).toEqual(
        expect.arrayContaining([
          "be:repo:.catenext/skills:shared-skill",
          "be:claude-code:project:.claude/skills:shared-skill",
        ]),
      );
    },
    slow(30_000),
  );

  it(
    "archives and restores documents with default visibility excluding archived in context and search",
    async () => {
      const content = "# Quota\n\nArchive me.";
      await ctx.service.callTool("save_document", {
        slug: "quota-archive",
        title: "Quota Archive",
        kind: "decision",
        content,
        expected_version: 0,
      });
      const archived = await ctx.service.callTool("archive_document", { slug: "quota-archive" });
      expect(archived.document.archived_at).toEqual(expect.any(String));
      expect(archived.document.version).toBe(2);

      expect((await ctx.service.callTool("get_project_context", {})).documents).toBeUndefined();
      const withArchived = await ctx.service.callTool("get_project_context", {
        include_archived: true,
      });
      expect((withArchived.documents ?? []).map((d) => d.slug)).toEqual(["quota-archive"]);

      expect(
        await ctx.service.callTool("search_context", {
          query: "archive",
          sources: ["document"],
        }),
      ).toMatchObject({ hits: [] });
      const searchAll = await ctx.service.callTool("search_context", {
        query: "archive",
        sources: ["document"],
        include_archived: true,
      });
      expect(searchAll.hits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: "document", ref: "quota-archive" }),
        ]),
      );

      const outline = await ctx.service.callTool("get_document", {
        slug: "quota-archive",
        outline_only: true,
      });
      expect(outline.outline).toEqual([{ level: 1, title: "Quota", line: 1 }]);
      const section = await ctx.service.callTool("get_document", {
        slug: "quota-archive",
        section: "Quota",
      });
      expect(section.section).toBe("Quota");
      expect(section.content).toContain("Archive me.");

      await expect(
        ctx.service.callTool("archive_document", { slug: "quota-archive" }),
      ).rejects.toMatchObject({ code: "already_archived" });

      const restored = await ctx.service.callTool("restore_document", { slug: "quota-archive" });
      expect(restored.document.archived_at).toBeNull();
      expect(
        await new LocalService(ctx.root, ctx.config).callTool("get_project_context", {}),
      ).toMatchObject({
        documents: [expect.objectContaining({ slug: "quota-archive", archived_at: null })],
      });

      await expect(
        ctx.service.callTool("restore_document", { slug: "quota-archive" }),
      ).rejects.toMatchObject({ code: "not_archived" });
    },
    slow(30_000),
  );

  it(
    "exposes code source in search_context and workspace_roots summary in session_brief and get_project_context",
    async () => {
      const extDir = await mkdtemp(join(tmpdir(), "catenext-ext-root-"));
      await mkdir(join(extDir, ".git"));
      try {
        await ctx.service.callTool("upsert_persona", { alias: "fe", role: "frontend" });
        await ctx.service.callTool("manage_roots", {
          action: "add",
          path: extDir,
          persona: "fe",
          label: "web-app",
        });
        await mkdir(join(ctx.root, "src"), { recursive: true });
        await writeFile(
          join(ctx.root, "src/billing.ts"),
          "export function calculateQuotaTier() { return 'pro'; }\n",
        );
        await mkdir(join(extDir, "pages"), { recursive: true });
        await writeFile(
          join(extDir, "pages/billing.tsx"),
          "export function QuotaTierBadge() { return null; }\n",
        );

        const codeSearch = await ctx.service.callTool("search_context", {
          query: "QuotaTier",
          sources: ["code"],
          limit: 5,
        });
        expect(codeSearch.degraded).toBe(false);
        expect(codeSearch.hits.map((h) => h.ref).sort()).toEqual([
          "@web-app/pages/billing.tsx",
          "src/billing.ts",
        ]);

        const brief = await ctx.service.callTool("session_brief", {});
        expect(brief.workspace_roots).toMatchObject([
          { path: extDir, owner_persona: "fe", label: "web-app" },
        ]);
        expect(brief.lines.some((l) => l.kind === "info" && l.text.includes("web-app(fe)"))).toBe(
          true,
        );

        const projCtx = await ctx.service.callTool("get_project_context", {});
        expect(projCtx.workspace_roots).toMatchObject([
          { path: extDir, owner_persona: "fe", label: "web-app" },
        ]);
      } finally {
        await rmTemp(extDir);
      }
    },
    slow(30_000),
  );
});

describe("versioned Markdown section edits", () => {
  const slug = "sync-board";
  const saveBoard = (content: string) =>
    ctx.service.callTool("save_document", { slug, title: "Sync Board", kind: "other", content });
  const readBoard = () => ctx.service.callTool("get_document", { slug });

  it("preserves unrelated Markdown bytes and rejects missing, ambiguous, or malformed edits", async () => {
    const prefix = "# Board\r\n\r\n";
    const suffix = "\r\n\r\n## Contracts\r\n\r\n```md\r\n## Hidden\r\n```\r\nkeep  ";
    await saveBoard(`${prefix}## Current\r\n\r\nOld${suffix}end`);
    const edit = { slug, section: "Current", expected_version: 1, op: "replace" as const };
    await expect(
      ctx.service.callTool("save_document", { ...edit, section: "Curr", content: "No" }),
    ).rejects.toMatchObject({
      code: "not_found",
      details: { outline: expect.arrayContaining([expect.objectContaining({ title: "Current" })]) },
    });
    for (const content of ["text\n## Escaped", "```md\n## Hidden"]) {
      await expect(
        ctx.service.callTool("save_document", { ...edit, content }),
      ).rejects.toMatchObject({ code: "invalid_section_content" });
    }
    await ctx.service.callTool("save_document", { ...edit, content: "New" });
    expect((await readBoard()).content).toBe(`${prefix}## Current\r\nNew${suffix}end`);
    const section = await ctx.service.callTool("get_document", { slug, section: "Current" });
    expect(section).toMatchObject({ content: "## Current\nNew", version: 2 });
    const outline = await ctx.service.callTool("get_document", { slug, outline_only: true });
    expect(outline.outline?.map((h) => h.title)).toEqual(["Board", "Current", "Contracts"]);
    await ctx.service.callTool("save_document", {
      slug,
      title: "Sync Board",
      kind: "other",
      content: "## Dup\na\n\n## Dup\nb",
      expected_version: 2,
    });
    await expect(
      ctx.service.callTool("save_document", {
        ...edit,
        expected_version: 3,
        section: "Dup",
        content: "No",
      }),
    ).rejects.toMatchObject({ code: "section_ambiguous" });
  });

  it("allows only one concurrent section write for the same source version", async () => {
    await saveBoard("## History\n\nOriginal\n\n## Current\n\nCurrent body");
    const edit = { slug, section: "History", expected_version: 1 };
    const other = new LocalService(ctx.root, ctx.config);
    const results = await Promise.allSettled([
      ctx.service.callTool("save_document", { ...edit, op: "archive" }),
      other.callTool("save_document", { ...edit, op: "append", content: "New entry" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "document_version_conflict", details: { current_version: 2 } },
    });
    const board = await readBoard();
    expect(board.version).toBe(2);
    if (results[0]?.status === "fulfilled") {
      const ref = results[0].value.archived?.[0];
      if (!ref) throw new Error("Archive result missing reference");
      expect(ref.archive_slug).toBe("sync-board-archive");
      const archived = await ctx.service.callTool("get_document", {
        slug: ref.archive_slug,
        section: ref.archive_section,
      });
      expect(archived.content).toContain("## History\n\nOriginal");
      expect(board.content).toContain(ref.archive_section);
    } else {
      expect(board.content).toContain("Original\nNew entry");
      await expect(
        ctx.service.callTool("get_document", { slug: "sync-board-archive" }),
      ).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("warns with oldest-first candidates and only moves history with opt-in", async () => {
    const decisions = `## Active Decisions\n\n${"D".repeat(1300)}`;
    const history = `## Older notes\r\n\r\n${"é".repeat(1100)}`;
    await saveBoard(
      `${history}\r\n\r\n${decisions}\n\n## Contracts\n\nAPI v1\n\n## Current\n\nReady`,
    );
    const edit = { slug, section: "Current", op: "append" as const, content: "Update" };
    const warning = await ctx.service.callTool("save_document", { ...edit, expected_version: 1 });
    expect(warning).toMatchObject({
      over_budget: true,
      archive_candidates: ["Older notes", "Current"],
    });
    expect(warning.active_bytes).toBe(Buffer.byteLength((await readBoard()).content));
    expect((await readBoard()).content).toContain(history);
    const moved = await ctx.service.callTool("save_document", {
      ...edit,
      expected_version: 2,
      auto_archive: true,
    });
    expect(moved.over_budget).toBe(false);
    expect(moved.active_bytes).toBeLessThanOrEqual(3072);
    expect(moved.archived?.map((ref) => ref.title)).toEqual(["Older notes"]);
    const ref = moved.archived?.[0];
    if (!ref) throw new Error("Archive result missing reference");
    const archive = await ctx.service.callTool("get_document", { slug: ref.archive_slug });
    expect(archive.content).toContain(history);
    expect((await readBoard()).content).toContain(`${decisions}\n\n## Contracts\n\nAPI v1`);
    if (process.env.CATENEXT_BENCHMARK_PRINT === "1") {
      console.log("SYNC_BOARD_BENCHMARK", {
        before: warning.active_bytes,
        after: moved.active_bytes,
        archive: Buffer.byteLength(archive.content),
      });
    }
  });

  it("rolls over full archives, permits explicit decision archive, and rolls back at document cap", async () => {
    const history = `## Decisions\n\n${"H".repeat(900)}`;
    await saveBoard(`${history}\n\n## Current\n\n${"C".repeat(500)}`);
    const saveDoc = (slug: string, content: string) =>
      ctx.service.callTool("save_document", { slug, title: slug, kind: "other", content });
    const full = "A".repeat(59_900);
    await saveDoc("sync-board-archive", full);
    const archive = { slug, op: "archive" as const, summary: "Keep decision history" };
    const moved = await ctx.service.callTool("save_document", {
      ...archive,
      section: "Decisions",
      expected_version: 1,
    });
    expect(moved.archived?.[0]?.archive_slug).toBe("sync-board-archive-2");
    const rollover = await ctx.service.callTool("get_document", { slug: "sync-board-archive-2" });
    expect(rollover.content).toContain(history);
    expect(
      (await ctx.service.callTool("get_document", { slug: "sync-board-archive" })).content,
    ).toBe(full);
    await ctx.service.callTool("save_document", {
      slug: rollover.slug,
      title: rollover.title,
      kind: rollover.kind,
      content: full,
      expected_version: rollover.version,
    });
    for (let i = 0; i < 47; i++) await saveDoc(`filler-${i}`, "Fixture");
    const before = await readBoard();
    await expect(
      ctx.service.callTool("save_document", {
        ...archive,
        section: "Current",
        expected_version: 2,
      }),
    ).rejects.toMatchObject({ code: "document_limit" });
    expect(await readBoard()).toEqual(before);
    expect(
      (await ctx.service.callTool("get_document", { slug: "sync-board-archive-2" })).version,
    ).toBe(2);
    await expect(
      ctx.service.callTool("get_document", { slug: "sync-board-archive-3" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("handles append not_found/version_conflict/CRLF/level-1 rejection, already_archived, and case-insensitive decision|contract protection", async () => {
    await saveBoard(
      `# Title\r\n\r\n## Notes\r\n\r\nAlpha\r\n${"N".repeat(3100)}\r\n\r\n## API Contract\r\n\r\n` +
        `${"C".repeat(1200)}\r\n\r\n## Architecture decision\r\n\r\n${"D".repeat(1200)}\r\n\r\n## Current\r\n\r\nBeta`,
    );

    // Missing section on append & get_document returns not_found with outline.
    await expect(
      ctx.service.callTool("save_document", {
        slug,
        section: "Missing",
        op: "append",
        content: "X",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
      details: { outline: expect.arrayContaining([expect.objectContaining({ title: "Current" })]) },
    });
    await expect(
      ctx.service.callTool("get_document", { slug, section: "Missing" }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Level-1 heading target and heading injection on append are rejected.
    await expect(
      ctx.service.callTool("save_document", {
        slug,
        section: "Title",
        op: "append",
        content: "Nope",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      ctx.service.callTool("save_document", {
        slug,
        section: "Current",
        op: "append",
        content: "Line\n## Injected",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({ code: "invalid_section_content" });

    // Append preserves CRLF on existing lines and rejects stale expected_version.
    const appended = await ctx.service.callTool("save_document", {
      slug,
      section: "Current",
      op: "append",
      content: "Gamma",
      expected_version: 1,
    });
    expect(appended).toMatchObject({
      over_budget: true,
      archive_candidates: ["Notes", "Current"],
    });
    expect((await readBoard()).content).toContain("## Current\r\n\r\nBeta\r\nGamma");

    await expect(
      ctx.service.callTool("save_document", {
        slug,
        section: "Current",
        op: "append",
        content: "Stale",
        expected_version: 1,
      }),
    ).rejects.toMatchObject({
      code: "document_version_conflict",
      details: { current_version: 2 },
    });

    // Archive Notes, verify already_archived rejects repeat archive, and explicit archive works on protected heading.
    await ctx.service.callTool("save_document", {
      slug,
      section: "Notes",
      op: "archive",
      summary: "Archived notes",
      expected_version: 2,
    });
    await expect(
      ctx.service.callTool("save_document", {
        slug,
        section: "Notes",
        op: "archive",
        expected_version: 3,
      }),
    ).rejects.toMatchObject({ code: "already_archived" });

    const explicitContract = await ctx.service.callTool("save_document", {
      slug,
      section: "API Contract",
      op: "archive",
      summary: "Superseded contract",
      expected_version: 3,
    });
    expect(explicitContract.archived?.[0]?.archive_slug).toBe("sync-board-archive");
    expect((await readBoard()).content).toContain("## Architecture decision");
  });
});
