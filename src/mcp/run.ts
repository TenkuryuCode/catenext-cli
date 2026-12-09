import { resolve } from "node:path";
import type { PlatformId } from "@catenext/shared";
import { ConfigError, findProjectRoot, readConfig } from "../core/config.js";
import { samePath } from "../core/paths.js";
import { checkpointDatabaseFile } from "../db/open.js";
import { MCP_AUTO_ROOT } from "../init/mcp-config.js";
import { LocalService } from "../service/index.js";
import { type McpRole, mcpCrudEnabled } from "./catalog.js";
import { createCatenextMcpServer, type ServerContext } from "./server.js";
import { StdioServerTransport } from "./stdio.js";

export const MAX_CACHED_ROOTS = 4;

/** True when `--root auto` dynamic MCP roots resolution is enabled. */
export function isAutoRoot(root: string | undefined): boolean {
  return root !== undefined && root.trim() === MCP_AUTO_ROOT;
}

/**
 * Tentukan titik awal pencarian project. Fail closed: --root yang kosong, `"auto"`, atau tidak
 * ter-expand (mis. "${CLAUDE_PROJECT_DIR}") tidak boleh diam-diam jatuh ke cwd, karena state bisa
 * tertulis ke project yang salah. Mengembalikan null bila --root tidak valid untuk mode statis.
 */
export function resolveStart(root: string | undefined, cwd: string): string | null {
  if (root === undefined) return cwd;
  if (root.trim() === "" || root.includes("${") || isAutoRoot(root)) return null;
  return root;
}

/**
 * Resolve a single Catenext project root from MCP client roots (`--root auto`).
 * Fail closed when client roots are missing/empty, contain no initialized project,
 * or match multiple distinct Catenext projects (ambiguous workspace).
 */
export async function resolveAutoRoot(
  clientRoots: readonly string[] | undefined,
  findRoot: (start: string) => Promise<string | null> = findProjectRoot,
): Promise<{ ok: true; root: string } | { ok: false; error: string }> {
  if (!clientRoots || clientRoots.length === 0) {
    return {
      ok: false,
      error:
        "--root auto membutuhkan MCP client roots, tetapi klien tidak mengirim root workspace. Gunakan --root /path/ke/repo atau buka folder proyek di IDE yang mendukung MCP roots.",
    };
  }
  const matched: string[] = [];
  for (const candidate of clientRoots) {
    const projectRoot = await findRoot(candidate);
    if (!projectRoot) continue;
    if (!matched.some((existing) => samePath(existing, projectRoot))) {
      matched.push(projectRoot);
    }
  }
  if (matched.length === 0) {
    return {
      ok: false,
      error: `Tidak ada .catenext/config.yaml di MCP workspace roots (${clientRoots.join(", ")}). Jalankan \`catenext init\` di root repo.`,
    };
  }
  if (matched.length > 1) {
    return {
      ok: false,
      error: `Ambigu: ditemukan ${matched.length} proyek Catenext di MCP workspace roots (${matched.join(", ")}). Gunakan --root /path/ke/repo untuk memilih satu proyek.`,
    };
  }
  const [only] = matched;
  if (!only) {
    return {
      ok: false,
      error: `Tidak ada .catenext/config.yaml di MCP workspace roots (${clientRoots.join(", ")}). Jalankan \`catenext init\` di root repo.`,
    };
  }
  return { ok: true, root: only };
}

export interface LoadedRootContext {
  ctx: ServerContext;
  stateFile?: string;
}

interface CachedRootEntry {
  promise: Promise<ServerContext>;
  stateFile?: string;
  evicted: boolean;
}

export interface RootContextCache {
  readonly size: number;
  keys(): string[];
  getOrLoad(
    projectRoot: string,
    loader: (root: string) => Promise<LoadedRootContext>,
  ): Promise<ServerContext>;
  checkpointAll(): void;
}

/**
 * Bounded LRU cache of loaded MCP project contexts (default max 4 roots).
 * Evicting the least-recently-used root or shutting down runs a safe SQLite WAL checkpoint.
 */
