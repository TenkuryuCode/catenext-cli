import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAIM_CONTEXT_PACK_MAX_BYTES, SYMBOL_REFERENCES_MAX_BYTES } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as graphIndex from "../db/graph-index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { createServiceContext, plan } from "./test-helpers.js";

const ctx = createServiceContext();
beforeEach(() => ctx.setup());
afterEach(() => ctx.teardown());

describe("LocalService code graph tools", () => {
  it(
    "supports graph_impact, graph_summary depth 5 / include_tests, and stale hints across all graph tools",
    async () => {
      await mkdir(join(ctx.root, "apps/api/src/v1/users"), { recursive: true });
      await mkdir(join(ctx.root, "apps/api/src/v1/routes"), { recursive: true });

      const repoFile = join(ctx.root, "apps/api/src/v1/users/repo.ts");
      const serviceFile = join(ctx.root, "apps/api/src/v1/users/service.ts");
      const routeFile = join(ctx.root, "apps/api/src/v1/routes/users.ts");
      const testFile = join(ctx.root, "apps/api/src/v1/users/repo.test.ts");

      await writeFile(repoFile, "export function loadUserRecord() { return { id: 1 }; }\n");
      await writeFile(
        serviceFile,
        `import { loadUserRecord } from "./repo.js";\nexport function getUserProfile() { return loadUserRecord(); }\n`,
      );
      await writeFile(
        routeFile,
        `import { getUserProfile } from "../users/service.js";\nexport function usersRoute() { return getUserProfile(); }\n`,
      );
      await writeFile(
        testFile,
        `import { loadUserRecord } from "./repo.js";\nexport function testLoadUser() { return loadUserRecord(); }\n`,
      );

      // Ensure DB exists before indexing; unindexed graph tools report stale: true (not_indexed).
      await ctx.service.callTool("create_epic", { title: "Graph seed" });
      await ctx.service.callTool("session_brief", {});
      for (const [name, args] of [
        ["graph_neighbors", { path: "apps/api/src/v1/users/repo.ts" }],
        ["symbol_search", { query: "loadUserRecord" }],
        ["symbol_references", { symbol: "loadUserRecord" }],
        ["graph_summary", {}],
        ["graph_impact", { path: "apps/api/src/v1/users/repo.ts" }],
      ] as const) {
        const unindexed = await ctx.service.callTool(name, args);
        expect(unindexed).toMatchObject({ stale: true, stale_reason: "not_indexed" });
      }

      await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

      // Fresh index: stale omitted on all 4 tools.
      const neighbors = await ctx.service.callTool("graph_neighbors", {
        path: "apps/api/src/v1/users/repo.ts",
      });
      expect(neighbors.stale).toBeUndefined();
      expect(neighbors.edges.length).toBeGreaterThan(0);
      expect(neighbors.files).toBeUndefined();

      // Single-element paths[] without include_symbols also omits duplicate files[].
      const singleBatched = await ctx.service.callTool("graph_neighbors", {
        paths: ["apps/api/src/v1/users/repo.ts"],
      });
      expect(singleBatched).toEqual(neighbors);

      // Single-path with include_symbols keeps files[] so symbols are returned.
      const singleWithSymbols = await ctx.service.callTool("graph_neighbors", {
        path: "apps/api/src/v1/users/repo.ts",
        include_symbols: true,
      });
      expect(singleWithSymbols.files).toEqual([
        {
          path: "apps/api/src/v1/users/repo.ts",
          edges: neighbors.edges,
          symbols: ["loadUserRecord"],
          in_count: 2,
          out_count: 0,
        },
      ]);

      const symbols = await ctx.service.callTool("symbol_search", { query: "loadUserRecord" });
      expect(symbols.stale).toBeUndefined();
      expect(symbols.hits).toMatchObject([
        { name: "loadUserRecord", path: "apps/api/src/v1/users/repo.ts" },
      ]);

      // graph_summary depth 5 & include_tests toggle
      const summaryNoTests = await ctx.service.callTool("graph_summary", {
        depth: 5,
        include_tests: false,
      });
      expect(summaryNoTests.stale).toBeUndefined();
      expect(summaryNoTests.totals).toEqual({ files: 3, symbols: 3, edges: 2 });
      expect(summaryNoTests.groups.map((g) => g.group).sort()).toEqual([
        "apps/api/src/v1/routes",
        "apps/api/src/v1/users",
      ]);
      expect(summaryNoTests.hubs.map((h) => h.path)).not.toContain(
        "apps/api/src/v1/users/repo.test.ts",
      );

      const summaryWithTests = await ctx.service.callTool("graph_summary", {
        depth: 5,
        include_tests: true,
      });
      expect(summaryWithTests.totals).toEqual({ files: 4, symbols: 4, edges: 3 });
      expect(summaryWithTests.hubs.map((h) => h.path)).toContain(
        "apps/api/src/v1/users/repo.test.ts",
      );

      // graph_impact direct + transitive, with include_tests false vs true
      const impactNoTests = await ctx.service.callTool("graph_impact", {
        path: "apps/api/src/v1/users/repo.ts",
        depth: 2,
        include_tests: false,
      });
      expect(impactNoTests).toEqual({
        target: "apps/api/src/v1/users/repo.ts",
        indexed: true,
        total_affected: 2,
        truncated: false,
        impacted: [
          {
            path: "apps/api/src/v1/users/service.ts",
            distance: 1,
            kind: "direct",
            symbols_count: 1,
          },
          {
            path: "apps/api/src/v1/routes/users.ts",
            distance: 2,
            kind: "transitive",
            via: "apps/api/src/v1/users/service.ts",
            symbols_count: 1,
          },
        ],
      });

      const impactWithTests = await ctx.service.callTool("graph_impact", {
        path: "apps/api/src/v1/users/repo.ts",
        depth: 2,
        include_tests: true,
      });
      expect(impactWithTests.total_affected).toBe(3);
      expect(impactWithTests.impacted.map((h) => h.path)).toContain(
        "apps/api/src/v1/users/repo.test.ts",
      );

      // Modify <=25 indexed files -> auto micro-reindex heals index before returning fresh results.
      await writeFile(
        repoFile,
        "export function loadUserRecord() { return { id: 2 }; }\nexport function loadUserExtra() { return 1; }\n",
      );
      const shifted = new Date(Date.now() + 5_000);
      await utimes(repoFile, shifted, shifted);

      const autoHealed = await ctx.service.callTool("symbol_search", { query: "loadUserExtra" });
      expect(autoHealed.stale).toBeUndefined();
      expect(autoHealed.hits).toEqual([
        {
          name: "loadUserExtra",
          kind: "function",
          path: "apps/api/src/v1/users/repo.ts",
          line: 2,
        },
      ]);

      // When lock contention prevents micro-reindex, all graph tools + code_map surface stale state.
      await writeFile(repoFile, "export function loadUserRecord() { return { id: 3 }; }\n");
      const shiftedAgain = new Date(Date.now() + 10_000);
      await utimes(repoFile, shiftedAgain, shiftedAgain);
      const lockPath = `${ctx.service.stateFile}.lock`;
      await writeFile(lockPath, "busy");
      try {
        for (const [name, args] of [
          ["graph_neighbors", { path: "apps/api/src/v1/users/repo.ts" }],
          ["symbol_search", { query: "loadUserRecord" }],
          ["symbol_references", { symbol: "loadUserRecord" }],
          ["graph_summary", { depth: 5 }],
          ["graph_impact", { path: "apps/api/src/v1/users/repo.ts" }],
          ["code_map", { paths: ["apps/api/src/v1/users/repo.ts"] }],
        ] as const) {
          const staleOut = await ctx.service.callTool(name, args);
          expect(staleOut).toMatchObject({ stale: true, stale_reason: "modified_files" });
          if (name === "code_map") {
            expect((staleOut as { stale_files?: string[] }).stale_files).toEqual([
              "apps/api/src/v1/users/repo.ts",
            ]);
          }
        }
      } finally {
        await rm(lockPath, { force: true });
      }
    },
    slow(30_000),
  );

  it(
    "supports batched graph_neighbors, graph_summary prefix, and session_brief stale hints",
    async () => {
      await mkdir(join(ctx.root, "apps/api/src/users"), { recursive: true });
      await mkdir(join(ctx.root, "apps/api/src/billing"), { recursive: true });

      const usersRepo = join(ctx.root, "apps/api/src/users/repo.ts");
      const usersSvc = join(ctx.root, "apps/api/src/users/service.ts");
      const billingSvc = join(ctx.root, "apps/api/src/billing/service.ts");

      await writeFile(usersRepo, "export function fetchUser() { return 1; }\n");
      await writeFile(
        usersSvc,
        `import { fetchUser } from "./repo.js";\nexport function userHandler() { return fetchUser(); }\n`,
      );
      await writeFile(billingSvc, "export function charge() { return 2; }\n");

      // Unindexed project: session_brief omits hints.
      await ctx.service.callTool("create_epic", { title: "Graph seed" });
      const unindexedBrief = await ctx.service.callTool("session_brief", {});
      expect(unindexedBrief.hints).toBeUndefined();

      await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

      // Clean indexed project: session_brief omits hints.
      const cleanBrief = await ctx.service.callTool("session_brief", {});
      expect(cleanBrief.hints).toBeUndefined();

      const batched = await ctx.service.callTool("graph_neighbors", {
        paths: ["apps/api/src/users/repo.ts", "apps/api/src/users/service.ts"],
        include_symbols: true,
      });
      expect(batched.files).toEqual([
        {
          path: "apps/api/src/users/repo.ts",
          edges: [
            {
              kind: "imports",
              from: "apps/api/src/users/service.ts",
              to: "apps/api/src/users/repo.ts",
              label: "apps/api/src/users/repo.ts",
            },
          ],
          symbols: ["fetchUser"],
          in_count: 1,
          out_count: 0,
        },
        {
          path: "apps/api/src/users/service.ts",
          edges: [
            {
              kind: "imports",
              from: "apps/api/src/users/service.ts",
              to: "apps/api/src/users/repo.ts",
              label: "apps/api/src/users/repo.ts",
            },
          ],
          symbols: ["userHandler"],
          in_count: 0,
          out_count: 1,
        },
      ]);

      const prefixed = await ctx.service.callTool("graph_summary", {
        prefix: "apps/api/src/users",
        depth: 5,
      });
      expect(prefixed.totals).toEqual({ files: 2, symbols: 2, edges: 1 });
      expect(prefixed.hubs.map((h) => h.path)).not.toContain("apps/api/src/billing/service.ts");

      // Stale indexed file -> session_brief reindexes incrementally and reports it concisely.
      await writeFile(usersRepo, "export function fetchUser() { return 42; }\n");
      const shifted = new Date(Date.now() + 5_000);
      await utimes(usersRepo, shifted, shifted);

      const freshness = vi.spyOn(graphIndex, "checkGraphFreshness");
      const staleBrief = await ctx.service.callTool("session_brief", {});
      expect(staleBrief.hints).toEqual([
        expect.stringContaining("Code graph auto-reindexed (modified_files; micro 1 file(s))"),
      ]);
      expect(freshness).toHaveBeenCalled();
      freshness.mockImplementation(() => {
        throw new Error("Graph unavailable");
      });
      const withoutGraphHint = { ...staleBrief };
      delete withoutGraphHint.hints;
      expect(await ctx.service.callTool("session_brief", {})).toEqual(withoutGraphHint);
    },
    slow(30_000),
  );

  it(
    "persists scope_files/verify_command/doc_refs and builds claim_task context_pack when include_context=true",
    async () => {
      await ctx.service.callTool("upsert_persona", {
        alias: "be",
        role: "backend",
        repos: ["be"],
      });
      await ctx.service.callTool("save_document", {
        slug: "sync-board",
        title: "Sync Board",
        kind: "other",
        content: [
          "# Sync Board",
          "## DECISIONS",
          "- Keep MCP payloads compact",
          "## OPEN ASKS",
          "- ASK: be · NEED: verify scope_files",
          "## ARCHIVE NOISE",
          "- Unrelated historical log line",
        ].join("\n"),
      });
      await mkdir(join(ctx.root, ".catenext/skills"), { recursive: true });
      await writeFile(
        join(ctx.root, ".catenext/skills/alpha-unrelated.md"),
        `---\nname: alpha-unrelated\nwhen_to_use: For frontend css tweaks\nupdated_at: "2026-01-01T00:00:00.000Z"\n---\n\nUnrelated.\n`,
      );
      await writeFile(
        join(ctx.root, ".catenext/skills/be-service.md"),
        `---\nname: be-service\nwhen_to_use: Backend ctx.service conventions\nupdated_at: "2026-01-01T00:00:00.000Z"\n---\n\nBackend rules.\n`,
      );
      await mkdir(join(ctx.root, "src"), { recursive: true });
      await writeFile(
        join(ctx.root, "src/entry.ts"),
        `import { helper } from "./helper.js";\nexport function runEntry() { return helper(); }\n`,
      );
      await writeFile(join(ctx.root, "src/helper.ts"), `export function helper() { return 1; }\n`);

      const { epic } = await ctx.service.callTool("create_epic", {
        title: "v0.16 Context Pack",
        description: "Single-shot claim context",
      });
      const { created } = await ctx.service.callTool("create_tasks", {
        epic_id: epic.id,
        tasks: [
          plan("t1", {
            persona: "be",
            scope_files: ["src/entry.ts"],
            verify_command: "pnpm --filter catenext test",
            doc_refs: ["be-service", "sync-board"],
          }),
          plan("t2", {
            persona: "be",
            scope_files: ["src/helper.ts"],
          }),
        ],
      });
      const [first, second] = created;
      if (!first || !second) throw new Error("Expected created tasks");
      const t1 = first.task_id;
      const t2 = second.task_id;

      const updatedT2 = await ctx.service.updateTask(t2, {
        scope_files: ["src/entry.ts", "src/helper.ts"],
        verify_command: "pnpm lint",
        doc_refs: ["sync-board"],
      });
      expect(updatedT2.scope_files).toEqual(["src/entry.ts", "src/helper.ts"]);
      expect(updatedT2.verify_command).toBe("pnpm lint");
      expect(updatedT2.doc_refs).toEqual(["sync-board"]);

      const events = await ctx.service.readTaskEvents({ taskId: t2 });
      expect(events.some((e) => e.event === "update" && e.note?.includes("scope_files"))).toBe(
        true,
      );

      await ctx.manage("approve_plan", t1);
      await ctx.manage("approve_plan", t2);
      await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

      // Omitted include_context -> auto-includes context_pack in compact mode; include_context=false omits it.
      const plainClaim = await ctx.service.callTool("claim_task", {
        task_id: t1,
        agent_alias: "be",
      });
      expect(plainClaim.context_pack).toBeDefined();
      expect(plainClaim.context_pack?.doc_hints).toEqual([
        {
          slug: "sync-board",
          title: "Sync Board",
          kind: "other",
          section: "Sync Board",
          excerpt: expect.stringContaining("DECISIONS"),
        },
      ]);
      expect(plainClaim.task).toMatchObject({
        scope_files: ["src/entry.ts"],
        verify_command: "pnpm --filter catenext test",
        doc_refs: ["be-service", "sync-board"],
      });

      await ctx.service.callTool("release_task", { task_id: t1, lease_id: plainClaim.lease_id });

      const noContextClaim = await ctx.service.callTool("claim_task", {
        task_id: t1,
        agent_alias: "be",
        include_context: false,
      });
      expect(noContextClaim.context_pack).toBeUndefined();

      await ctx.service.callTool("release_task", {
        task_id: t1,
        lease_id: noContextClaim.lease_id,
      });

      // include_context: true -> returns 1-shot context_pack with doc_hints and impact_count.
      const richClaim = await ctx.service.callTool("claim_task", {
        task_id: t1,
        agent_alias: "be",
        include_context: true,
      });
      expect(richClaim.context_pack).toBeDefined();
      expect(richClaim.context_pack?.epic_summary).toContain("v0.16 Context Pack");
      expect(richClaim.context_pack?.sync_board_excerpt).toContain("DECISIONS");
      expect(richClaim.context_pack?.sync_board_excerpt).toContain("OPEN ASKS");
      expect(richClaim.context_pack?.sync_board_excerpt).not.toContain("Unrelated historical log");
      expect(richClaim.context_pack?.sync_board_excerpt?.length ?? 0).toBeLessThanOrEqual(800);
      expect(richClaim.context_pack?.skills_hint?.[0]).toBe("be-service");
      expect(richClaim.context_pack?.doc_hints).toEqual([
        {
          slug: "sync-board",
          title: "Sync Board",
          kind: "other",
          section: "Sync Board",
          excerpt: expect.stringContaining("DECISIONS"),
        },
      ]);
      expect(richClaim.context_pack?.truncated).toBeUndefined();
      expect(richClaim.context_pack?.graph_slice).toEqual([
        {
          path: "src/entry.ts",
          edges: [
            { kind: "imports", from: "src/entry.ts", to: "src/helper.ts", label: "src/helper.ts" },
          ],
          symbols: ["runEntry"],
          symbol_locations: [{ name: "runEntry", line: 2 }],
          impact_count: 0,
        },
      ]);

      // Stale index retains graph hints, but not start lines that may have moved.
      await ctx.service.callTool("release_task", { task_id: t1, lease_id: richClaim.lease_id });
      const shifted = new Date(Date.now() + 5_000);
      await utimes(join(ctx.root, "src/entry.ts"), shifted, shifted);
      const staleClaim = await ctx.service.callTool("claim_task", {
        task_id: t2,
        agent_alias: "be",
        include_context: true,
      });
      expect(staleClaim.context_pack?.graph_slice).toEqual([
        {
          path: "src/entry.ts",
          edges: [
            { kind: "imports", from: "src/entry.ts", to: "src/helper.ts", label: "src/helper.ts" },
          ],
          symbols: ["runEntry"],
          impact_count: 0,
        },
        {
          path: "src/helper.ts",
          edges: [
            { kind: "imports", from: "src/entry.ts", to: "src/helper.ts", label: "src/helper.ts" },
          ],
          symbols: ["helper"],
          impact_count: 1,
        },
      ]);
      expect(staleClaim.context_pack?.graph_slice).toHaveLength(2);
      for (const file of staleClaim.context_pack?.graph_slice ?? []) {
        expect(file).not.toHaveProperty("symbol_locations");
      }
    },
    slow(30_000),
  );

  it(
    "retains claim graph hints without locations from a removed workspace root",
    async () => {
      const extRoot = await mkdtemp(join(tmpdir(), "catenext-claim-ext-"));
      await mkdir(join(extRoot, ".git"));
      try {
        const paths = ["@external/entry.ts", "entry.ts"];
        await ctx.service.callTool("upsert_persona", { alias: "be", role: "backend" });
        await ctx.service.callTool("manage_roots", {
          action: "add",
          path: extRoot,
          label: "external",
        });
        await writeFile(join(extRoot, "entry.ts"), "\nexport function externalEntry() {}\n");
        await writeFile(join(ctx.root, "entry.ts"), "export function mainEntry() {}\n");
        await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

        const batch = await ctx.draft([plan("entry", { persona: "be", scope_files: paths })]);
        const taskId = batch.id("entry");
        await ctx.manage("approve_plan", taskId);
        const claimInput = { task_id: taskId, agent_alias: "be", include_context: true };
        const legacyInput = { paths, include_symbols: true };
        const externalFile = { path: "@external/entry.ts", edges: [], symbols: ["externalEntry"] };
        const mainFile = { path: "entry.ts", edges: [], symbols: ["mainEntry"] };
        const expectedLegacy = {
          edges: [],
          files: [
            { ...externalFile, in_count: 0, out_count: 0 },
            { ...mainFile, in_count: 0, out_count: 0 },
          ],
        };
        expect(await ctx.service.callTool("graph_neighbors", legacyInput)).toEqual(expectedLegacy);
        const fresh = await ctx.service.callTool("claim_task", claimInput);
        const mainWithLocations = {
          ...mainFile,
          symbol_locations: [{ name: "mainEntry", line: 1 }],
          impact_count: 0,
        };
        expect(fresh.context_pack?.graph_slice).toEqual([
          {
            ...externalFile,
            symbol_locations: [{ name: "externalEntry", line: 2 }],
            impact_count: 0,
          },
          mainWithLocations,
        ]);
        await ctx.service.callTool("release_task", { task_id: taskId, lease_id: fresh.lease_id });

        // Keep the indexed row and disk file untouched; only remove its ctx.root registration.
        await ctx.service.callTool("manage_roots", { action: "remove", path: extRoot });
        expect(await ctx.service.callTool("graph_neighbors", legacyInput)).toEqual(expectedLegacy);
        const removed = await ctx.service.callTool("claim_task", claimInput);
        expect(removed.context_pack?.graph_slice).toEqual([
          { ...externalFile, impact_count: 0 },
          mainWithLocations,
        ]);
      } finally {
        await rmTemp(extRoot);
      }
    },
    slow(30_000),
  );

  it("keeps the task's sync-board decision ahead of unrelated matches within the context budget", async () => {
    await ctx.service.callTool("upsert_persona", { alias: "be", role: "backend" });
    const { id } = await ctx.draft([plan("excerpt", { persona: "be" })]);
    const taskId = id("excerpt");
    const decision = `- ${taskId.toUpperCase()} · Keep the claim context compact.`;
    const archiveLine = "- Historical work before the context pack was added.";
    const personaAsk = "- ASK: BE · NEED: confirm the verification command.";
    await ctx.service.callTool("save_document", {
      slug: "sync-board",
      title: "Sync Board",
      kind: "other",
      content: [
        "## Archive",
        ...Array<string>(25).fill(archiveLine),
        "## Current work",
        personaAsk,
        "## Decisions",
        ...Array<string>(25).fill("- A general project decision without a task reference."),
        decision,
      ].join("\n"),
    });
    await ctx.manage("approve_plan", taskId);

    const { context_pack: pack } = await ctx.service.callTool("claim_task", {
      task_id: taskId,
      agent_alias: "be",
      include_context: true,
    });
    const excerpt = pack?.sync_board_excerpt;
    if (!excerpt) throw new Error("Missing excerpt preview");
    expect(excerpt).toContain(decision);
    expect(excerpt).toContain(personaAsk);
    expect(excerpt).not.toContain(archiveLine);
    expect(excerpt.length).toBeLessThanOrEqual(800);
    expect(Buffer.byteLength(JSON.stringify(pack), "utf8")).toBeLessThanOrEqual(
      CLAIM_CONTEXT_PACK_MAX_BYTES,
    );
  });

  it.each([
    { name: "JSON escaping", heavy: '\u0001"\\'.repeat(650), multibyte: false },
    { name: "multibyte UTF-8", heavy: "界".repeat(2200), multibyte: true },
  ])(
    "drops oversized graph detail with $name before other context",
    async ({ heavy, multibyte }) => {
      const scope = "entry.ts";
      const taskFields = {
        prompt_instruction: "Keep canonical instructions verbatim. 🚀\n".repeat(130),
        scope_files: [scope],
        doc_refs: ["sync-board"],
        verify_command: "pnpm test --filter catenext",
      };
      const excerpt = '## Decisions\n- Keep quote " and backslash \\ and 東京';
      await ctx.service.callTool("save_document", {
        slug: "sync-board",
        title: "Sync Board",
        kind: "other",
        content: excerpt,
      });
      const { id } = await ctx.draft([plan("bounded", taskFields)]);
      await ctx.manage("approve_plan", id("bounded"));
      await writeFile(join(ctx.root, scope), "export const entry = 1;\n");
      await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);
      const graph = [
        { path: scope, edges: [], symbols: [heavy], symbol_locations: [{ name: heavy, line: 1 }] },
      ];
      vi.spyOn(graphIndex, "queryClaimGraphSlice").mockReturnValue(graph);
      const unbounded = {
        epic_summary: "Delivery",
        sync_board_excerpt: excerpt,
        graph_slice: graph,
      };
      const raw = JSON.stringify(unbounded);
      expect(heavy.length).toBeLessThan(CLAIM_CONTEXT_PACK_MAX_BYTES);
      if (multibyte) expect(raw.length).toBeLessThan(CLAIM_CONTEXT_PACK_MAX_BYTES);
      else expect(JSON.stringify(heavy).length).toBeGreaterThan(CLAIM_CONTEXT_PACK_MAX_BYTES);
      expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(CLAIM_CONTEXT_PACK_MAX_BYTES);

      const claim = await ctx.service.callTool("claim_task", {
        task_id: id("bounded"),
        include_context: true,
      });
      expect(claim.task).toMatchObject(taskFields);
      expect(claim.context_pack).toEqual({
        epic_summary: "Delivery",
        sync_board_excerpt: excerpt,
        doc_hints: [
          {
            slug: "sync-board",
            title: "Sync Board",
            kind: "other",
            section: "Decisions",
          },
        ],
        truncated: true,
      });
      expect(Buffer.byteLength(JSON.stringify(claim.context_pack), "utf8")).toBeLessThanOrEqual(
        CLAIM_CONTEXT_PACK_MAX_BYTES,
      );
    },
  );

  it("drops only symbol locations when Unicode and truncation metadata fill the byte budget", async () => {
    const scope = "entry.ts";
    const { id } = await ctx.draft([plan("locations", { scope_files: [scope] })]);
    await ctx.manage("approve_plan", id("locations"));
    await writeFile(join(ctx.root, scope), "export function entry() {}\n");
    await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const legacyFile = {
      path: scope,
      edges: [],
      symbols: ["界".repeat(1900), "entry", ""],
      impact_count: 0,
    };
    const legacyPack = { epic_summary: "Delivery", graph_slice: [legacyFile] };
    const expected = { ...legacyPack, truncated: true };
    legacyFile.symbols[2] = "x".repeat(CLAIM_CONTEXT_PACK_MAX_BYTES - bytes(expected));
    expect(bytes(expected)).toBe(CLAIM_CONTEXT_PACK_MAX_BYTES);

    const graph = [{ ...legacyFile, symbol_locations: [{ name: "entry", line: 1 }] }];
    const unbounded = { ...legacyPack, graph_slice: graph };
    expect(JSON.stringify(unbounded).length).toBeLessThan(CLAIM_CONTEXT_PACK_MAX_BYTES);
    expect(bytes(unbounded)).toBeGreaterThan(CLAIM_CONTEXT_PACK_MAX_BYTES);
    vi.spyOn(graphIndex, "queryClaimGraphSlice").mockReturnValue(graph);

    const claim = await ctx.service.callTool("claim_task", {
      task_id: id("locations"),
      include_context: true,
    });
    expect(claim.context_pack).toEqual(expected);
    expect(bytes(claim.context_pack)).toBe(CLAIM_CONTEXT_PACK_MAX_BYTES);
  });

  it("shortens a non-graph excerpt without splitting a code point and counts the marker", async () => {
    const scope = "entry.ts";
    const { epic } = await ctx.service.callTool("create_epic", {
      title: "Delivery",
      description: `界${"\u0001".repeat(228)}`,
    });
    const { created } = await ctx.service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [plan("excerpt", { scope_files: [scope] })],
    });
    const [task] = created;
    if (!task) throw new Error("Missing task");
    await ctx.manage("approve_plan", task.task_id);
    await writeFile(join(ctx.root, scope), "export function entry() {}\n");
    await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);
    vi.spyOn(graphIndex, "queryClaimGraphSlice").mockReturnValue([
      { path: scope, edges: [], symbols: ["x".repeat(4200)], impact_count: 0 },
    ]);
    const excerpt = `## Decisions\n${"\u0001".repeat(384)}🚀x`;
    expect(excerpt.length).toBeLessThanOrEqual(400);
    await ctx.service.callTool("save_document", {
      slug: "sync-board",
      title: "Sync Board",
      kind: "other",
      content: excerpt,
    });

    const { context_pack: pack } = await ctx.service.callTool("claim_task", {
      task_id: task.task_id,
      include_context: true,
    });
    if (!pack?.sync_board_excerpt) throw new Error("Missing excerpt preview");
    expect(pack.truncated).toBe(true);
    expect(pack.epic_summary).toContain("Delivery: 界");
    const preview = pack.sync_board_excerpt;
    expect(preview.endsWith("…")).toBe(true);
    const prefix = preview.slice(0, -1);
    expect(excerpt.startsWith(prefix)).toBe(true);
    expect(Buffer.from(prefix, "utf8").toString("utf8")).toBe(prefix);
    expect(Buffer.byteLength(JSON.stringify(pack), "utf8")).toBeLessThanOrEqual(
      CLAIM_CONTEXT_PACK_MAX_BYTES,
    );
    const next = Array.from(excerpt.slice(prefix.length))[0];
    expect(next).toBeDefined();
    expect(
      Buffer.byteLength(
        JSON.stringify({ ...pack, sync_board_excerpt: `${prefix}${next}…` }),
        "utf8",
      ),
    ).toBeGreaterThan(CLAIM_CONTEXT_PACK_MAX_BYTES);
  });

  it("supports find_files and code_map with auto micro-reindex and secret scrubbing", async () => {
    await mkdir(join(ctx.root, "src/users"), { recursive: true });
    const repoPath = join(ctx.root, "src/users/repo.ts");
    const testPath = join(ctx.root, "src/users/repo.test.ts");
    await writeFile(repoPath, "export function getUser() { return 1; }\n");
    await writeFile(
      testPath,
      `import { getUser } from "./repo.js";\nexport const ok = getUser();\n`,
    );

    await ctx.service.callTool("create_epic", { title: "Code map seed" });
    await ctx.service.callTool("save_document", {
      slug: "auth-notes",
      title: "getUser Auth Notes",
      kind: "other",
      content: "Details for getUser",
    });
    await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

    const filesOut = await ctx.service.callTool("find_files", { prefix: "src/users" });
    expect(filesOut).toEqual({
      indexed: true,
      files: [
        { path: "src/users/repo.test.ts", symbol_count: 1, is_test: true },
        { path: "src/users/repo.ts", symbol_count: 1, is_test: false },
      ],
      truncated: false,
    });
    expect(await ctx.service.callTool("find_files", { prefix: "../" })).toEqual({
      indexed: true,
      files: [],
      truncated: false,
    });

    // Modify file on disk (including a token in comment) -> code_map auto-micro-reindexes and scrubs snippets.
    await writeFile(
      repoPath,
      "// getUser secret=ghp_123456789012345678901234567890123456\nexport function getUser() { return 2; }\nexport function listUsers() { return []; }\n",
    );
    const shifted = new Date(Date.now() + 5_000);
    await utimes(repoPath, shifted, shifted);
    await ctx.service.callTool("search_context", { query: "getUser", sources: ["code"] });

    const mapOut = await ctx.service.callTool("code_map", {
      query: "getUser",
      include: ["symbols", "edges", "impact", "tests", "docs", "code_hits"],
      max_bytes: 4096,
    });
    expect(mapOut.indexed).toBe(true);
    expect(mapOut.stale).toBeUndefined();
    expect(mapOut.files[0]?.symbols.map((s) => s.name)).toEqual(["getUser", "listUsers"]);
    expect(mapOut.tests).toEqual(["src/users/repo.test.ts"]);
    expect(mapOut.hits?.some((h) => h.source === "document" && h.ref === "auth-notes")).toBe(true);
    for (const hit of mapOut.hits ?? []) {
      expect(hit.snippet).not.toContain("ghp_123456789012345678901234567890123456");
    }
    expect(Buffer.byteLength(JSON.stringify(mapOut), "utf8")).toBeLessThanOrEqual(4096);

    const traversalMap = await ctx.service.callTool("code_map", {
      paths: ["../outside.ts", "/etc/passwd"],
    });
    expect(traversalMap.files).toEqual([]);
  });

  it(
    "supports symbol_references with auto micro-reindex, secret scrubbing, and byte cap",
    async () => {
      await mkdir(join(ctx.root, "src/users"), { recursive: true });
      await mkdir(join(ctx.root, "src/billing"), { recursive: true });
      const repoPath = join(ctx.root, "src/users/repo.ts");
      const billingRepoPath = join(ctx.root, "src/billing/repo.ts");
      const svcPath = join(ctx.root, "src/users/service.ts");
      const token = "ghp_123456789012345678901234567890123456";
      const secretPath = join(ctx.root, `src/${token}.ts`);

      await writeFile(repoPath, "export function loadItem() { return 1; }\n");
      await writeFile(billingRepoPath, "export function loadItem() { return 2; }\n");
      await writeFile(
        svcPath,
        `import { loadItem } from "./repo.js";\nexport function runService() { return loadItem(); }\n`,
      );
      await writeFile(
        secretPath,
        `import { loadItem } from "./users/repo.js";\nexport function useSecret() { return loadItem(); }\n`,
      );

      await ctx.service.callTool("create_epic", { title: "Symbol references seed" });
      await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

      const disambiguated = await ctx.service.callTool("symbol_references", {
        symbol: "loadItem",
        file_path: "src/users/repo.ts",
      });
      expect(disambiguated.indexed).toBe(true);
      expect(disambiguated.stale).toBeUndefined();
      expect(disambiguated.definitions).toEqual([
        { name: "loadItem", kind: "function", path: "src/users/repo.ts", line: 1 },
      ]);
      expect(disambiguated.references.some((r) => r.path === "src/users/service.ts")).toBe(true);
      expect(disambiguated.references.some((r) => r.kind === "imports_symbol")).toBe(true);
      expect(disambiguated.references.some((r) => r.kind === "references")).toBe(true);

      // Secret scrubbing applies to file paths as well as symbols/targets.
      const serialized = JSON.stringify(disambiguated);
      expect(serialized).not.toContain(token);
      expect(serialized).toContain("[REDACTED:github_token]");

      const refsOnly = await ctx.service.callTool("symbol_references", {
        symbol: "loadItem",
        file_path: "src/users/repo.ts",
        include_imports: false,
      });
      expect(refsOnly.references.every((r) => r.kind === "references")).toBe(true);
      expect(refsOnly.references.length).toBeGreaterThan(0);

      // Modify file on disk -> auto micro-reindex heals index before returning fresh references.
      await writeFile(
        svcPath,
        `import { loadItem } from "./repo.js";\nexport function runServiceUpdated() {\n  return loadItem();\n}\n`,
      );
      const shifted = new Date(Date.now() + 5_000);
      await utimes(svcPath, shifted, shifted);

      const healed = await ctx.service.callTool("symbol_references", {
        symbol: "loadItem",
        file_path: "src/users/repo.ts",
        include_imports: false,
      });
      expect(healed.stale).toBeUndefined();
      expect(healed.references).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "src/users/service.ts",
            from_symbol: "runServiceUpdated",
            line: 3,
          }),
        ]),
      );

      // Byte cap enforcement across many callers exceeding SYMBOL_REFERENCES_MAX_BYTES.
      await mkdir(join(ctx.root, "src/callers"), { recursive: true });
      const callerPrefix = "caller_module_with_long_name_for_byte_budget_";
      await Promise.all(
        Array.from({ length: 45 }, (_, idx) =>
          writeFile(
            join(ctx.root, `src/callers/${callerPrefix}${idx}.ts`),
            `import { loadItem } from "../users/repo.js";\nexport function invoke_${callerPrefix}${idx}() { return loadItem(); }\n`,
          ),
        ),
      );
      await graphIndex.indexProjectGraph(ctx.service.stateFile, ctx.config.project_id, ctx.root);

      const capped = await ctx.service.callTool("symbol_references", {
        symbol: "loadItem",
        file_path: "src/users/repo.ts",
        limit: 50,
      });
      expect(capped.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(
        SYMBOL_REFERENCES_MAX_BYTES,
      );
    },
    slow(30_000),
  );
});
