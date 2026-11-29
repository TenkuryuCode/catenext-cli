import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

      // Modify indexed file with shifted mtime -> all 4 tools report stale: true (modified_files).
      await writeFile(repoFile, "export function loadUserRecord() { return { id: 2 }; }\n");
      const shifted = new Date(Date.now() + 5_000);
      await utimes(repoFile, shifted, shifted);

      for (const [name, args] of [
        ["graph_neighbors", { path: "apps/api/src/v1/users/repo.ts" }],
        ["symbol_search", { query: "loadUserRecord" }],
        ["graph_summary", { depth: 5 }],
        ["graph_impact", { path: "apps/api/src/v1/users/repo.ts" }],
      ] as const) {
        const staleOut = await ctx.service.callTool(name, args);
        expect(staleOut).toMatchObject({ stale: true, stale_reason: "modified_files" });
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
        },
      ]);

      const prefixed = await ctx.service.callTool("graph_summary", {
        prefix: "apps/api/src/users",
        depth: 5,
      });
      expect(prefixed.totals).toEqual({ files: 2, symbols: 2, edges: 1 });
      expect(prefixed.hubs.map((h) => h.path)).not.toContain("apps/api/src/billing/service.ts");

      // Stale indexed file -> session_brief emits concise stale graph hint.
      await writeFile(usersRepo, "export function fetchUser() { return 42; }\n");
      const shifted = new Date(Date.now() + 5_000);
      await utimes(usersRepo, shifted, shifted);

      const freshness = vi.spyOn(graphIndex, "checkGraphFreshness");
      const staleBrief = await ctx.service.callTool("session_brief", {});
      expect(staleBrief.hints).toEqual([
        expect.stringContaining("Code graph index is stale (modified_files)"),
      ]);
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

      // Omitted include_context -> no context_pack, but scoping fields on task are returned.
      const plainClaim = await ctx.service.callTool("claim_task", {
        task_id: t1,
        agent_alias: "be",
      });
      expect(plainClaim.context_pack).toBeUndefined();
      expect(plainClaim.task).toMatchObject({
        scope_files: ["src/entry.ts"],
        verify_command: "pnpm --filter catenext test",
        doc_refs: ["be-service", "sync-board"],
      });

      await ctx.service.callTool("release_task", { task_id: t1, lease_id: plainClaim.lease_id });

      // include_context: true -> returns 1-shot context_pack.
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
      expect(richClaim.context_pack?.truncated).toBeUndefined();
      expect(richClaim.context_pack?.graph_slice).toEqual([
        {
          path: "src/entry.ts",
          edges: [
            { kind: "imports", from: "src/entry.ts", to: "src/helper.ts", label: "src/helper.ts" },
          ],
          symbols: ["runEntry"],
          symbol_locations: [{ name: "runEntry", line: 2 }],
        },
      ]);

      // Stale index retains graph hints, but not start lines that may have moved.
      await ctx.service.callTool("release_task", { task_id: t1, lease_id: richClaim.lease_id });
      const shifted = new Date(Date.now() + 5_000);
      await utimes(join(ctx.root, "src/entry.ts"), shifted, shifted);
      const expectedFiles = await ctx.service.callTool("graph_neighbors", {
        paths: ["src/entry.ts", "src/helper.ts"],
        include_symbols: true,
      });
      expect(expectedFiles.stale_reason).toBe("modified_files");
      const staleClaim = await ctx.service.callTool("claim_task", {
        task_id: t2,
        agent_alias: "be",
        include_context: true,
      });
      expect(staleClaim.context_pack?.graph_slice).toEqual(expectedFiles.files);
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
        const expectedLegacy = { edges: [], files: [externalFile, mainFile] };
        expect(await ctx.service.callTool("graph_neighbors", legacyInput)).toEqual(expectedLegacy);
        const fresh = await ctx.service.callTool("claim_task", claimInput);
        const mainWithLocations = {
          ...mainFile,
          symbol_locations: [{ name: "mainEntry", line: 1 }],
        };
        expect(fresh.context_pack?.graph_slice).toEqual([
          { ...externalFile, symbol_locations: [{ name: "externalEntry", line: 2 }] },
          mainWithLocations,
        ]);
        await ctx.service.callTool("release_task", { task_id: taskId, lease_id: fresh.lease_id });

        // Keep the indexed row and disk file untouched; only remove its ctx.root registration.
        await ctx.service.callTool("manage_roots", { action: "remove", path: extRoot });
        expect(await ctx.service.callTool("graph_neighbors", legacyInput)).toEqual(expectedLegacy);
        const removed = await ctx.service.callTool("claim_task", claimInput);
        expect(removed.context_pack?.graph_slice).toEqual([externalFile, mainWithLocations]);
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
    expect(Buffer.byteLength(JSON.stringify(pack), "utf8")).toBeLessThanOrEqual(4096);
  });

  it.each([
    { name: "JSON escaping", heavy: '\u0001"\\'.repeat(450), multibyte: false },
    { name: "multibyte UTF-8", heavy: "界".repeat(1500), multibyte: true },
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
      expect(heavy.length).toBeLessThan(4096);
      if (multibyte) expect(raw.length).toBeLessThan(4096);
      else expect(JSON.stringify(heavy).length).toBeGreaterThan(4096);
      expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(4096);

      const claim = await ctx.service.callTool("claim_task", {
        task_id: id("bounded"),
        include_context: true,
      });
      expect(claim.task).toMatchObject(taskFields);
      expect(claim.context_pack).toEqual({
        epic_summary: "Delivery",
        sync_board_excerpt: excerpt,
        truncated: true,
      });
      expect(Buffer.byteLength(JSON.stringify(claim.context_pack), "utf8")).toBeLessThanOrEqual(
        4096,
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
    const legacyFile = { path: scope, edges: [], symbols: ["界".repeat(1250), "entry", ""] };
    const legacyPack = { epic_summary: "Delivery", graph_slice: [legacyFile] };
    const expected = { ...legacyPack, truncated: true };
    legacyFile.symbols[2] = "x".repeat(4096 - bytes(expected));
    expect(bytes(expected)).toBe(4096);

    const graph = [{ ...legacyFile, symbol_locations: [{ name: "entry", line: 1 }] }];
    const unbounded = { ...legacyPack, graph_slice: graph };
    expect(JSON.stringify(unbounded).length).toBeLessThan(4096);
    expect(bytes(unbounded)).toBeGreaterThan(4096);
    vi.spyOn(graphIndex, "queryClaimGraphSlice").mockReturnValue(graph);

    const claim = await ctx.service.callTool("claim_task", {
      task_id: id("locations"),
      include_context: true,
    });
    expect(claim.context_pack).toEqual(expected);
    expect(bytes(claim.context_pack)).toBe(4096);
  });

  it("shortens a non-graph excerpt without splitting a code point and counts the marker", async () => {
    const { epic } = await ctx.service.callTool("create_epic", {
      title: "Delivery",
      description: "界".repeat(240),
    });
    const { created } = await ctx.service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [plan("excerpt")],
    });
    const [task] = created;
    if (!task) throw new Error("Missing task");
    await ctx.manage("approve_plan", task.task_id);
    const excerpt = `## Decisions\n${"\u0001\u0002\u0003\u0004🚀".repeat(130)}`;
    expect(excerpt.length).toBeLessThanOrEqual(800);
    expect(Buffer.byteLength(JSON.stringify(excerpt), "utf8")).toBeGreaterThan(3600);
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
    expect(Buffer.byteLength(JSON.stringify(pack), "utf8")).toBeLessThanOrEqual(4096);
    const next = Array.from(excerpt.slice(prefix.length))[0];
    expect(next).toBeDefined();
    expect(
      Buffer.byteLength(
        JSON.stringify({ ...pack, sync_board_excerpt: `${prefix}${next}…` }),
        "utf8",
      ),
    ).toBeGreaterThan(4096);
  });
});
