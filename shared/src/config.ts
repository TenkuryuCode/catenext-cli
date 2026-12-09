import { z } from "zod";
import {
  AgentAliasSchema,
  CONFIG_ARGV_ITEM_MAX_CHARS,
  CONFIG_ARGV_MAX_ITEMS,
  type ConfigArgv,
  ConfigArgvSchema,
  DEFAULT_ISOLATION_MAX_PARALLEL,
  DEFAULT_ISOLATION_MAX_WORKTREES,
  DEFAULT_PLATFORMS,
  IdSchema,
  ISOLATION_MODES,
  type IsolationConfig,
  IsolationConfigSchema,
  type IsolationMode,
  IsolationModeSchema,
  LEGACY_ISOLATION_MODE,
  type PlatformId,
  PlatformIdSchema,
  ProjectLayoutSchema,
  RepoNameSchema,
  RoleSchema,
  SUPPORTED_PLATFORMS,
} from "./common.js";
import { ProjectContextSchema } from "./project-context.js";

/** Versi skema .catenext/config.yaml yang dipahami versi paket ini. */
export const CONFIG_SCHEMA_VERSION = 2;

export {
  CONFIG_ARGV_ITEM_MAX_CHARS,
  CONFIG_ARGV_MAX_ITEMS,
  type ConfigArgv,
  ConfigArgvSchema,
  DEFAULT_ISOLATION_MAX_PARALLEL,
  DEFAULT_ISOLATION_MAX_WORKTREES,
  DEFAULT_PLATFORMS,
  ISOLATION_MODES,
  type IsolationConfig,
  IsolationConfigSchema,
  type IsolationMode,
  IsolationModeSchema,
  LEGACY_ISOLATION_MODE,
  type PlatformId,
  PlatformIdSchema,
  SUPPORTED_PLATFORMS,
};

export const EMBEDDING_PROVIDERS = ["ollama", "gemini", "openai"] as const;
export const EmbeddingProviderSchema = z.enum(EMBEDDING_PROVIDERS);
export type EmbeddingProvider = z.infer<typeof EmbeddingProviderSchema>;

const UrlCtor = (
  globalThis as unknown as {
    URL?: new (input: string) => { protocol: string; username: string; password: string };
  }
).URL;

