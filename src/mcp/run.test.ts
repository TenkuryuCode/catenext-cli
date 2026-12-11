import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { entryMatchesRoot, MCP_AUTO_ROOT, scopedEntry } from "../init/mcp-config.js";
import type { ClientAdapter } from "../platforms/types.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  createRootContextCache,
  createRuntimeMcpServer,
  isAutoRoot,
  MAX_CACHED_ROOTS,
  resolveAutoRoot,
  resolveStart,
} from "./run.js";
import type { ServerContext } from "./server.js";
import type { McpTransport } from "./stdio.js";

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

  it("tidak mengevict root sehat saat loader gagal atau melempar error", async () => {
    const checkpointed: string[] = [];
    const cache = createRootContextCache({
      maxRoots: 2,
      checkpoint: (stateFile) => checkpointed.push(stateFile),
    });

    const r1 = resolve("/tmp/lru-keep-1");
    const r2 = resolve("/tmp/lru-keep-2");
    const rFail = resolve("/tmp/lru-fail-3");
    const rThrow = resolve("/tmp/lru-throw-4");
    const rOk = resolve("/tmp/lru-ok-5");

    const okLoader = async (root: string) => ({
      ctx: mockCtx(root),
      stateFile: `${root}/.catenext/catenext.sqlite`,
    });

    await cache.getOrLoad(r1, okLoader);
    await cache.getOrLoad(r2, okLoader);
    expect(cache.keys()).toEqual([r1, r2]);
    expect(checkpointed).toEqual([]);

    // Soft failure ({ ok: false }) must NOT evict r1.
    const failed = await cache.getOrLoad(rFail, async () => ({
      ctx: { ok: false, error: "bad config" },
    }));
    expect(failed.ok).toBe(false);
    expect(cache.size).toBe(2);
    expect(cache.keys()).toEqual([r1, r2]);
    expect(checkpointed).toEqual([]);

    // Hard rejection must NOT evict r1.
    await expect(
      cache.getOrLoad(rThrow, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(cache.size).toBe(2);
    expect(cache.keys()).toEqual([r1, r2]);
    expect(checkpointed).toEqual([]);

    // Only a succeeding load evicts r1 and checkpoints its WAL.
    const loaded = await cache.getOrLoad(rOk, okLoader);
    expect(loaded.ok).toBe(true);
    expect(cache.size).toBe(2);
    expect(cache.keys()).toEqual([r2, rOk]);
    expect(checkpointed).toEqual([`${r1}/.catenext/catenext.sqlite`]);
  });

  it("mencocokkan cache key dengan samePath (symlink & case-insensitive FS)", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "catenext-lru-samepath-"));
    try {
      const realRepo = resolve(sandbox, "real-repo");
      const symlinkRepo = resolve(sandbox, "symlink-repo");
      await mkdir(realRepo, { recursive: true });
      await symlink(realRepo, symlinkRepo);

      let loads = 0;
      const cache = createRootContextCache({ maxRoots: 2, checkpoint: () => undefined });
      const loader = async (root: string) => {
        loads += 1;
        return {
          ctx: mockCtx(root),
          stateFile: `${root}/.catenext/catenext.sqlite`,
          mcpConfig: { profile: "minimal" as const },
        };
      };

      const first = await cache.getOrLoad(realRepo, loader);
      const second = await cache.getOrLoad(symlinkRepo, loader);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(loads).toBe(1);
      expect(cache.size).toBe(1);
      expect(cache.getMcpConfig(symlinkRepo)).toEqual({ profile: "minimal" });

      // Simulated Windows case-insensitive matching.
      let winLoads = 0;
      const winCache = createRootContextCache({
        maxRoots: 2,
        checkpoint: () => undefined,
        pathOptions: { platform: "win32" },
      });
      await winCache.getOrLoad("C:\\Work\\MyRepo", async (root) => {
        winLoads += 1;
        return { ctx: mockCtx(root) };
      });
      await winCache.getOrLoad("c:\\work\\myrepo", async (root) => {
        winLoads += 1;
        return { ctx: mockCtx(root) };
      });
      expect(winLoads).toBe(1);
      expect(winCache.size).toBe(1);
    } finally {
      await rmTemp(sandbox);
    }
  });
});

async function writeProjectConfig(dir: string, repoName: string, mcpYaml?: string): Promise<void> {
  await mkdir(join(dir, ".catenext"), { recursive: true });
  const lines = [
    "schema_version: 1",
    `project_id: ${randomUUID()}`,
    `repo_name: ${repoName}`,
    "stack:",
    "  - typescript",
  ];
  if (mcpYaml) lines.push(mcpYaml);
  await writeFile(join(dir, ".catenext", "config.yaml"), `${lines.join("\n")}\n`, "utf8");
}

function linkTransport(a: InMemoryTransport): McpTransport {
  const transport: McpTransport = {
    async start() {
      a.onmessage = transport.onmessage;
      a.onclose = transport.onclose;
      await a.start();
    },
    close: () => a.close(),
    send: (msg) => a.send("error" in msg ? { ...msg, id: msg.id ?? undefined } : msg),
  };
  return transport;
}

