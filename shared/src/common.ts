import { z } from "zod";

/** ID entitas di Catenext (UUID). */
export const IdSchema = z.uuid();
export type Id = z.infer<typeof IdSchema>;

/** Slug huruf kecil: dipakai untuk repo_name, role, alias persona, dan nama skill. */
export const SlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/, "Harus slug huruf kecil (a-z, 0-9, '-' atau '_')");

/** Layout checkout git proyek: monorepo (satu git) vs polyrepo (clone terpisah). */
export const PROJECT_LAYOUTS = ["monorepo", "polyrepo"] as const;
export const ProjectLayoutSchema = z.enum(PROJECT_LAYOUTS);
export type ProjectLayout = z.infer<typeof ProjectLayoutSchema>;

/** Nama repo lokal sesuai `repo_name` di .catenext/config.yaml (mis. "backend", "frontend"). */
export const RepoNameSchema = SlugSchema;

/** Label sifat pekerjaan (architect, backend, ui, migration, testing, ...). */
export const RoleSchema = SlugSchema.max(32);

/** Nama panggilan persona agen (mis. "adel", "bambang"). */
export const AgentAliasSchema = SlugSchema.max(32);

export const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/** Platform IDE / CLI yang didukung untuk setup server MCP Catenext. */
export const SUPPORTED_PLATFORMS = [
  "claude-code",
  "cursor",
  "codex",
  "antigravity",
  "opencode",
  "windsurf",
  "vscode",
] as const;
export const PlatformIdSchema = z.enum(SUPPORTED_PLATFORMS);
export type PlatformId = z.infer<typeof PlatformIdSchema>;

export const DEFAULT_PLATFORMS: PlatformId[] = ["claude-code", "cursor", "codex", "antigravity"];

// --- isolation & argv primitives (shared by config.ts and init-answers.ts without cycles) ---

export const ISOLATION_MODES = ["epic", "task", "inplace"] as const;
export const IsolationModeSchema = z.enum(ISOLATION_MODES);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

/** Mode bila `isolation` tidak ada di config (upgrade-safe; init baru menulis `inplace`). */
export const LEGACY_ISOLATION_MODE: IsolationMode = "task";
export const DEFAULT_ISOLATION_MAX_WORKTREES = 2;
export const DEFAULT_ISOLATION_MAX_PARALLEL = 2;

/** Max argv entries / chars per entry for configured commands (executed with shell:false). */
export const CONFIG_ARGV_MAX_ITEMS = 64;
export const CONFIG_ARGV_ITEM_MAX_CHARS = 500;

/** Command argv array (no shell). First entry is the program; entries non-empty, no NUL/newline. */
export const ConfigArgvSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(CONFIG_ARGV_ITEM_MAX_CHARS)
      .refine((s) => !/[\0\r\n]/.test(s), { message: "argv entry must not contain NUL/newline" }),
  )
  .min(1)
  .max(CONFIG_ARGV_MAX_ITEMS)
  .refine((argv) => argv[0]?.trim() === argv[0] && !argv[0]?.startsWith("-"), {
    message: "argv[0] must be a program name/path (no surrounding whitespace, not an option)",
  });
export type ConfigArgv = z.infer<typeof ConfigArgvSchema>;

export const IsolationConfigSchema = z
  .object({
    mode: IsolationModeSchema,
    /** Max concurrent managed epic worktrees. */
    max_worktrees: z.number().int().min(1).max(32).default(DEFAULT_ISOLATION_MAX_WORKTREES),
    /** Max concurrent coding tasks with disjoint scope_files in inplace mode. */
    max_parallel: z.number().int().min(1).max(8).default(DEFAULT_ISOLATION_MAX_PARALLEL),
    /** Use a per-epic container branch in inplace mode. */
    epic_branch: z.boolean().default(true),
  })
  .strict();
export type IsolationConfig = z.infer<typeof IsolationConfigSchema>;

/**
 * Perkiraan kasar jumlah token (~4 karakter per token). Cukup untuk menjaga batas
 * payload tanpa menarik tokenizer sungguhan ke paket bersama.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}
