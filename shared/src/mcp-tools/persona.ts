import { z } from "zod";
import { AgentAliasSchema, IdSchema, RepoNameSchema, RoleSchema } from "../common.js";
import { PlatformIdSchema } from "../config.js";

export const PersonaFilter = {
  agent_alias: AgentAliasSchema.optional(),
  role: RoleSchema.optional(),
};

/** Repo yang dipegang persona. Kosong = boleh semua repo proyek. */
export const PersonaReposSchema = z.array(RepoNameSchema).max(10);

/** Nama model non-kosong untuk override per-platform (maks 120 karakter, aman untuk YAML frontmatter). */
export const PersonaModelNameSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,119}$/, {
    message:
      "Model name must start with an alphanumeric character and only contain A-Za-z0-9._/:@- (no whitespace, control chars, or YAML-unsafe characters).",
  });

/** Override model per-platform untuk persona (kosong/tidak ada = "inherit"). */
export const PersonaPlatformModelsSchema = z.partialRecord(
  PlatformIdSchema,
  PersonaModelNameSchema,
);

/**
 * Nama tampilan per-platform (1-40 karakter, aman untuk YAML frontmatter).
 * Alias tetap menjadi ID stabil; nama ini hanya untuk tampilan.
 */
export const PersonaDisplayNameSchema = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9 .'-]{0,38}[A-Za-z0-9.'-])?$/, {
    message:
      "Display name must be 1-40 chars of letters, digits, space, '.', '-' or an apostrophe; it must start with a letter or digit and not end with a space (no control chars or newlines).",
  });

/** Nama tampilan per-platform untuk persona (tidak ada = pakai alias). */
export const PersonaPlatformDisplayNamesSchema = z.partialRecord(
  PlatformIdSchema,
  PersonaDisplayNameSchema,
);

export const PersonaSchema = z.object({
  alias: AgentAliasSchema,
  role: RoleSchema,
  rules: z.array(z.string().min(1).max(300)).max(30),
  repos: PersonaReposSchema.default([]),
  platform_models: PersonaPlatformModelsSchema.optional(),
  platform_display_names: PersonaPlatformDisplayNamesSchema.optional(),
});
export type Persona = z.infer<typeof PersonaSchema>;

// --- list_personas / upsert_persona / remove_persona ------------------------

export const ListPersonasInput = z.object({});
export const ListPersonasOutput = z.object({
  personas: z.array(
    PersonaSchema.extend({
      /** Stable UUID for this alias within this project. */
      id: IdSchema,
      /** Persona tersimpan per proyek. */
      scope: z.literal("project"),
    }),
  ),
});

/** Agen hanya boleh membuat/mengubah persona proyek ini. */
export const UpsertPersonaInput = PersonaSchema.extend({
  /**
   * Tidak dikirim = aturan dipertahankan pada persona yang sudah ada.
   */
  rules: z.array(z.string().trim().min(1).max(300)).max(30).optional(),
  /** Tidak dikirim = repo persona yang ada dipertahankan. */
  repos: PersonaReposSchema.optional(),
  /**
   * Tidak dikirim = override model per-platform yang ada dipertahankan.
   * Nilai "inherit" atau "" menghapus override untuk platform tersebut.
   */
  platform_models: z
    .partialRecord(PlatformIdSchema, z.union([z.literal(""), PersonaModelNameSchema]))
    .optional(),
  /**
   * Tidak dikirim = nama tampilan yang ada dipertahankan.
   * Nilai "" menghapus nama tampilan untuk platform tersebut.
   */
  platform_display_names: z
    .partialRecord(PlatformIdSchema, z.union([z.literal(""), PersonaDisplayNameSchema]))
    .optional(),
});
export const UpsertPersonaOutput = z.object({
  persona: PersonaSchema,
  created: z.boolean(),
});

export const RemovePersonaInput = z.object({ alias: AgentAliasSchema });
export const RemovePersonaOutput = z.object({
  alias: AgentAliasSchema,
  removed: z.literal(true),
});