async function listAllTools(client: {
  listTools: (params?: { cursor?: string }) => Promise<{ tools: Tool[]; nextCursor?: string }>;
}): Promise<{ tools: Tool[]; pages: number }> {
  const all: Tool[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    pages += 1;
    all.push(...res.tools);
    cursor = res.nextCursor;
  } while (cursor);
  return { tools: all, pages };
}

describe("createRuntimeMcpServer (wiring mcp: config & dynamic multi-root switching)", () => {
  it("menerapkan mcp: config statis (profile, modules, include/exclude, compact, root_strategy: fixed)", async () => {
    const repo = await mkdtemp(join(tmpdir(), "catenext-mcp-static-"));
    try {
      await writeProjectConfig(
        repo,
        "static-repo",
        [
          "mcp:",
          "  profile: minimal",
          "  root_strategy: fixed",
          "  compact: off",
          "  modules:",
          "    docs: false",
          "  include_tools:",
          "    - list_personas",
          "  exclude_tools:",
          "    - get_project_board",
        ].join("\n"),
      );

      const { server, cache } = await createRuntimeMcpServer({
        root: repo,
        role: "orchestrator",
        version: "test",
        log: () => undefined,
      });

      let rootsRequested = 0;
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "antigravity", version: "1.0.0" },
        { capabilities: { roots: { listChanged: true } } },
      );
      client.setRequestHandler(ListRootsRequestSchema, async () => {
        rootsRequested += 1;
        return { roots: [{ uri: pathToFileURL(repo).href }] };
      });

      await Promise.all([server.connect(linkTransport(a)), client.connect(b)]);
      try {
        // compact: off -> single unpaginated page even with role=orchestrator
        const { tools, pages } = await listAllTools(client);
        expect(pages).toBe(1);
        const names = tools.map((t) => t.name);
        expect(names).toContain("session_brief");
        expect(names).toContain("list_personas");
        expect(names).not.toContain("get_project_board");
        expect(names).not.toContain("get_document");
        expect(names).not.toContain("graph_summary");

        // Excluded tool is rejected at tools/call time
        await expect(
          client.callTool({ name: "get_project_board", arguments: {} }),
        ).rejects.toMatchObject({ code: -32602 });

        // Included tool works
        const res = await client.callTool({ name: "list_personas", arguments: {} });
        expect(res.isError).not.toBe(true);

        // root_strategy: fixed -> server never requests roots/list
        expect(rootsRequested).toBe(0);
      } finally {
        await client.close();
        await server.close();
        cache.checkpointAll();
      }
    } finally {
      await rmTemp(repo);
    }
  });

  it("memperbarui catalog & enforcement mcp: secara dinamis saat pindah root (--root auto)", async () => {
    const repoA = await mkdtemp(join(tmpdir(), "catenext-mcp-auto-a-"));
    const repoB = await mkdtemp(join(tmpdir(), "catenext-mcp-auto-b-"));
    try {
      await writeProjectConfig(
        repoA,
        "alpha-repo",
        [
          "mcp:",
          "  profile: minimal",
          "  compact: off",
          "  exclude_tools:",
          "    - get_project_board",
        ].join("\n"),
      );
      await writeProjectConfig(
        repoB,
        "beta-repo",
        [
          "mcp:",
          "  profile: code-intel",
          "  compact: always",
          "  include_tools:",
          "    - list_personas",
        ].join("\n"),
      );

      let activeRoots = [{ uri: pathToFileURL(repoA).href, name: "alpha" }];
      const rootsSeen: Array<readonly string[]> = [];

      const { server, cache } = await createRuntimeMcpServer({
        root: MCP_AUTO_ROOT,
        role: "orchestrator",
        version: "test",
        log: () => undefined,
        onRootsChanged: (roots) => rootsSeen.push(roots),
      });

      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "antigravity", version: "1.0.0" },
        { capabilities: { roots: { listChanged: true } } },
      );
      client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: activeRoots }));

      await Promise.all([server.connect(linkTransport(a)), client.connect(b)]);
      try {
        // Root A: minimal profile, compact: off, get_project_board excluded, graph_summary absent
        const listA = await listAllTools(client);
        expect(listA.pages).toBe(1);
        const namesA = listA.tools.map((t) => t.name);
        expect(namesA).toContain("session_brief");
        expect(namesA).not.toContain("get_project_board");
        expect(namesA).not.toContain("graph_summary");
        expect(namesA).not.toContain("list_personas");

        await expect(
          client.callTool({ name: "get_project_board", arguments: {} }),
        ).rejects.toMatchObject({ code: -32602 });

        // Switch client workspace root to Repo B
        activeRoots = [{ uri: pathToFileURL(repoB).href, name: "beta" }];
        await client.sendRootsListChanged();

        const deadline = Date.now() + 2000;
        while (rootsSeen.length < 2 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }

        // Root B: code-intel profile + list_personas included, compact: always
        const listB = await listAllTools(client);
        const namesB = listB.tools.map((t) => t.name);
        expect(namesB).toContain("graph_summary");
        expect(namesB).toContain("code_map");
        expect(namesB).toContain("list_personas");
        expect(namesB).not.toContain("create_epic");

        const personasRes = await client.callTool({ name: "list_personas", arguments: {} });
        expect(personasRes.isError).not.toBe(true);
      } finally {
        await client.close();
        await server.close();
        cache.checkpointAll();
      }
    } finally {
      await rmTemp(repoA);
      await rmTemp(repoB);
    }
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