export function createRootContextCache(opts?: {
  maxRoots?: number;
  checkpoint?: (stateFile: string) => void;
}): RootContextCache {
  const maxRoots = Math.max(1, opts?.maxRoots ?? MAX_CACHED_ROOTS);
  const checkpoint =
    opts?.checkpoint ??
    ((stateFile: string) => {
      try {
        checkpointDatabaseFile(stateFile, { onlyIfSidecarExists: true });
      } catch {
        /* ignore checkpoint errors on eviction/shutdown */
      }
    });
  const entries = new Map<string, CachedRootEntry>();

  const safeCheckpoint = (stateFile: string | undefined): void => {
    if (!stateFile) return;
    try {
      checkpoint(stateFile);
    } catch {
      /* ignore checkpoint errors on eviction/shutdown */
    }
  };

  return {
    get size(): number {
      return entries.size;
    },
    keys(): string[] {
      return [...entries.keys()];
    },
    async getOrLoad(
      projectRoot: string,
      loader: (root: string) => Promise<LoadedRootContext>,
    ): Promise<ServerContext> {
      const key = resolve(projectRoot);
      const existing = entries.get(key);
      if (existing) {
        // LRU touch: move to most-recently-used tail.
        entries.delete(key);
        entries.set(key, existing);
        return existing.promise;
      }

      if (entries.size >= maxRoots) {
        const lruKey = entries.keys().next().value;
        if (lruKey !== undefined) {
          const evictedEntry = entries.get(lruKey);
          entries.delete(lruKey);
          if (evictedEntry) {
            evictedEntry.evicted = true;
            safeCheckpoint(evictedEntry.stateFile);
          }
        }
      }

      const entry: CachedRootEntry = {
        promise: Promise.resolve({ ok: false, error: "uninitialized" }),
        evicted: false,
      };
      entry.promise = loader(key)
        .then(({ ctx, stateFile }) => {
          if (ctx.ok) {
            entry.stateFile = stateFile;
            if (entry.evicted) safeCheckpoint(stateFile);
          } else if (entries.get(key) === entry) {
            entries.delete(key);
          }
          return ctx;
        })
        .catch((err) => {
          if (entries.get(key) === entry) entries.delete(key);
          throw err;
        });

      entries.set(key, entry);
      return entry.promise;
    },
    checkpointAll(): void {
      for (const entry of entries.values()) {
        safeCheckpoint(entry.stateFile);
      }
    },
  };
}

/** stdout khusus protokol MCP. Muat config secara lazy agar tool memberi petunjuk bila belum init. */
export async function runMcpServer(opts: {
  root?: string;
  role?: McpRole;
  platform?: PlatformId;
  version: string;
  allowCrud?: boolean;
}) {
  const allowCrud = mcpCrudEnabled(opts.role, opts.allowCrud);
  // Hint surface for session_brief when launch omitted --role (full catalog).
  process.env.CATENEXT_MCP_ROLE = opts.role ?? "";
  const cache = createRootContextCache({ maxRoots: MAX_CACHED_ROOTS });
  const autoMode = isAutoRoot(opts.root);
  let fixedProjectRoot: string | undefined;
  let lastAutoRootsRef: readonly string[] | undefined;
  let lastAutoProjectRoot: string | undefined;

  const loadRoot = async (projectRoot: string): Promise<LoadedRootContext> => {
    try {
      const config = await readConfig(projectRoot);
      // MCP selalu agen: approve/approve_plan ditolak di LocalService.
      const service = new LocalService(projectRoot, config, "agent", { allowCrud });
      process.stderr.write(
        `[catenext] repo "${config.repo_name}" (project ${config.project_id}) dari ${projectRoot}\n`,
      );
      return {
        ctx: { ok: true, service, root: projectRoot },
        stateFile: service.stateFile,
      };
    } catch (err) {
      if (err instanceof ConfigError) return { ctx: { ok: false, error: err.message } };
      throw err;
    }
  };

  const server = createCatenextMcpServer({
    version: opts.version,
    role: opts.role,
    platform: opts.platform,
    allowCrud,
    context: async (clientRoots) => {
      if (autoMode) {
        if (clientRoots && clientRoots === lastAutoRootsRef && lastAutoProjectRoot) {
          return cache.getOrLoad(lastAutoProjectRoot, loadRoot);
        }
        const resolved = await resolveAutoRoot(clientRoots);
        if (!resolved.ok) {
          lastAutoRootsRef = undefined;
          lastAutoProjectRoot = undefined;
          return { ok: false, error: resolved.error };
        }
        lastAutoRootsRef = clientRoots;
        lastAutoProjectRoot = resolved.root;
        return cache.getOrLoad(resolved.root, loadRoot);
      }

      if (fixedProjectRoot) {
        return cache.getOrLoad(fixedProjectRoot, loadRoot);
      }
      const start = resolveStart(opts.root, process.cwd());
      if (start === null) {
        return {
          ok: false,
          error: `--root "${opts.root}" tidak ter-resolve. Isi dengan path absolut repo, mis. \`--root /path/ke/repo\`.`,
        };
      }
      const root = await findProjectRoot(start);
      if (!root) {
        return {
          ok: false,
          error: `Tidak ada .catenext/config.yaml di ${start} atau folder induknya. Jalankan \`catenext init\` di root repo.`,
        };
      }
      fixedProjectRoot = root;
      return cache.getOrLoad(root, loadRoot);
    },
  });

  let shuttingDown = false;
  const runCheckpoint = () => {
    cache.checkpointAll();
  };

  const onBeforeExit = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    void server.close().catch(() => undefined);
    runCheckpoint();
  };

  const onSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("beforeExit", onBeforeExit);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    void server
      .close()
      .catch(() => undefined)
      .finally(() => {
        runCheckpoint();
        process.exit(0);
      });
  };

  process.once("beforeExit", onBeforeExit);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  await server.connect(new StdioServerTransport());
}
