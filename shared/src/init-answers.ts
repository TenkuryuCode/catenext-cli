import { z } from "zod";
import {
  AgentAliasSchema,
  ConfigArgvSchema,
  IsolationConfigSchema,
  PlatformIdSchema,
  SUPPORTED_PLATFORMS,
} from "./common.js";

export const INIT_ANSWERS_SCHEMA_VERSION = 2;
export const INIT_ANSWERS_PATH = ".catenext/init-answers.yaml";
export const PROJECT_CONTEXT_SECRET = "project_context_secret";

// Best-effort rejection, not a secret scanner. Never put secret values in init answers.
// Match assignments even for short values; plain env names and env references are OK.
const secretName = String.raw`[\w.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization|accountkey)[\w.-]*`;
const assignment = new RegExp(String.raw`\b${secretName}["']?\s*[:=]\s*["']?([^\s"',;]+)`, "gi");
const envReference =
  /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|%[A-Za-z_][A-Za-z0-9_]*%)$/;
const secretPatterns = [
  /-----BEGIN [\w -]*PRIVATE KEY/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@?#]*:[^\s/@?#]+@/i,
  /\b(?:ctnx_[\w-]{8,}|(?:gh[pousr]_|github_pat_|npm_|hf_|glpat-|pypi-|sk-)[\w-]{20,})/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[\w-]{20,}/,
  /\b(?:xox[abposr]-[\w-]{10,}|xapp-\d-[\w-]{10,}|[sr]k_(?:live|test)_[\w-]{10,})/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\bsig=[A-Za-z0-9%+/_=-]{16,}/i,
];

function excludesRecognizableSecrets(text: string): boolean {
  return (
    !secretPatterns.some((pattern) => pattern.test(text)) &&
    !Array.from(text.matchAll(assignment)).some(([, value]) => !envReference.test(value ?? ""))
  );
}

export const ProjectContextTextSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((text) => text.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text), {
    message: "expected non-blank single-line text without control characters",
  })
  .refine(excludesRecognizableSecrets, { message: PROJECT_CONTEXT_SECRET });

const credentialPath =
  /(?:^|\/)(?:\.env[^/]*|[^/]+\.(?:pem|key|p12|pfx)|id_[^/]*|\.?(?:netrc|npmrc|pypirc|git-credentials)|credentials(?:\.[^/]*)?|secrets\.(?:json|ya?ml|toml))(?:\/|$)/i;
const repoPath = ProjectContextTextSchema.refine(
  (path) => path.trim() === path && !/^[~/!]|[:\\]|\.\./.test(path),
  {
    message: "expected a repo-relative POSIX path without ..",
  },
).refine((path) => !credentialPath.test(path), { message: PROJECT_CONTEXT_SECRET });
const folderGlob = repoPath.refine((path) => !/[{}()]/.test(path), {
  message: "use a repo-relative glob without alternation or extglob",
});
const docPath = repoPath.refine((path) => !/[*?[\]{}]/.test(path), {
  message: "expected a document path, not a glob",
});

const secretFlag = new RegExp(`^--?${secretName}$`, "i");
// config.ts references ProjectContextSchema lazily to reuse these config validators.
const argv = z
  .lazy(() => ConfigArgvSchema)
  .pipe(z.array(ProjectContextTextSchema))
  .refine(
    (entries) => {
      if (!excludesRecognizableSecrets(entries.join(" "))) return false;
      if (
        entries.some((entry) =>
          credentialPath.test(
            entry
              .replace(/^[^=]+=|["']/g, "")
              .replace(/^@/, "")
              .replace(/\\/g, "/"),
          ),
        )
      )
        return false;
      return !entries.some((entry, index) => {
        const value = entries[index + 1];
        return secretFlag.test(entry) && value !== undefined && !envReference.test(value);
      });
    },
    { message: PROJECT_CONTEXT_SECRET },
  );

export const WorkStyleSchema = z.enum(["lean", "balanced", "thorough"]);
export type WorkStyle = z.infer<typeof WorkStyleSchema>;
export const PersonaSeedSchema = z.enum(["matched", "all", "minimal", "none"]);
export type PersonaSeed = z.infer<typeof PersonaSeedSchema>;
export const InitLocaleSchema = z
  .string()
  .regex(/^(?:follow_user|[a-z]{2,8}(?:-[a-z0-9]{1,8})*)$/i)
  .pipe(ProjectContextTextSchema);

const commands = z.strictObject({
  install: argv.optional(),
  build: argv.optional(),
  test: argv.optional(),
  test_scoped: argv.optional(),
  lint: argv.optional(),
});

export const InitAnswersSchema = z.strictObject({
  schema_version: z.union([z.literal(1), z.literal(INIT_ANSWERS_SCHEMA_VERSION)]),
  locale: InitLocaleSchema,
  work_style: WorkStyleSchema,
  platforms: z.lazy(() =>
    z
      .array(PlatformIdSchema)
      .min(1)
      .max(SUPPORTED_PLATFORMS.length)
      .refine((ids) => new Set(ids).size === ids.length, { message: "platforms must be unique" }),
  ),
  persona_seed: PersonaSeedSchema,
  stack: z.array(ProjectContextTextSchema).max(20),
  isolation: z.lazy(() => IsolationConfigSchema).optional(),
  commands,
  folder_map: z
    .array(
      z.strictObject({
        glob: folderGlob,
        persona: AgentAliasSchema.pipe(ProjectContextTextSchema),
      }),
    )
    .max(24),
  conventions: z.strictObject({
    commit: z.enum(["conventional", "free"]),
    branch_prefix: ProjectContextTextSchema.optional(),
  }),
  docs_index: z.array(z.strictObject({ path: docPath, title: ProjectContextTextSchema })).max(12),
  confirmed: z.boolean(),
});
export type InitAnswers = z.infer<typeof InitAnswersSchema>;
