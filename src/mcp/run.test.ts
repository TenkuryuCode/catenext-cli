import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { entryMatchesRoot, MCP_AUTO_ROOT, scopedEntry } from "../init/mcp-config.js";
import type { ClientAdapter } from "../platforms/types.js";
import {
  createRootContextCache,
  isAutoRoot,
  MAX_CACHED_ROOTS,
  resolveAutoRoot,
  resolveStart,
} from "./run.js";
import type { ServerContext } from "./server.js";

const mockCtx = (root: string): ServerContext => ({
  ok: true,
  root,
  service: {
    async callTool() {
      return { ok: true };
    },
  } as unknown as Extract<ServerContext, { ok: true }>["service"],
});

describe("resolveStart (--root fail closed)", () => {
  it("tanpa --root memakai cwd", () => {
    expect(resolveStart(undefined, "/repo")).toBe("/repo");
  });

  it("menerima path absolut apa adanya", () => {
    expect(resolveStart("/abs/repo", "/repo")).toBe("/abs/repo");
  });

  it("menolak placeholder yang tidak ter-expand alih-alih jatuh ke cwd", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: string literal placeholder yang sengaja diuji.
    expect(resolveStart("${CLAUDE_PROJECT_DIR}", "/other")).toBeNull();
  });

  it("menolak --root kosong atau spasi saja", () => {
    expect(resolveStart("", "/other")).toBeNull();
    expect(resolveStart("   ", "/other")).toBeNull();
  });

  it("membedakan --root auto dari mode statis", () => {
    expect(isAutoRoot("auto")).toBe(true);
    expect(isAutoRoot("  auto  ")).toBe(true);
    expect(isAutoRoot(undefined)).toBe(false);
    expect(isAutoRoot("/repo")).toBe(false);
    expect(resolveStart("auto", "/other")).toBeNull();
  });
});

describe("resolveAutoRoot (--root auto fail closed)", () => {
  it("gagal tertutup saat MCP client roots kosong atau tidak tersedia", async () => {
    const missing = await resolveAutoRoot(undefined);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/--root auto/);

    const empty = await resolveAutoRoot([]);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toMatch(/--root auto/);
  });

  it("gagal tertutup saat tidak ada proyek Catenext di client roots", async () => {
    const res = await resolveAutoRoot(["/tmp/uninitialized"], async () => null);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/catenext init/);
  });

  it("gagal tertutup saat ditemukan lebih dari satu proyek Catenext (ambigu)", async () => {
    const res = await resolveAutoRoot(["/ws/a", "/ws/b"], async (candidate) => candidate);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/Ambigu/);
  });

  it("berhasil saat satu proyek unik ditemukan (termasuk beberapa subfolder monorepo)", async () => {
    const single = await resolveAutoRoot(["/ws/repo-a"], async () => "/ws/repo-a");
    expect(single).toEqual({ ok: true, root: "/ws/repo-a" });

    const monorepo = await resolveAutoRoot(
      ["/ws/repo-a/apps/web", "/ws/repo-a/packages/shared"],
      async () => "/ws/repo-a",
    );
    expect(monorepo).toEqual({ ok: true, root: "/ws/repo-a" });
  });
});

describe("createRootContextCache (bounded LRU + WAL checkpoint)", () => {
  it("membatasi cache hingga MAX_CACHED_ROOTS (4) dan melakukan checkpoint saat eviksi & shutdown", async () => {
    expect(MAX_CACHED_ROOTS).toBe(4);
    const checkpointed: string[] = [];
    let loadCount = 0;
    const cache = createRootContextCache({
      maxRoots: 4,
      checkpoint: (stateFile) => checkpointed.push(stateFile),
    });

    const loader = async (root: string) => {
      loadCount += 1;
      return { ctx: mockCtx(root), stateFile: `${root}/.catenext/catenext.sqlite` };
    };

    const r1 = resolve("/tmp/lru-r1");
    const r2 = resolve("/tmp/lru-r2");
    const r3 = resolve("/tmp/lru-r3");
    const r4 = resolve("/tmp/lru-r4");
    const r5 = resolve("/tmp/lru-r5");

    await cache.getOrLoad(r1, loader);
    await cache.getOrLoad(r2, loader);
    await cache.getOrLoad(r3, loader);
    await cache.getOrLoad(r4, loader);
    expect(cache.size).toBe(4);
    expect(loadCount).toBe(4);
    expect(checkpointed).toEqual([]);

    // Touch r1 so r2 becomes the least-recently-used entry.
    await cache.getOrLoad(r1, loader);
    expect(loadCount).toBe(4);
    expect(cache.keys()).toEqual([r2, r3, r4, r1]);

    // Loading r5 evicts r2 and checkpoints its SQLite WAL.
    await cache.getOrLoad(r5, loader);
    expect(cache.size).toBe(4);
    expect(loadCount).toBe(5);
    expect(cache.keys()).toEqual([r3, r4, r1, r5]);
    expect(checkpointed).toEqual([`${r2}/.catenext/catenext.sqlite`]);

    // Shutdown checkpoints every remaining cached root.
    cache.checkpointAll();
    expect(checkpointed).toEqual([
      `${r2}/.catenext/catenext.sqlite`,
      `${r3}/.catenext/catenext.sqlite`,
      `${r4}/.catenext/catenext.sqlite`,
      `${r1}/.catenext/catenext.sqlite`,
      `${r5}/.catenext/catenext.sqlite`,
    ]);
  });

  it("tidak menyimpan konteks yang gagal dimuat ke dalam cache", async () => {
    const cache = createRootContextCache({ maxRoots: 4, checkpoint: () => undefined });
    const r1 = resolve("/tmp/lru-fail");
    let attempts = 0;

    const first = await cache.getOrLoad(r1, async () => {
      attempts += 1;
      return { ctx: { ok: false, error: "missing config" } };
    });
    expect(first.ok).toBe(false);
    expect(cache.size).toBe(0);

    const second = await cache.getOrLoad(r1, async (root) => {
      attempts += 1;
      return { ctx: mockCtx(root), stateFile: `${root}/.catenext/catenext.sqlite` };
    });
    expect(second.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(cache.size).toBe(1);
  });
});

describe("mcp-config --root auto support", () => {
  const adapter: ClientAdapter = {
    ids: ["antigravity"],
    label: "Antigravity",
    path: ".gemini/antigravity/mcp_config.json",
    kind: "json",
  };

  it("mendukung --root auto pada scopedEntry dan entryMatchesRoot sambil menjaga backward compatibility", () => {
    const repoRoot = resolve("/tmp/sample-repo");
    const fixed = scopedEntry(
      repoRoot,
      adapter,
      { command: "/usr/bin/node", args: ["/opt/catenext/dist/index.js"] },
      "orchestrator",
      "antigravity",
      "darwin",
    );
    expect(fixed.args.slice(-2)).toEqual(["--root", repoRoot]);
    expect(entryMatchesRoot(fixed, repoRoot, adapter)).toBe(true);
    expect(entryMatchesRoot(fixed, resolve("/tmp/other-repo"), adapter)).toBe(false);

    const auto = scopedEntry(
      repoRoot,
      adapter,
      { command: "/usr/bin/node", args: ["/opt/catenext/dist/index.js"] },
      "orchestrator",
      "antigravity",
      "darwin",
      false,
      "auto",
    );
    expect(auto.args.slice(-2)).toEqual(["--root", MCP_AUTO_ROOT]);
    expect(entryMatchesRoot(auto, repoRoot, adapter)).toBe(true);
    expect(entryMatchesRoot(auto, resolve("/tmp/any-other-repo"), adapter)).toBe(true);
  });
});
