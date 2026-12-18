import { InitLocaleSchema } from "../init-answers.js";

/** Setup instructions stay English. lang is an optional validated chat-language hint. */
export function renderBootstrap(lang?: string): string {
  const locale = InitLocaleSchema.safeParse(lang);
  if (lang !== undefined && !locale.success) throw new Error("Invalid bootstrap language code");
  return [
    "Set up Catenext in this repo. Speak with me in my language; keep commands and keys English.",
    ...(locale.success && locale.data !== "follow_user" ? [`Speak in ${locale.data}.`] : []),
    "Never hand-edit .catenext/config.yaml or IDE MCP configs. Never read or copy secrets (.env, keys, tokens). Ask before installing anything or writing files.",
    "1. Check `node --version` (need >= 22.16), `git --version` and `catenext --version`. If Catenext is missing, ask permission before installing per README (`npm install -g catenext` or `npx -y catenext`).",
    "2. Run `catenext detect --json`. Summarize in at most 8 lines.",
    "3. Ask at most 6 short questions with recommended defaults: chat language (mine), work style (lean/balanced/thorough), platforms (detected first), personas (match stack), detected folder map + test/scoped test commands + conventions (confirm together), isolation (epic default or task).",
    "4. With permission, write .catenext/init-answers.yaml: schema_version: 1, locale, work_style, platforms, persona_seed, stack, optional isolation, commands (argv arrays), folder_map, conventions, docs_index, confirmed: true. Record env names only, not values.",
    "5. Run `catenext init --answers .catenext/init-answers.yaml --dry-run`. Show files and token estimates. Offer 1) apply / 2) change answers / 3) cancel.",
    "6. Only on my explicit 1, run the same command without --dry-run.",
    "7. Run `catenext doctor` and `catenext context verify`. Report results.",
    "8. Ask me to restart this IDE/CLI, then read CATENEXT.md.",
    "Host permissions (advisory; Catenext writes no allow rules): allow permanently repo test/build/lint argv, read-only git, read of registered workspace_roots. Ask each time for installs, migrations, one-off scripts, branch-changing git, gh pr create, writes outside WORKDIR. Deny for subagents: .catenext/**, .mcp.json, host permission configs, .env and secret .env.* globs (excluding .env.example/.sample/.template/.dist), catenext * approve *, push, merge.",
    "If a required command fails, show a secret-free error and stop; do not improvise.",
  ].join("\n");
}
