import { resolve } from "node:path";
import type { McpConfig, PlatformId } from "@catenext/shared";
import { ConfigError, findProjectRoot, readConfig } from "../core/config.js";
import { type PathOptions, samePath } from "../core/paths.js";
import { checkpointDatabaseFile } from "../db/open.js";
import { MCP_AUTO_ROOT } from "../init/mcp-config.js";
import { LocalService } from "../service/index.js";
import { type McpRole, mcpCrudEnabled } from "./catalog.js";
import { type CatenextMcpServer, createCatenextMcpServer, type ServerContext } from "./server.js";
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
  mcpConfig?: McpConfig;
}

interface CachedRootEntry {
  ctx: Extract<ServerContext, { ok: true }>;
  stateFile?: string;
  mcpConfig?: McpConfig;
}

export interface RootContextCache {
  readonly size: number;
  keys(): string[];
  getMcpConfig(projectRoot: string): McpConfig | undefined;
  getOrLoad(
    projectRoot: string,
    loader: (root: string) => Promise<LoadedRootContext>,
  ): Promise<ServerContext>;
  checkpointAll(): void;
}

/**
 * Bounded LRU cache of loaded MCP project contexts (default max 4 roots).
 * Matches keys via `samePath` (case-insensitive FS & symlink safe), evicts the
 * least-recently-used entry ONLY AFTER a new load succeeds, and runs a safe
 * SQLite WAL checkpoint on eviction and shutdown.
 */
export function createRootContextCache(opts?: {
  maxRoots?: number;
  checkpoint?: (stateFile: string) => void;
  pathOptions?: PathOptions;
}): RootContextCache {
  const maxRoots = Math.max(1, opts?.maxRoots ?? MAX_CACHED_ROOTS);
  const pathOptions = opts?.pathOptions;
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
  const inFlight = new Map<string, Promise<LoadedRootContext>>();

  const findMatchingKey = <T>(map: Map<string, T>, target: string): string | undefined => {
    if (map.has(target)) return target;
    for (const existingKey of map.keys()) {
      if (samePath(existingKey, target, pathOptions)) return existingKey;
    }
    return undefined;
  };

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
    getMcpConfig(projectRoot: string): McpConfig | undefined {
      const key = resolve(projectRoot);
      const matchedKey = findMatchingKey(entries, key);
      return matchedKey !== undefined ? entries.get(matchedKey)?.mcpConfig : undefined;
    },
    async getOrLoad(
      projectRoot: string,
      loader: (root: string) => Promise<LoadedRootContext>,
    ): Promise<ServerContext> {
      const key = resolve(projectRoot);
      const matchedKey = findMatchingKey(entries, key);
      if (matchedKey !== undefined) {
        const existing = entries.get(matchedKey);
        if (existing) {
          // LRU touch: move to most-recently-used tail.
          entries.delete(matchedKey);
          entries.set(matchedKey, existing);
          return existing.ctx;
        }
      }

      const inFlightKey = findMatchingKey(inFlight, key);
      if (inFlightKey !== undefined) {
        const pending = inFlight.get(inFlightKey);
        if (pending) return pending.then((loaded) => loaded.ctx);
      }

      const loadPromise = Promise.resolve()
        .then(() => loader(key))
        .then((loaded) => {
          inFlight.delete(key);
          if (loaded.ctx.ok) {
            const existingKey = findMatchingKey(entries, key);
            if (existingKey !== undefined) {
              entries.delete(existingKey);
            } else {
              while (entries.size >= maxRoots) {
                const lruKey = entries.keys().next().value;
                if (lruKey === undefined) break;
                const evictedEntry = entries.get(lruKey);
                entries.delete(lruKey);
                if (evictedEntry) {
                  safeCheckpoint(evictedEntry.stateFile);
                }
              }
            }
            entries.set(key, {
              ctx: loaded.ctx,
              stateFile: loaded.stateFile,
              mcpConfig: loaded.mcpConfig,
            });
          }
          return loaded;
        })
        .catch((err) => {
          inFlight.delete(key);
          throw err;
        });

      inFlight.set(key, loadPromise);
      return loadPromise.then((loaded) => loaded.ctx);
    },
    checkpointAll(): void {
      for (const entry of entries.values()) {
        safeCheckpoint(entry.stateFile);
      }
    },
  };
}

export interface RunMcpServerOptions {
  root?: string;
  role?: McpRole;
  platform?: PlatformId;
  version: string;
  allowCrud?: boolean;
  /** Override cwd for static root resolution (primarily for tests). */
  cwd?: string;
  /** Override stderr log sink (primarily for tests). */
  log?: (message: string) => void;
  /** Override `roots/list` timeout in ms (primarily for tests). */
  rootsTimeoutMs?: number;
  /** Optional notification hook invoked when client MCP roots are refreshed. */
  onRootsChanged?: (roots: readonly string[]) => void;
}

