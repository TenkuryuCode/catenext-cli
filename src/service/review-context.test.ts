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
