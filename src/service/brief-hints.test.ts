import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIEF_LIMITS, CatenextConfigSchema, InitAnswersSchema } from "@catenext/shared";
import { afterEach, expect, it, vi } from "vitest";
import { generatorVersion } from "../agents/subagents.js";
import { LocalStore } from "../db/store.js";
import { AGENTS_MD, upsertAgentsBlock } from "../init/agents-md.js";
import { buildProjectContext } from "../init/answers.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  AUTO_REINDEX_LOCK_TIMEOUT_MS,
  autoReindexStaleGraph,
  sessionBriefHints,
} from "./brief-hints.js";
import type { ServiceContext } from "./types.js";

afterEach(() => {
  vi.restoreAllMocks();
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

it("emits planned scope overlap and missing --role hints while capping at BRIEF_LIMITS.hints", async () => {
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
      plannedScopeOverlaps: [
        { path: "src/p1.ts", task_ids: ["t3", "t4"] },
        { path: "src/p2.ts", task_ids: ["t3", "t4"] },
        { path: "src/p3.ts", task_ids: ["t3", "t4"] },
        { path: "src/p4.ts", task_ids: ["t3", "t4"] },
      ],
    });
    expect(hints).toContain(
      "Planned scope_files overlap (4): src/p1.ts, src/p2.ts, src/p3.ts, +1 more — keep one owner per file: sequence these tasks.",
    );
    expect(hints.some((h) => h.includes("MCP launched without --role"))).toBe(true);
    expect(hints.length).toBeLessThanOrEqual(BRIEF_LIMITS.hints);
    // Isolation is host-managed: legacy isolation config no longer produces hints.
    expect(hints.some((h) => /isolation|worktree/i.test(h))).toBe(false);
  } finally {
    if (prevRole === undefined) delete process.env.CATENEXT_MCP_ROLE;
    else process.env.CATENEXT_MCP_ROLE = prevRole;
    await rmTemp(dir);
  }
});

it("autoReindexStaleGraph uses short lockTimeoutMs on contention and skips readOnly contexts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catenext-brief-lock-"));
  const stateFile = join(dir, "state.sqlite");
  const lockPath = `${stateFile}.lock`;
  try {
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: "22222222-3333-4444-8555-666666666666",
      repo_name: "test",
    });
    const store = new LocalStore(stateFile, { lockTimeoutMs: 5_000 });
    const freshness = { stale: true, reason: "modified_files", modified_files: ["src/a.ts"] };

    // Read-only context returns null without attempting writeRaw.
    const spy = vi.spyOn(LocalStore.prototype, "writeRaw");
    expect(
      await autoReindexStaleGraph(
        { config, store, stateFile, capabilities: { readOnly: true } },
        [{ rootId: null, dir }],
        freshness,
      ),
    ).toBeNull();
    expect(spy).not.toHaveBeenCalled();

    // Simulate a lock appearing right after the existsSync pre-check (TOCTOU):
    // must time out near AUTO_REINDEX_LOCK_TIMEOUT_MS (150ms) instead of 5000ms.
    const origWriteRaw = LocalStore.prototype.writeRaw;
    spy.mockRestore();
    vi.spyOn(LocalStore.prototype, "writeRaw").mockImplementationOnce(async function (
      this: LocalStore,
      run,
    ) {
      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      );
      return await origWriteRaw.call(this, run);
    });

    const t0 = Date.now();
    const res = await autoReindexStaleGraph(
      { config, store, stateFile },
      [{ rootId: null, dir }],
      freshness,
    );
    const elapsed = Date.now() - t0;
    expect(res).toBeNull();
    expect(elapsed).toBeGreaterThanOrEqual(AUTO_REINDEX_LOCK_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(2_000);
  } finally {
    await rm(lockPath, { force: true });
    await rmTemp(dir);
  }
});