/** Validate that an embedding endpoint URL uses http/https without embedded credentials. */
export function isValidEmbeddingEndpoint(raw: string): boolean {
  if (!/^https?:\/\//i.test(raw)) return false;
  if (UrlCtor) {
    try {
      const url = new UrlCtor(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      if (url.username || url.password) return false;
      return true;
    } catch {
      return false;
    }
  }
  return !/^https?:\/\/[^/?#]*@/i.test(raw);
}

export const EmbeddingsConfigSchema = z
  .object({
    provider: EmbeddingProviderSchema,
    model: z.string().min(1).max(120).optional(),
    dimensions: z.number().int().positive().max(16384).optional(),
    endpoint: z
      .string()
      .min(1)
      .max(500)
      .refine(isValidEmbeddingEndpoint, {
        message: "endpoint must be an http/https URL without embedded credentials",
      })
      .optional(),
  })
  .strict();

export type EmbeddingsConfig = z.infer<typeof EmbeddingsConfigSchema>;

export const RetentionConfigSchema = z
  .object({
    keep_recent_done_epics: z.number().int().min(0).max(1000).optional(),
    auto_archive_done: z.boolean().optional(),
  })
  .strict();

export type RetentionConfig = z.infer<typeof RetentionConfigSchema>;

export const APPROVAL_MODES = ["terminal", "chat"] as const;
export const ApprovalModeSchema = z.enum(APPROVAL_MODES);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const ApprovalConfigSchema = z
  .object({
    mode: ApprovalModeSchema.default("terminal"),
  })
  .strict();

export type ApprovalConfig = z.infer<typeof ApprovalConfigSchema>;

// --- isolation / setup / cache / verify / cleanup (adr-isolation-per-epic) ---

export const DEFAULT_SETUP_TIMEOUT_S = 900;
export const DEFAULT_VERIFY_MAX_WORKERS = 2;

export const SetupConfigSchema = z
  .object({
    /** `auto` = detect by lockfile; `false` = never install; argv = custom install command. */
    install: z.union([z.literal("auto"), z.literal(false), ConfigArgvSchema]).default("auto"),
    timeout_s: z.number().int().min(1).max(86_400).default(DEFAULT_SETUP_TIMEOUT_S),
  })
  .strict();
export type SetupConfig = z.infer<typeof SetupConfigSchema>;

export const CONFIG_ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
export const CONFIG_ENV_MAX_KEYS = 32;

export const CacheConfigSchema = z
  .object({
    /** Shared build-cache env (e.g. TURBO_CACHE_DIR). Values are paths/flags, never secrets. */
    env: z
      .record(
        z.string().min(1).max(100).regex(CONFIG_ENV_KEY_PATTERN, {
          message: "env key must match ^[A-Z_][A-Z0-9_]*$",
        }),
        z
          .string()
          .max(1000)
          .refine((s) => !/[\0\r\n]/.test(s), {
            message: "env value must not contain NUL/newline",
          }),
      )
      .refine((rec) => Object.keys(rec).length <= CONFIG_ENV_MAX_KEYS, {
        message: `cache.env allows at most ${CONFIG_ENV_MAX_KEYS} keys`,
      })
      .default({}),
  })
  .strict();
export type CacheConfig = z.infer<typeof CacheConfigSchema>;

export const VerifyConfigSchema = z
  .object({
    /** Per-task verify argv (overrides task verify_command when set by service flow). */
    task: ConfigArgvSchema.optional(),
    /** Verify argv run on the integration branch before cleanup. */
    integrate: ConfigArgvSchema.optional(),
    /** Exported as CATENEXT_VERIFY_MAX_WORKERS. */
    max_workers: z.number().int().min(1).max(64).default(DEFAULT_VERIFY_MAX_WORKERS),
  })
  .strict();
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;

export const CLEANUP_AFTER_MODES = ["integrate", "ask", "never"] as const;
export const CleanupAfterSchema = z.enum(CLEANUP_AFTER_MODES);
export type CleanupAfter = z.infer<typeof CleanupAfterSchema>;

export const CleanupConfigSchema = z
  .object({
    after: CleanupAfterSchema,
  })
  .strict();
export type CleanupConfig = z.infer<typeof CleanupConfigSchema>;

export const DEFAULT_LEASE_TTL_MINUTES = 10;

export const LeaseConfigSchema = z
  .object({
    ttl_minutes: z.number().int().min(1).max(120).default(DEFAULT_LEASE_TTL_MINUTES),
  })
  .strict();

export type LeaseConfig = z.infer<typeof LeaseConfigSchema>;

export const MCP_PROFILES = ["minimal", "standard", "full", "code-intel"] as const;
export const McpProfileSchema = z.enum(MCP_PROFILES);
export type McpProfile = z.infer<typeof McpProfileSchema>;
export const DEFAULT_MCP_PROFILE: McpProfile = "standard";

export const MCP_ROOT_STRATEGIES = ["fixed", "client_roots", "auto"] as const;
export const McpRootStrategySchema = z.enum(MCP_ROOT_STRATEGIES);
export type McpRootStrategy = z.infer<typeof McpRootStrategySchema>;
export const DEFAULT_MCP_ROOT_STRATEGY: McpRootStrategy = "auto";

export const MCP_COMPACT_MODES = ["auto", "always", "off"] as const;
export const McpCompactModeSchema = z.enum(MCP_COMPACT_MODES);
export type McpCompactMode = z.infer<typeof McpCompactModeSchema>;
export const DEFAULT_MCP_COMPACT_MODE: McpCompactMode = "auto";

export const MCP_MODULE_NAMES = [
  "graph",
  "docs",
  "review",
  "worktree",
  "personas",
  "skills",
] as const;
export type McpModuleName = (typeof MCP_MODULE_NAMES)[number];

export const McpModulesConfigSchema = z
  .object({
    graph: z.boolean().optional(),
    docs: z.boolean().optional(),
    review: z.boolean().optional(),
    worktree: z.boolean().optional(),
    personas: z.boolean().optional(),
    skills: z.boolean().optional(),
  })
  .strict();

export type McpModulesConfig = z.infer<typeof McpModulesConfigSchema>;

const McpToolFilterNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, { message: "tool name must be lowercase snake_case" });

export const McpConfigSchema = z
  .object({
    profile: McpProfileSchema.optional(),
    root_strategy: McpRootStrategySchema.optional(),
    modules: McpModulesConfigSchema.optional(),
    include_tools: z.array(McpToolFilterNameSchema).max(64).optional(),
    exclude_tools: z.array(McpToolFilterNameSchema).max(64).optional(),
    compact: McpCompactModeSchema.optional(),
  })
  .strict();

export type McpConfig = z.infer<typeof McpConfigSchema>;

/**
 * Isi .catenext/config.yaml. File ini milik manusia: tidak ada tool MCP yang boleh
 * menulisnya. State orkestrator disimpan secara lokal di .catenext/catenext.sqlite.
 */
export const CatenextConfigSchema = z.object({
  schema_version: z.number().int().positive(),
  project_id: IdSchema,
  project_name: z.string().min(1).max(120).optional(),
  repo_name: RepoNameSchema,
  layout: ProjectLayoutSchema.default("polyrepo"),
  stack: z.array(z.string().min(1).max(40)).max(20).default([]),
  platforms: z.array(PlatformIdSchema).optional(),
  /** Path SQLite state bersama (opsional, untuk proyek multi-repo lintas folder). */
  state_file: z.string().min(1).max(300).optional(),
  embeddings: EmbeddingsConfigSchema.optional(),
  retention: RetentionConfigSchema.optional(),
  approval: ApprovalConfigSchema.optional(),
  /** Absent ⇒ legacy per-task worktrees (`task`). */
  isolation: IsolationConfigSchema.optional(),
  lease: LeaseConfigSchema.optional(),
  /** Optional confirmed repo facts. Absence keeps stack-only consumers compatible. */
  project_context: z.lazy(() => ProjectContextSchema).optional(),
  setup: SetupConfigSchema.optional(),
  cache: CacheConfigSchema.optional(),
  verify: VerifyConfigSchema.optional(),
  cleanup: CleanupConfigSchema.optional(),
  /** Optional MCP server profile, root strategy, module toggles, and tool filters. */
  mcp: McpConfigSchema.optional(),
  overrides: z
    .object({
      default_agent_alias: AgentAliasSchema.optional(),
      default_role: RoleSchema.optional(),
      extra_rules: z.array(z.string().min(1).max(300)).max(20).optional(),
      max_scope_files: z.number().int().min(1).max(20).nullable().optional(),
    })
    .optional(),
});

export type CatenextConfig = z.infer<typeof CatenextConfigSchema>;

/** Effective isolation mode: absent config ⇒ legacy `task` (upgrade-safe). */
export function resolveIsolationMode(config: Pick<CatenextConfig, "isolation">): IsolationMode {
  return config.isolation?.mode ?? LEGACY_ISOLATION_MODE;
}

/** Effective max parallel coding tasks for inplace isolation (default: 2). */
export function resolveMaxParallel(config: Pick<CatenextConfig, "isolation">): number {
  return config.isolation?.max_parallel ?? DEFAULT_ISOLATION_MAX_PARALLEL;
}

/** Whether inplace isolation uses a per-epic container branch (default: true). */
export function resolveInplaceEpicBranch(config: Pick<CatenextConfig, "isolation">): boolean {
  return config.isolation?.epic_branch ?? true;
}

/** Effective lease TTL in milliseconds (default: 10 minutes). */
export function resolveLeaseMs(config: Pick<CatenextConfig, "lease">): number {
  return (config.lease?.ttl_minutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60 * 1000;
}

/** Effective MCP profile (default: `standard`). */
export function resolveMcpProfile(config: Pick<CatenextConfig, "mcp">): McpProfile {
  return config.mcp?.profile ?? DEFAULT_MCP_PROFILE;
}

/** Effective MCP root resolution strategy (default: `auto`). */
export function resolveMcpRootStrategy(config: Pick<CatenextConfig, "mcp">): McpRootStrategy {
  return config.mcp?.root_strategy ?? DEFAULT_MCP_ROOT_STRATEGY;
}

/** Effective MCP tools/list compact pagination mode (default: `auto`). */
export function resolveMcpCompactMode(config: Pick<CatenextConfig, "mcp">): McpCompactMode {
  return config.mcp?.compact ?? DEFAULT_MCP_COMPACT_MODE;
}

export type ConfigCompatibility =
  | { ok: true }
  | { ok: false; reason: "too_new" | "too_old"; message: string };

/** Cek ringan saat init/boot agar CLI lama tidak salah membaca config baru. */
export function checkConfigCompatibility(
  schemaVersion: number,
  supported: number = CONFIG_SCHEMA_VERSION,
): ConfigCompatibility {
  if (schemaVersion > supported) {
    return {
      ok: false,
      reason: "too_new",
      message: `Config memakai schema_version ${schemaVersion}, CLI ini hanya mendukung ${supported}. Perbarui CLI Catenext ke versi terbaru.`,
    };
  }
  if (schemaVersion < supported) {
    return {
      ok: false,
      reason: "too_old",
      message: `Config memakai schema_version ${schemaVersion}. Jalankan \`catenext sync --fix\` untuk memperbaruinya ke ${supported}.`,
    };
  }
  return { ok: true };
}