/**
 * Construct the runtime MCP server wired to `.catenext/config.yaml` (`mcp:`) and the
 * bounded multi-root LRU cache, without attaching stdio or process signal handlers.
 */
export async function createRuntimeMcpServer(
  opts: RunMcpServerOptions,
): Promise<{ server: CatenextMcpServer; cache: RootContextCache }> {
  const allowCrud = mcpCrudEnabled(opts.role, opts.allowCrud);
  const cwd = opts.cwd ?? process.cwd();
  const cache = createRootContextCache({ maxRoots: MAX_CACHED_ROOTS });
  const autoMode = isAutoRoot(opts.root);
  let fixedProjectRoot: string | undefined;
  let initialMcpConfig: McpConfig | undefined;
  let lastAutoRootsRef: readonly string[] | undefined;
  let lastAutoProjectRoot: string | undefined;

  // In static mode, pre-read `mcp:` config if a project already exists so `root_strategy`
  // (e.g. `fixed`) and initial tool filtering take effect immediately at `initialize`.
  if (!autoMode) {
    const start = resolveStart(opts.root, cwd);
    if (start !== null) {
      const found = await findProjectRoot(start);
      if (found) {
        fixedProjectRoot = found;
        try {
          const config = await readConfig(found);
          initialMcpConfig = config.mcp;
        } catch (err) {
          if (!(err instanceof ConfigError)) throw err;
        }
      }
    }
  }

  const loadRoot = async (projectRoot: string): Promise<LoadedRootContext> => {
    try {
      const config = await readConfig(projectRoot);
      // MCP selalu agen: approve/approve_plan ditolak di LocalService.
      const service = new LocalService(projectRoot, config, "agent", { allowCrud });
      if (opts.log) {
        opts.log(`repo "${config.repo_name}" (project ${config.project_id}) dari ${projectRoot}`);
      } else {
        process.stderr.write(
          `[catenext] repo "${config.repo_name}" (project ${config.project_id}) dari ${projectRoot}\n`,
        );
      }
      return {
        ctx: { ok: true, service, root: projectRoot },
        stateFile: service.stateFile,
        mcpConfig: config.mcp,
      };
    } catch (err) {
      if (err instanceof ConfigError) return { ctx: { ok: false, error: err.message } };
      throw err;
    }
  };

  const resolveTargetRoot = async (
    clientRoots: readonly string[] | undefined,
  ): Promise<{ ok: true; root: string } | { ok: false; error: string }> => {
    const useClientRoots =
      autoMode ||
      (opts.root === undefined &&
        initialMcpConfig?.root_strategy === "client_roots" &&
        clientRoots !== undefined &&
        clientRoots.length > 0);

    if (useClientRoots) {
      if (clientRoots && clientRoots === lastAutoRootsRef && lastAutoProjectRoot) {
        return { ok: true, root: lastAutoProjectRoot };
      }
      const resolved = await resolveAutoRoot(clientRoots);
      if (!resolved.ok) {
        lastAutoRootsRef = undefined;
        lastAutoProjectRoot = undefined;
        return resolved;
      }
      lastAutoRootsRef = clientRoots;
      lastAutoProjectRoot = resolved.root;
      return { ok: true, root: resolved.root };
    }

    if (fixedProjectRoot) {
      return { ok: true, root: fixedProjectRoot };
    }
    const start = resolveStart(opts.root, cwd);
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
    return { ok: true, root };
  };

  const server = createCatenextMcpServer({
    version: opts.version,
    role: opts.role,
    platform: opts.platform,
    allowCrud,
    log: opts.log,
    rootsTimeoutMs: opts.rootsTimeoutMs,
    onRootsChanged: opts.onRootsChanged,
    mcpConfig: initialMcpConfig,
    resolveMcpConfig: async (clientRoots) => {
      const target = await resolveTargetRoot(clientRoots);
      if (!target.ok) return initialMcpConfig;
      const loaded = await cache.getOrLoad(target.root, loadRoot);
      if (!loaded.ok) return initialMcpConfig;
      return cache.getMcpConfig(target.root);
    },
    context: async (clientRoots) => {
      const target = await resolveTargetRoot(clientRoots);
      if (!target.ok) return target;
      return cache.getOrLoad(target.root, loadRoot);
    },
  });

  return { server, cache };
}

/** stdout khusus protokol MCP. Muat config secara lazy agar tool memberi petunjuk bila belum init. */
export async function runMcpServer(opts: {
  root?: string;
  role?: McpRole;
  platform?: PlatformId;
  version: string;
  allowCrud?: boolean;
}) {
  // Hint surface for session_brief when launch omitted --role (full catalog).
  process.env.CATENEXT_MCP_ROLE = opts.role ?? "";
  const { server, cache } = await createRuntimeMcpServer(opts);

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
