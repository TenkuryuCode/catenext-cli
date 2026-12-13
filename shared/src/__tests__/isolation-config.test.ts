import { describe, expect, it } from "vitest";
import {
  CatenextConfigSchema,
  DEFAULT_ISOLATION_MAX_PARALLEL,
  DEFAULT_ISOLATION_MAX_WORKTREES,
  DEFAULT_LEASE_TTL_MINUTES,
  DEFAULT_SETUP_TIMEOUT_S,
  DEFAULT_VERIFY_MAX_WORKERS,
  ISOLATION_MODES,
  LeaseConfigSchema,
  resolveInplaceEpicBranch,
  resolveIsolationMode,
  resolveLeaseMs,
  resolveMaxParallel,
} from "../index.js";

const PROJECT_ID = "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f";

const base = { schema_version: 1, project_id: PROJECT_ID, repo_name: "catenext" };

describe("CatenextConfigSchema isolation keys", () => {
  it("keeps old config valid and resolves legacy task mode", () => {
    const cfg = CatenextConfigSchema.parse(base);
    expect(cfg.isolation).toBeUndefined();
    expect(cfg.setup).toBeUndefined();
    expect(cfg.cache).toBeUndefined();
    expect(cfg.verify).toBeUndefined();
    expect(cfg.cleanup).toBeUndefined();
    expect(resolveIsolationMode(cfg)).toBe("task");
    expect(resolveMaxParallel(cfg)).toBe(DEFAULT_ISOLATION_MAX_PARALLEL);
    expect(resolveInplaceEpicBranch(cfg)).toBe(true);
  });

  it("fills defaults for partial sections", () => {
    const cfg = CatenextConfigSchema.parse({
      ...base,
      isolation: { mode: "epic" },
      setup: {},
      cache: {},
      verify: {},
      cleanup: { after: "integrate" },
    });
    expect(cfg.isolation).toEqual({
      mode: "epic",
      max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES,
      max_parallel: DEFAULT_ISOLATION_MAX_PARALLEL,
      epic_branch: true,
    });
    expect(cfg.setup).toEqual({ install: "auto", timeout_s: DEFAULT_SETUP_TIMEOUT_S });
    expect(cfg.cache).toEqual({ env: {} });
    expect(cfg.verify).toEqual({ max_workers: DEFAULT_VERIFY_MAX_WORKERS });
    expect(resolveIsolationMode(cfg)).toBe("epic");
    expect(resolveMaxParallel(cfg)).toBe(2);
    expect(resolveInplaceEpicBranch(cfg)).toBe(true);
    expect(DEFAULT_ISOLATION_MAX_WORKTREES).toBe(2);
    expect(DEFAULT_ISOLATION_MAX_PARALLEL).toBe(2);
    expect(DEFAULT_SETUP_TIMEOUT_S).toBe(900);
    expect(DEFAULT_VERIFY_MAX_WORKERS).toBe(2);
  });

  it("accepts full valid config", () => {
    const cfg = CatenextConfigSchema.parse({
      ...base,
      isolation: { mode: "task", max_worktrees: 4 },
      setup: { install: ["pnpm", "install", "--frozen-lockfile"], timeout_s: 600 },
      cache: { env: { TURBO_CACHE_DIR: "/tmp/turbo", _X1: "" } },
      verify: { task: ["pnpm", "test"], integrate: ["pnpm", "build"], max_workers: 1 },
      cleanup: { after: "ask" },
    });
    expect(cfg.setup?.install).toEqual(["pnpm", "install", "--frozen-lockfile"]);
    expect(cfg.cleanup?.after).toBe("ask");
  });

  it("accepts inplace isolation mode and lists inplace in ISOLATION_MODES", () => {
    expect([...ISOLATION_MODES]).toEqual(["epic", "task", "inplace"]);
    const cfg = CatenextConfigSchema.parse({ ...base, isolation: { mode: "inplace" } });
    expect(cfg.isolation).toEqual({
      mode: "inplace",
      max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES,
      max_parallel: DEFAULT_ISOLATION_MAX_PARALLEL,
      epic_branch: true,
    });
    expect(resolveIsolationMode(cfg)).toBe("inplace");
    expect(resolveMaxParallel(cfg)).toBe(2);
    expect(resolveInplaceEpicBranch(cfg)).toBe(true);

    const custom = CatenextConfigSchema.parse({
      ...base,
      isolation: { mode: "inplace", max_parallel: 4, epic_branch: false },
    });
    expect(resolveMaxParallel(custom)).toBe(4);
    expect(resolveInplaceEpicBranch(custom)).toBe(false);
  });

  it("validates lease config and resolves lease TTL in ms (default 10m)", () => {
    expect(DEFAULT_LEASE_TTL_MINUTES).toBe(10);
    const absent = CatenextConfigSchema.parse(base);
    expect(absent.lease).toBeUndefined();
    expect(resolveLeaseMs(absent)).toBe(10 * 60 * 1000);

    const defaulted = CatenextConfigSchema.parse({ ...base, lease: {} });
    expect(defaulted.lease).toEqual({ ttl_minutes: 10 });
    expect(resolveLeaseMs(defaulted)).toBe(10 * 60 * 1000);

    for (const ttl of [1, 45, 120]) {
      const cfg = CatenextConfigSchema.parse({ ...base, lease: { ttl_minutes: ttl } });
      expect(resolveLeaseMs(cfg)).toBe(ttl * 60 * 1000);
    }

    for (const bad of [
      { ttl_minutes: 0 },
      { ttl_minutes: -1 },
      { ttl_minutes: 121 },
      { ttl_minutes: 10.5 },
      { ttl_minutes: 10, extra: 1 },
    ]) {
      expect(LeaseConfigSchema.safeParse(bad).success).toBe(false);
      expect(CatenextConfigSchema.safeParse({ ...base, lease: bad }).success).toBe(false);
    }
  });

  it("accepts install false", () => {
    const cfg = CatenextConfigSchema.parse({ ...base, setup: { install: false } });
    expect(cfg.setup?.install).toBe(false);
  });

  it.each([
    ["unknown mode", { isolation: { mode: "repo" } }],
    ["missing mode", { isolation: { max_worktrees: 2 } }],
    ["max_worktrees 0", { isolation: { mode: "epic", max_worktrees: 0 } }],
    ["max_worktrees float", { isolation: { mode: "epic", max_worktrees: 1.5 } }],
    ["max_parallel 0", { isolation: { mode: "inplace", max_parallel: 0 } }],
    ["max_parallel 9", { isolation: { mode: "inplace", max_parallel: 9 } }],
    ["max_parallel float", { isolation: { mode: "inplace", max_parallel: 2.5 } }],
    ["epic_branch string", { isolation: { mode: "inplace", epic_branch: "true" } }],
    ["unknown isolation key", { isolation: { mode: "epic", extra: 1 } }],
    ["install true", { setup: { install: true } }],
    ["install string", { setup: { install: "pnpm install" } }],
    ["install empty argv", { setup: { install: [] } }],
    ["install empty entry", { setup: { install: ["pnpm", ""] } }],
    ["install newline", { setup: { install: ["pnpm", "a\nb"] } }],
    ["install option first", { setup: { install: ["--foo"] } }],
    ["install too many", { setup: { install: Array.from({ length: 65 }, () => "x") } }],
    ["install entry too long", { setup: { install: ["x".repeat(501)] } }],
    ["timeout 0", { setup: { timeout_s: 0 } }],
    ["env lowercase key", { cache: { env: { turbo: "x" } } }],
    ["env digit key", { cache: { env: { "1A": "x" } } }],
    ["env dash key", { cache: { env: { "A-B": "x" } } }],
    ["env non-string", { cache: { env: { A: 1 } } }],
    ["verify empty task", { verify: { task: [] } }],
    ["verify workers 0", { verify: { max_workers: 0 } }],
    ["cleanup bad", { cleanup: { after: "always" } }],
    ["cleanup missing", { cleanup: {} }],
  ])("rejects %s", (_label, extra) => {
    expect(CatenextConfigSchema.safeParse({ ...base, ...extra }).success).toBe(false);
  });

  it("rejects too many env keys", () => {
    const env = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`K${i}`, "v"]));
    expect(CatenextConfigSchema.safeParse({ ...base, cache: { env } }).success).toBe(false);
  });
});
