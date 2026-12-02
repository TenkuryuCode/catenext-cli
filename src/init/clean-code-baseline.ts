import type { ProjectTarget } from "./answers.js";
import { ensureSecurityGitignore } from "./gitignore.js";
import type { ResolvedTargetStack } from "./interview-setup.js";

export type BaselineLanguage = "typescript" | "php" | "dart";
export type BaselinePackageManager = "pnpm" | "composer" | "flutter";

export interface StackLayerSpec {
  target: ProjectTarget;
  stackId: string;
  label: string;
  language: BaselineLanguage;
  packageManager: BaselinePackageManager;
  layers: readonly string[];
  directories: readonly string[];
  testStructure: string;
  lintCommand: string;
  formatCommand: string;
  typecheckCommand: string;
  testCommand: string;
  buildCommand: string;
  manifestLintCommand?: string;
  e2eCommand?: string;
  rules: readonly string[];
}

export interface BaselineFileSpec {
  path: string;
  content: string;
  description: string;
}

export interface BaselineScaffoldDraftTask {
  title: string;
  status: "DRAFT";
  requires_human_approval: true;
  target: ProjectTarget | "repo";
  stack?: string;
  role: "backend" | "frontend" | "dx";
  scope_files: readonly string[];
  verify_command: string;
  prompt_instruction: string;
  files: readonly BaselineFileSpec[];
}

export interface BuildBaselineScaffoldInput {
  choices: readonly Pick<ResolvedTargetStack, "target" | "stack" | "optionId">[];
  layout?: "monorepo" | "polyrepo";
  folderMap?: Partial<Record<ProjectTarget, string>>;
  existingGitignore?: string | null;
}

export interface BaselineScaffoldPlan {
  specs: StackLayerSpec[];
  draft_tasks: BaselineScaffoldDraftTask[];
  layer_rules_markdown: string;
  ci_workflow: string;
}

const TS_COMMANDS = {
  language: "typescript" as const,
  packageManager: "pnpm" as const,
  lintCommand: "pnpm run lint",
  formatCommand: "pnpm run format:check",
  typecheckCommand: "pnpm run typecheck",
  testCommand: "pnpm run test",
  buildCommand: "pnpm run build",
};

const WEB_COMMANDS = {
  ...TS_COMMANDS,
  e2eCommand: "pnpm run test:e2e",
};

const EXTENSION_COMMANDS = {
  ...TS_COMMANDS,
  manifestLintCommand: "node scripts/lint-manifest.mjs",
  e2eCommand: "pnpm run test:e2e",
};

const STACK_SPECS: Readonly<Record<string, StackLayerSpec>> = {
  "vite-react": {
    target: "web",
    stackId: "vite-react",
    label: "Vite + React",
    ...WEB_COMMANDS,
    layers: ["pages/routes", "hooks/features", "services/api-client", "types/schemas"],
    directories: ["src/pages", "src/hooks", "src/services", "src/types", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts(x) + tests/integration/**/*.test.ts(x)",
    rules: [
      "Pages/components stay presentational; never call fetch/HTTP directly inside JSX components.",
      "Route side effects and state orchestration through `src/hooks/` into `src/services/`.",
      "Keep shared DTOs and validation schemas in `src/types/`.",
    ],
  },
  nextjs: {
    target: "web",
    stackId: "nextjs",
    label: "Next.js (React)",
    ...WEB_COMMANDS,
    layers: ["app (routes/pages)", "features/hooks", "services/api-client", "types/schemas"],
    directories: ["src/app", "src/features", "src/services", "src/types", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts(x) + tests/integration/**/*.test.ts(x)",
    rules: [
      "Keep `src/app/` route handlers and Server/Client Components thin; delegate domain logic to `src/features/` and `src/services/`.",
      "Never import server-only secrets or DB clients into Client Components.",
      "Validate route inputs and API responses with shared schemas in `src/types/`.",
    ],
  },
  "vite-vue": {
    target: "web",
    stackId: "vite-vue",
    label: "Vite + Vue",
    ...WEB_COMMANDS,
    layers: ["pages/views", "composables", "services/api-client", "types/schemas"],
    directories: ["src/pages", "src/composables", "src/services", "src/types", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts + tests/integration/**/*.test.ts",
    rules: [
      "Pages/views delegate reactive state and side effects to `src/composables/use*.ts`.",
      "Composables call typed clients in `src/services/`; components never issue raw HTTP calls.",
      "Keep API contracts and schemas in `src/types/`.",
    ],
  },
  nuxt: {
    target: "web",
    stackId: "nuxt",
    label: "Nuxt (Vue)",
    ...WEB_COMMANDS,
    layers: ["pages", "composables", "services/api-client", "types/schemas"],
    directories: ["pages", "composables", "services", "server/api", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts + tests/integration/**/*.test.ts",
    rules: [
      "Pages stay thin and call `composables/` for state and `services/` for external/API access.",
      "Server routes in `server/api/` validate inputs before calling domain services.",
      "Keep shared types in `types/` or shared workspace packages.",
    ],
  },
  sveltekit: {
    target: "web",
    stackId: "sveltekit",
    label: "SvelteKit",
    ...WEB_COMMANDS,
    layers: ["routes (+page/+server)", "lib/features", "lib/services/api-client", "lib/types"],
    directories: [
      "src/routes",
      "src/lib/features",
      "src/lib/services",
      "src/lib/types",
      "tests/unit",
    ],
    testStructure: "tests/unit/**/*.test.ts + tests/integration/**/*.test.ts",
    rules: [
      "Route components and `+page.server.ts` stay thin; isolate business logic in `src/lib/features/`.",
      "Encapsulate HTTP/API calls in `src/lib/services/`.",
      "Keep server-only modules under `$lib/server/`.",
    ],
  },
  astro: {
    target: "web",
    stackId: "astro",
    label: "Astro",
    ...WEB_COMMANDS,
    layers: ["pages", "components (islands)", "lib/services", "lib/types"],
    directories: ["src/pages", "src/components", "src/lib/services", "src/lib/types", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts",
    rules: [
      "Keep `.astro` pages and interactive islands focused on rendering.",
      "Isolate content queries and API clients in `src/lib/services/`.",
      "Keep shared domain types in `src/lib/types/`.",
    ],
  },
  nestjs: {
    target: "api",
    stackId: "nestjs",
    label: "NestJS (Node/TypeScript)",
    ...TS_COMMANDS,
    layers: ["Controller", "Service", "Repository", "Domain/DTO"],
    directories: ["src/controllers", "src/services", "src/repositories", "src/dto", "test"],
    testStructure: "test/unit/**/*.spec.ts + test/integration/**/*.e2e-spec.ts",
    rules: [
      "Controllers only validate DTOs, handle HTTP status/mapping, and call Services.",
      "Services own business rules and transactions; never inject DB clients directly into Controllers.",
      "Repositories encapsulate ORM/SQL persistence and return domain entities or typed records.",
    ],
  },
  hono: {
    target: "api",
    stackId: "hono",
    label: "Hono (TypeScript Edge/Node)",
    ...TS_COMMANDS,
    layers: ["Router/Controller", "Service", "Repository", "Schema/DTO"],
    directories: ["src/routes", "src/services", "src/repositories", "src/schemas", "tests"],
    testStructure: "tests/unit/**/*.test.ts + tests/integration/**/*.test.ts",
    rules: [
      "Route handlers parse/validate request schemas and format HTTP responses only.",
      "Services contain pure business rules independent of Hono `Context`.",
      "Repositories isolate database/KV/storage queries.",
    ],
  },
  laravel: {
    target: "api",
    stackId: "laravel",
    label: "Laravel (PHP)",
    language: "php",
    packageManager: "composer",
    layers: ["Controller (FormRequest)", "Service/Action", "Repository/Model", "Resource"],
    directories: [
      "app/Http/Controllers",
      "app/Http/Requests",
      "app/Services",
      "app/Models",
      "tests/Unit",
      "tests/Feature",
    ],
    testStructure: "tests/Unit/**/*Test.php + tests/Feature/**/*Test.php",
    lintCommand: "composer run lint",
    formatCommand: "composer run format:check",
    typecheckCommand: "composer run typecheck",
    testCommand: "composer run test",
    buildCommand: "composer run build",
    rules: [
      "Controllers validate via `FormRequest`, delegate to `app/Services/`, and return API `Resource`s.",
      "Keep business logic out of Controllers and Eloquent Models; use dedicated Services/Actions.",
      "Isolate complex database queries in Repositories or dedicated query classes.",
    ],
  },
  wxt: {
    target: "extension",
    stackId: "wxt",
    label: "WXT",
    ...EXTENSION_COMMANDS,
    layers: [
      "entrypoints (popup/content/background)",
      "messaging/hooks",
      "services/storage",
      "types/schemas",
    ],
    directories: ["entrypoints", "hooks", "services", "types", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts",
    rules: [
      "Entrypoints (`popup`, `options`, `content`, `background`) never access raw `browser.storage` or external APIs directly.",
      "Route cross-context communication through typed messaging helpers and `services/`.",
      "Validate messages and storage payloads with schemas in `types/`.",
    ],
  },
  plasmo: {
    target: "extension",
    stackId: "plasmo",
    label: "Plasmo",
    ...EXTENSION_COMMANDS,
    layers: ["popup/options/contents/background", "hooks", "services/storage", "types"],
    directories: ["src/popup", "src/contents", "src/background", "src/services", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts",
    rules: [
      "UI popups and content scripts delegate state to hooks and persistence/API calls to `src/services/`.",
      "Keep background message handlers thin and type-safe.",
    ],
  },
  "vite-crxjs": {
    target: "extension",
    stackId: "vite-crxjs",
    label: "Vite + CRXJS",
    ...EXTENSION_COMMANDS,
    layers: ["entrypoints (popup/content/background)", "hooks", "services/storage", "types"],
    directories: ["src/popup", "src/content", "src/background", "src/services", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts",
    rules: [
      "Keep popup/content UI decoupled from `chrome.*` APIs via `src/services/` adapters.",
      "Share typed message contracts in `src/types/`.",
    ],
  },
  expo: {
    target: "apk",
    stackId: "expo",
    label: "Expo (React Native)",
    ...TS_COMMANDS,
    layers: ["screens/app", "hooks/viewmodels", "services/api-client & storage", "types/schemas"],
    directories: ["src/app", "src/hooks", "src/services", "src/types", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts(x) + tests/integration/**/*.test.ts(x)",
    rules: [
      "Screens render UI only; hooks/viewmodels coordinate state and navigation.",
      "Services encapsulate API calls, offline storage, and native Expo module wrappers.",
      "Never store signing keystores or API secrets in source or `app.json`.",
    ],
  },
  capacitor: {
    target: "apk",
    stackId: "capacitor",
    label: "Capacitor",
    ...TS_COMMANDS,
    layers: ["pages", "composables/hooks", "services/native-bridge & api-client", "types"],
    directories: ["src/pages", "src/hooks", "src/services", "src/types", "tests/unit"],
    testStructure: "tests/unit/**/*.test.ts",
    rules: [
      "Isolate Capacitor native plugins behind `src/services/native-bridge/` so web and APK builds share UI cleanly.",
      "Keep signing keystores (`*.keystore`, `*.jks`, `keystore.properties`) out of git.",
    ],
  },
  flutter: {
    target: "apk",
    stackId: "flutter",
    label: "Flutter",
    language: "dart",
    packageManager: "flutter",
    layers: [
      "presentation (pages/widgets)",
      "application (controller/bloc)",
      "domain (usecases/entities)",
      "data (repositories/datasources)",
    ],
    directories: [
      "lib/presentation",
      "lib/application",
      "lib/domain",
      "lib/data",
      "test/unit",
      "test/widget",
    ],
    testStructure: "test/unit/**/*_test.dart + test/widget/**/*_test.dart",
    lintCommand: "flutter analyze",
    formatCommand: "dart format --output=none --set-exit-if-changed .",
    typecheckCommand: "flutter analyze",
    testCommand: "flutter test",
    buildCommand: "flutter build apk --debug",
    rules: [
      "Widgets/pages never call HTTP clients or local DB directly; invoke application controllers/blocs.",
      "Keep domain entities and usecases free of Flutter UI and data-source dependencies.",
      "Data repositories implement domain interfaces and isolate network/storage details.",
    ],
  },
};

const TARGET_FALLBACKS: Readonly<Record<ProjectTarget, Omit<StackLayerSpec, "stackId" | "label">>> =
  {
    web: {
      target: "web",
      ...WEB_COMMANDS,
      layers: ["pages/views", "hooks/composables", "services/api-client", "types/schemas"],
      directories: ["src/pages", "src/hooks", "src/services", "src/types", "tests/unit"],
      testStructure: "tests/unit/**/*.test.ts",
      rules: [
        "Pages/components stay presentational and delegate state/effects to hooks or composables.",
        "Encapsulate all HTTP/API calls in `src/services/` with typed DTOs in `src/types/`.",
      ],
    },
    api: {
      target: "api",
      ...TS_COMMANDS,
      layers: ["Controller/Router", "Service", "Repository", "Schema/DTO"],
      directories: ["src/controllers", "src/services", "src/repositories", "src/schemas", "tests"],
      testStructure: "tests/unit/**/*.test.ts + tests/integration/**/*.test.ts",
      rules: [
        "Controllers/routers only validate input schemas and map HTTP responses.",
        "Services hold business logic; Repositories encapsulate database/persistence access.",
      ],
    },
    extension: {
      target: "extension",
      ...EXTENSION_COMMANDS,
      layers: ["entrypoints", "hooks/messaging", "services/storage", "types/schemas"],
      directories: ["src/entrypoints", "src/hooks", "src/services", "src/types", "tests/unit"],
      testStructure: "tests/unit/**/*.test.ts",
      rules: [
        "Entrypoints never access browser storage or external APIs directly; route through `src/services/`.",
        "Keep cross-context messages typed and validated in `src/types/`.",
      ],
    },
    apk: {
      target: "apk",
      ...TS_COMMANDS,
      layers: ["screens", "hooks/controllers", "services/api-client & native-bridge", "types"],
      directories: ["src/screens", "src/hooks", "src/services", "src/types", "tests/unit"],
      testStructure: "tests/unit/**/*.test.ts",
      rules: [
        "Screens render UI only; delegate state to hooks/controllers and device/network access to `src/services/`.",
        "Never commit keystores, certificates, or signing credentials.",
      ],
    },
  };

/** Resolve clean-code layering spec for a chosen stack (built-in or custom). */
export function resolveStackLayerSpec(
  choice: Pick<ResolvedTargetStack, "target" | "stack" | "optionId">,
): StackLayerSpec {
  const key = (choice.optionId ?? choice.stack).trim().toLowerCase();
  const known = STACK_SPECS[key];
  if (known && known.target === choice.target) {
    return known;
  }
  const fallback = TARGET_FALLBACKS[choice.target];
  return {
    ...fallback,
    stackId: key || choice.target,
    label: choice.stack,
  };
}

/** List all built-in stack specs (useful for matrix verification and docs). */
export function listBuiltinStackSpecs(): readonly StackLayerSpec[] {
  return Object.values(STACK_SPECS);
}

/** Generate `.env.example` with safe local placeholders for the selected targets. */
export function renderEnvExample(specs: readonly StackLayerSpec[]): string {
  const targets = new Set(specs.map((s) => s.target));
  const lines: string[] = [
    "# Copy to .env for local development. Never commit real secrets.",
    "APP_ENV=development",
    "LOG_LEVEL=info",
  ];
  if (targets.has("api")) {
    lines.push(
      "",
      "# API server",
      "PORT=3000",
      "DATABASE_URL=postgres://postgres:postgres@localhost:5432/app_dev",
      "JWT_SECRET=change-me-in-local-env-only",
    );
  }
  if (targets.has("web")) {
    lines.push("", "# Web client", "PUBLIC_API_BASE_URL=http://localhost:3000");
  }
  if (targets.has("extension")) {
    lines.push("", "# Browser extension", "EXTENSION_API_BASE_URL=http://localhost:3000");
  }
  if (targets.has("apk")) {
    lines.push(
      "",
      "# Mobile APK",
      "MOBILE_API_BASE_URL=http://10.0.2.2:3000",
      "# ANDROID_KEYSTORE_PATH=local-only/release.keystore",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Generate `.gitleaks.toml` secret-scanning baseline config. */
export function renderGitleaksConfig(): string {
  return [
    'title = "Catenext baseline gitleaks config"',
    "",
    "[extend]",
    "useDefault = true",
    "",
    "[allowlist]",
    'description = "Allow safe example env and test fixture placeholders"',
    "paths = [",
    "  '''^\\.env\\.example$''',",
    "  '''^tests?/.*fixture.*''',",
    "]",
    "",
  ].join("\n");
}

/** Generate `.githooks/pre-commit` script for secret scan, lint, and typecheck. */
export function renderPreCommitHook(specs: readonly StackLayerSpec[]): string {
  const checks = new Set<string>();
  for (const spec of specs) {
    checks.add(spec.lintCommand);
    if (spec.typecheckCommand !== spec.lintCommand) {
      checks.add(spec.typecheckCommand);
    }
  }
  return [
    "#!/usr/bin/env sh",
    "set -eu",
    "",
    "if command -v gitleaks >/dev/null 2>&1; then",
    "  gitleaks protect --staged --redact",
    "fi",
    "",
    ...Array.from(checks),
    "",
  ].join("\n");
}

/** Generate `.githooks/commit-msg` hook enforcing conventional commits. */
export function renderCommitMsgHook(): string {
  return [
    "#!/usr/bin/env sh",
    "set -eu",
    "",
    'MSG_FILE="$1"',
    'HEADER=$(head -n 1 "$MSG_FILE")',
    'if ! printf "%s" "$HEADER" | grep -Eq "^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\\([a-z0-9._-]+\\))?!?: .+"; then',
    '  echo "Error: commit message must follow Conventional Commits (e.g. feat(api): add health endpoint)" >&2',
    "  exit 1",
    "fi",
    "",
  ].join("\n");
}

/** Generate `commitlint.config.mjs` for `@commitlint/config-conventional`. */
export function renderCommitlintConfig(): string {
  return ["export default {", '  extends: ["@commitlint/config-conventional"],', "};", ""].join(
    "\n",
  );
}

/** Generate `CHANGELOG.md` baseline following Keep a Changelog + Conventional Commits. */
export function renderChangelogTemplate(): string {
  return [
    "# Changelog",
    "",
    "All notable changes to this project will be documented in this file.",
    "Commits follow [Conventional Commits](https://www.conventionalcommits.org/).",
    "",
    "## [Unreleased]",
    "",
    "### Added",
    "- Initial clean-code baseline and CI checks.",
    "",
  ].join("\n");
}

/** Generate strict `biome.json` baseline for TypeScript stacks. */
export function renderBiomeConfig(): string {
  return `${JSON.stringify(
    {
      $schema: "https://biomejs.dev/schemas/1.9.4/schema.json",
      organizeImports: { enabled: true },
      linter: {
        enabled: true,
        rules: { recommended: true },
      },
      formatter: {
        enabled: true,
        indentStyle: "space",
        indentWidth: 2,
      },
    },
    null,
    2,
  )}\n`;
}

/** Generate strict `tsconfig.json` baseline for TypeScript stacks. */
export function renderTsConfigStrict(): string {
  return `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noUncheckedIndexedAccess: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["src", "tests"],
    },
    null,
    2,
  )}\n`;
}

/** Generate `phpstan.neon` baseline for Laravel/PHP stacks. */
export function renderPhpStanConfig(): string {
  return ["parameters:", "  level: 8", "  paths:", "    - app", "    - tests", ""].join("\n");
}

/** Generate `analysis_options.yaml` baseline for Flutter/Dart stacks. */
export function renderFlutterAnalysisOptions(): string {
  return [
    "include: package:flutter_lints/flutter.yaml",
    "",
    "analyzer:",
    "  language:",
    "    strict-casts: true",
    "    strict-inference: true",
    "    strict-raw-types: true",
    "",
  ].join("\n");
}

/** Generate flat `eslint.config.mjs` baseline for web, extension, or JS/TS APK stacks. */
export function renderEslintConfig(target: "web" | "extension" | "apk"): string {
  const extraGlobals =
    target === "extension" ? '      globals: { chrome: "readonly", browser: "readonly" },\n' : "";
  return [
    'import js from "@eslint/js";',
    'import tseslint from "typescript-eslint";',
    "",
    "export default tseslint.config(",
    "  {",
    '    ignores: ["dist/**", ".next/**", ".output/**", "build/**", "playwright-report/**", "test-results/**", "android/**"],',
    "  },",
    "  js.configs.recommended,",
    "  ...tseslint.configs.recommended,",
    "  {",
    ...(extraGlobals ? [`    languageOptions: {\n${extraGlobals}    },`] : []),
    "    rules: {",
    '      "no-console": ["warn", { allow: ["warn", "error"] }],',
    '      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],',
    "    },",
    "  },",
    ");",
    "",
  ].join("\n");
}

/** Generate `vitest.config.ts` baseline for TypeScript unit & integration tests. */
export function renderVitestConfig(environment: "jsdom" | "node" = "node"): string {
  return [
    'import { defineConfig } from "vitest/config";',
    "",
    "export default defineConfig({",
    "  test: {",
    `    environment: "${environment}",`,
    '    include: ["tests/unit/**/*.test.{ts,tsx}", "tests/integration/**/*.test.{ts,tsx}"],',
    "    passWithNoTests: false,",
    "  },",
    "});",
    "",
  ].join("\n");
}

/** Generate `playwright.config.ts` for web smoke e2e tests. */
export function renderPlaywrightWebConfig(stackId: string): string {
  const startCmd =
    stackId === "nextjs" || stackId === "nuxt" || stackId === "sveltekit"
      ? "pnpm run start"
      : "pnpm run preview -- --port 4173";
  return [
    'import { defineConfig } from "@playwright/test";',
    "",
    "export default defineConfig({",
    '  testDir: "./tests/e2e",',
    "  retries: process.env.CI ? 2 : 0,",
    "  use: {",
    '    baseURL: process.env.BASE_URL ?? "http://127.0.0.1:4173",',
    '    trace: "on-first-retry",',
    "  },",
    "  webServer: {",
    `    command: "${startCmd}",`,
    '    url: process.env.BASE_URL ?? "http://127.0.0.1:4173",',
    "    reuseExistingServer: !process.env.CI,",
    "  },",
    "});",
    "",
  ].join("\n");
}

/** Generate `tests/e2e/smoke.spec.ts` verifying page load without uncaught errors. */
export function renderWebSmokeSpec(): string {
  return [
    'import { expect, test } from "@playwright/test";',
    "",
    'test("web app renders without uncaught errors", async ({ page }) => {',
    "  const pageErrors: Error[] = [];",
    '  page.on("pageerror", (error) => pageErrors.push(error));',
    "",
    '  await page.goto("/");',
    '  await expect(page.locator("body")).toBeVisible();',
    "  expect(pageErrors).toEqual([]);",
    "});",
    "",
  ].join("\n");
}

/** Generate minimal-permission MV3 `public/manifest.json` for browser extensions. */
export function renderExtensionManifest(spec: Pick<StackLayerSpec, "label" | "stackId">): string {
  return `${JSON.stringify(
    {
      manifest_version: 3,
      name: `${spec.label} Extension`,
      version: "0.1.0",
      description: `Minimal-permission MV3 extension (${spec.stackId})`,
      permissions: ["storage"],
      host_permissions: [],
      action: {
        default_title: spec.label,
      },
      background: {
        service_worker: "background.js",
        type: "module",
      },
      content_security_policy: {
        extension_pages: "script-src 'self'; object-src 'self'",
      },
    },
    null,
    2,
  )}\n`;
}

/** Generate `scripts/lint-manifest.mjs` enforcing MV3, minimal permissions, and strict CSP. */
export function renderExtensionManifestLintScript(): string {
  return [
    'import { existsSync, readFileSync } from "node:fs";',
    'import { resolve } from "node:path";',
    "",
    "const DISALLOWED_PERMISSIONS = new Set([",
    '  "<all_urls>",',
    '  "*://*/*",',
    '  "http://*/*",',
    '  "https://*/*",',
    '  "debugger",',
    '  "proxy",',
    '  "webRequestBlocking",',
    '  "cookies",',
    '  "history",',
    '  "management",',
    '  "nativeMessaging",',
    "]);",
    "const WILDCARD_HOST_RE = /^(?:<all_urls>|(?:\\*|https?):\\/\\/\\*(?:\\/|$))/i;",
    "",
    "const candidates = [",
    "  process.argv[2],",
    '  "public/manifest.json",',
    '  "manifest.json",',
    '  "dist/manifest.json",',
    '  ".output/chrome-mv3/manifest.json",',
    "].filter(Boolean);",
    "",
    "const target = candidates.find((p) => existsSync(resolve(p)));",
    "if (!target) {",
    '  console.error("Error: MV3 manifest.json not found.");',
    "  process.exit(1);",
    "}",
    "",
    'const manifest = JSON.parse(readFileSync(resolve(target), "utf8"));',
    "const errors = [];",
    "if (manifest.manifest_version !== 3) errors.push(`manifest_version must be 3 (got ${manifest.manifest_version})`);",
    'if (typeof manifest.name !== "string" || !manifest.name.trim()) errors.push("name is required");',
    'if (typeof manifest.version !== "string" || !manifest.version.trim()) errors.push("version is required");',
    "",
    "const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];",
    "for (const perm of permissions) {",
    "  if (DISALLOWED_PERMISSIONS.has(perm)) {",
    "    errors.push(`Disallowed broad/sensitive permission: ${perm}`);",
    "  }",
    "}",
    "",
    "const hostPermissions = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];",
    "for (const host of hostPermissions) {",
    "  if (WILDCARD_HOST_RE.test(String(host))) {",
    "    errors.push(`Overly broad host_permission: ${host}`);",
    "  }",
    "}",
    "",
    'const csp = String(manifest.content_security_policy?.extension_pages ?? "");',
    "if (/unsafe-eval|http:\\/\\//i.test(csp)) {",
    '  errors.push("Unsafe CSP directive in content_security_policy.extension_pages");',
    "}",
    "",
    "if (errors.length > 0) {",
    "  for (const err of errors) console.error(`Manifest lint error: ${err}`);",
    "  process.exit(1);",
    "}",
    "",
    "console.log(`Manifest lint passed: ${target}`);",
    "",
  ].join("\n");
}

/** Generate `tests/unit/manifest-permissions.test.ts` validating MV3 and minimal permissions. */
export function renderExtensionManifestUnitTest(): string {
  return [
    'import { readFileSync } from "node:fs";',
    'import { resolve } from "node:path";',
    'import { describe, expect, it } from "vitest";',
    "",
    'describe("extension MV3 manifest & minimal permissions", () => {',
    '  it("enforces manifest_version 3 and minimal permissions without wildcards", () => {',
    '    const raw = readFileSync(resolve("public/manifest.json"), "utf8");',
    "    const manifest = JSON.parse(raw) as {",
    "      manifest_version: number;",
    "      permissions?: string[];",
    "      host_permissions?: string[];",
    "      content_security_policy?: { extension_pages?: string };",
    "    };",
    "",
    "    expect(manifest.manifest_version).toBe(3);",
    '    expect(manifest.permissions ?? []).not.toContain("<all_urls>");',
    "    expect(manifest.host_permissions ?? []).toEqual([]);",
    '    expect(manifest.content_security_policy?.extension_pages ?? "").not.toMatch(/unsafe-eval/i);',
    "  });",
    "});",
    "",
  ].join("\n");
}

/** Generate `playwright.config.ts` for Chromium extension-loaded e2e tests. */
export function renderExtensionPlaywrightConfig(): string {
  return [
    'import { defineConfig } from "@playwright/test";',
    "",
    "export default defineConfig({",
    '  testDir: "./tests/e2e",',
    "  workers: 1,",
    "  retries: process.env.CI ? 2 : 0,",
    "});",
    "",
  ].join("\n");
}

/** Generate `tests/e2e/extension.spec.ts` loading the built extension in Chromium. */
export function renderExtensionE2eSpec(stackId: string): string {
  const defaultDist =
    stackId === "wxt"
      ? ".output/chrome-mv3"
      : stackId === "plasmo"
        ? "build/chrome-mv3-prod"
        : "dist";
  return [
    'import { resolve } from "node:path";',
    'import { chromium, expect, test } from "@playwright/test";',
    "",
    'test("loads built MV3 extension and registers service worker", async () => {',
    `  const extensionPath = resolve(process.env.EXTENSION_DIST ?? "${defaultDist}");`,
    '  const context = await chromium.launchPersistentContext("", {',
    '    channel: "chromium",',
    "    args: [",
    '      "--headless=new",',
    "      `--disable-extensions-except=${extensionPath}`,",
    "      `--load-extension=${extensionPath}`,",
    "    ],",
    "  });",
    "",
    "  try {",
    "    let [worker] = context.serviceWorkers();",
    "    if (!worker) {",
    '      worker = await context.waitForEvent("serviceworker");',
    "    }",
    '    const extensionId = worker.url().split("/")[2] ?? "";',
    "    expect(extensionId.length).toBeGreaterThan(0);",
    "  } finally {",
    "    await context.close();",
    "  }",
    "});",
    "",
  ].join("\n");
}

/** Generate safe `eas.json` for Expo APK builds without hardcoded credentials. */
export function renderApkEasConfig(): string {
  return `${JSON.stringify(
    {
      cli: { version: ">= 12.0.0" },
      build: {
        development: {
          developmentClient: true,
          distribution: "internal",
          android: { buildType: "apk" },
        },
        preview: {
          distribution: "internal",
          android: { buildType: "apk" },
        },
        production: {
          android: { buildType: "app-bundle" },
        },
      },
    },
    null,
    2,
  )}\n`;
}

/** Generate safe `capacitor.config.ts` for Capacitor APK builds without secrets. */
export function renderCapacitorConfig(): string {
  return [
    'import type { CapacitorConfig } from "@capacitor/cli";',
    "",
    "const config: CapacitorConfig = {",
    '  appId: "com.example.app",',
    '  appName: "App",',
    '  webDir: "dist",',
    "};",
    "",
    "export default config;",
    "",
  ].join("\n");
}

/** Generate local-only keystore properties example (real keystores must come from CI secrets). */
export function renderAndroidKeystoreExample(kind: "gradle" | "flutter"): string {
  if (kind === "flutter") {
    return [
      "# Copy to android/key.properties for local signing only. NEVER commit key.properties or *.keystore.",
      "# In CI, keystore and passwords are injected strictly from GitHub Actions secrets.",
      "storePassword=change-me-local-only",
      "keyPassword=change-me-local-only",
      "keyAlias=upload",
      "storeFile=local-only/upload-keystore.jks",
      "",
    ].join("\n");
  }
  return [
    "# Local-only Android signing template. NEVER commit *.keystore, *.jks, or real passwords.",
    "# In CI, inject ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD via secrets.",
    "ANDROID_KEYSTORE_PATH=local-only/release.keystore",
    "ANDROID_KEYSTORE_PASSWORD=change-me-local-only",
    "ANDROID_KEY_ALIAS=release",
    "ANDROID_KEY_PASSWORD=change-me-local-only",
    "",
  ].join("\n");
}

function targetSetupSteps(spec: StackLayerSpec): string[] {
  const androidSdkSteps =
    spec.target === "apk"
      ? [
          "      - uses: actions/setup-java@v4",
          "        with:",
          "          distribution: 'temurin'",
          "          java-version: '17'",
          "      - uses: android-actions/setup-android@v3",
        ]
      : [];

  if (spec.language === "php") {
    return [
      "      - uses: shivammathur/setup-php@v2",
      "        with:",
      "          php-version: '8.3'",
      "      - run: composer install --no-interaction --prefer-dist",
    ];
  }
  if (spec.language === "dart") {
    return [
      ...androidSdkSteps,
      "      - uses: subosito/flutter-action@v2",
      "        with:",
      "          channel: stable",
      "      - run: flutter pub get",
    ];
  }
  return [
    ...androidSdkSteps,
    "      - uses: pnpm/action-setup@v4",
    "      - uses: actions/setup-node@v4",
    "        with:",
    "          node-version: '22'",
    "          cache: 'pnpm'",
    "      - run: pnpm install --frozen-lockfile",
  ];
}

function targetExtraCiSteps(spec: StackLayerSpec): string[] {
  if (spec.target === "web") {
    return [
      "      - run: pnpm exec playwright install --with-deps chromium",
      `      - run: ${spec.e2eCommand ?? "pnpm run test:e2e"}`,
    ];
  }
  if (spec.target === "extension") {
    return [
      "      - run: pnpm exec playwright install --with-deps chromium",
      `      - run: ${spec.e2eCommand ?? "pnpm run test:e2e"}`,
    ];
  }
  if (spec.target === "apk") {
    const debugBuildSteps =
      spec.stackId === "expo"
        ? [
            "      - run: npx expo prebuild --platform android --non-interactive",
            "      - run: cd android && ./gradlew assembleDebug",
          ]
        : spec.stackId === "capacitor"
          ? [
              "      - run: npx cap sync android",
              "      - run: cd android && ./gradlew assembleDebug",
            ]
          : spec.language === "dart"
            ? []
            : ["      - run: echo 'Run target debug APK build'"];

    return [
      ...debugBuildSteps,
      "      - name: Decode Android keystore from CI secret (if configured)",
      `        if: ${"$"}{{ secrets.ANDROID_KEYSTORE_BASE64 != '' }}`,
      "        env:",
      `          ANDROID_KEYSTORE_BASE64: ${"$"}{{ secrets.ANDROID_KEYSTORE_BASE64 }}`,
      `          ANDROID_KEYSTORE_PASSWORD: ${"$"}{{ secrets.ANDROID_KEYSTORE_PASSWORD }}`,
      `          ANDROID_KEY_ALIAS: ${"$"}{{ secrets.ANDROID_KEY_ALIAS }}`,
      `          ANDROID_KEY_PASSWORD: ${"$"}{{ secrets.ANDROID_KEY_PASSWORD }}`,
      "        run: |",
      "          mkdir -p android",
      "          printf '%s' \"$ANDROID_KEYSTORE_BASE64\" | base64 --decode > android/ci-release.keystore",
      "      - name: Clean up decoded keystore",
      "        if: always()",
      "        run: rm -f android/ci-release.keystore",
      "      - uses: actions/upload-artifact@v4",
      "        with:",
      `          name: ${spec.stackId}-debug-apk`,
      '          path: "**/*.apk"',
      "          if-no-files-found: warn",
    ];
  }
  return [];
}

/** Generate `.github/workflows/ci.yml` with gitleaks secret scan and per-target lint/typecheck/test/build. */
export function renderCiWorkflow(
  specs: readonly StackLayerSpec[],
  options: {
    layout?: "monorepo" | "polyrepo";
    folderMap?: Partial<Record<ProjectTarget, string>>;
  } = {},
): string {
  const lines: string[] = [
    "name: CI",
    "",
    "on:",
    "  push:",
    "    branches: [main]",
    "  pull_request:",
    "",
    "jobs:",
    "  secret-scan:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "        with:",
    "          fetch-depth: 0",
    "      - uses: gitleaks/gitleaks-action@v2",
    "        env:",
    `          GITHUB_TOKEN: ${"$"}{{ secrets.GITHUB_TOKEN }}`,
  ];

  for (const spec of specs) {
    const jobId = `verify-${spec.target}-${spec.stackId.replace(/[^a-z0-9-]/gi, "-")}`;
    const workdir = options.folderMap?.[spec.target];
    lines.push(
      "",
      `  ${jobId}:`,
      `    name: "${spec.target} (${spec.label})"`,
      "    runs-on: ubuntu-latest",
      ...(workdir && options.layout === "monorepo"
        ? ["    defaults:", "      run:", `        working-directory: ${workdir}`]
        : []),
      "    steps:",
      "      - uses: actions/checkout@v4",
      ...targetSetupSteps(spec),
      ...(spec.manifestLintCommand ? [`      - run: ${spec.manifestLintCommand}`] : []),
      `      - run: ${spec.lintCommand}`,
      ...(spec.typecheckCommand !== spec.lintCommand
        ? [`      - run: ${spec.typecheckCommand}`]
        : []),
      `      - run: ${spec.testCommand}`,
      `      - run: ${spec.buildCommand}`,
      ...targetExtraCiSteps(spec),
    );
  }

  return `${lines.join("\n")}\n`;
}

/** Render architectural layering and clean-code rules markdown for CLAUDE.md and AGENTS.md. */
export function renderLayerRulesMarkdown(specs: readonly StackLayerSpec[]): string {
  const sections: string[] = [
    "## Clean Code & Layering Rules",
    "",
    "- Follow strict unidirectional layer boundaries; never skip layers or leak persistence/transport details into UI/controllers.",
    "- Never commit `.env`, private keys (`*.pem`, `*.key`), or mobile keystores (`*.keystore`, `*.jks`); keep `.env.example` updated with safe placeholders.",
    "- Use Conventional Commits (`feat`, `fix`, `docs`, `refactor`, `test`, `ci`, `chore`) and update `CHANGELOG.md`.",
  ];

  for (const spec of specs) {
    sections.push(
      "",
      `### ${spec.target} · ${spec.label}`,
      `- **Layers:** ${spec.layers.join(" -> ")}`,
      `- **Directories:** ${spec.directories.map((d) => `\`${d}\``).join(", ")}`,
      `- **Tests:** \`${spec.testStructure}\``,
      `- **Verify:** \`${spec.lintCommand}\` · \`${spec.typecheckCommand}\` · \`${spec.testCommand}\` · \`${spec.buildCommand}\``,
      ...spec.rules.map((rule) => `- ${rule}`),
    );
  }

  return sections.join("\n");
}

/** Upsert a marker-delimited block into a markdown file while preserving EOL and surrounding text. */
export function upsertMarkedSection(
  source: string | null,
  startMarker: string,
  endMarker: string,
  block: string,
  defaultHeading: string,
): string {
  if (source === null || source.trim() === "") return `${defaultHeading}\n\n${block}\n`;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const normalized = eol === "\n" ? block : block.replace(/\n/g, eol);
  const blockRe = new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`);
  if (blockRe.test(source)) return source.replace(blockRe, () => normalized);
  const sep = source.endsWith(`${eol}${eol}`) ? "" : source.endsWith(eol) ? eol : `${eol}${eol}`;
  return `${source}${sep}${normalized}${eol}`;
}

/** Remove a marker-delimited block from a markdown file; returns null if only the default heading remains. */
export function removeMarkedSection(
  source: string,
  startMarker: string,
  endMarker: string,
  defaultHeading: string,
): string | null {
  const blockRe = new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`);
  if (!blockRe.test(source)) return source;
  const out = source.replace(new RegExp(`(\\r?\\n)*${blockRe.source}(\\r?\\n)?`), "\n");
  const rest = out.trim();
  if (rest === "" || rest === defaultHeading) return null;
  return `${out.replace(/\s+$/, "")}\n`;
}

function targetPrefix(
  target: ProjectTarget,
  layout?: "monorepo" | "polyrepo",
  folderMap?: Partial<Record<ProjectTarget, string>>,
): string {
  const mapped = layout === "monorepo" ? folderMap?.[target] : undefined;
  if (mapped) {
    return `${mapped.replace(/\/+$/, "")}/`;
  }
  return specsPathPrefix(target, layout);
}

function specsPathPrefix(target: ProjectTarget, layout?: "monorepo" | "polyrepo"): string {
  if (layout === "monorepo") {
    return target === "api" ? "apps/api/" : `apps/${target}/`;
  }
  return "";
}

function buildTargetFiles(spec: StackLayerSpec, prefix: string): BaselineFileSpec[] {
  const files: BaselineFileSpec[] = [];
  if (spec.language === "typescript") {
    files.push(
      {
        path: `${prefix}biome.json`,
        content: renderBiomeConfig(),
        description: `Lint & format baseline for ${spec.target} (${spec.label})`,
      },
      {
        path: `${prefix}tsconfig.json`,
        content: renderTsConfigStrict(),
        description: `Strict TypeScript config for ${spec.target} (${spec.label})`,
      },
      {
        path: `${prefix}tests/unit/baseline.test.ts`,
        content: [
          'import { describe, expect, it } from "vitest";',
          "",
          `describe("${spec.target} (${spec.stackId}) baseline", () => {`,
          '  it("keeps layer boundaries documented", () => {',
          `    expect(${JSON.stringify(spec.layers)}).toHaveLength(${spec.layers.length});`,
          "  });",
          "});",
          "",
        ].join("\n"),
        description: `Unit test baseline for ${spec.target}`,
      },
    );
    if (spec.target === "web") {
      files.push(
        {
          path: `${prefix}eslint.config.mjs`,
          content: renderEslintConfig("web"),
          description: `ESLint flat config for ${spec.target} (${spec.label})`,
        },
        {
          path: `${prefix}vitest.config.ts`,
          content: renderVitestConfig("jsdom"),
          description: `Vitest config for ${spec.target} (${spec.label})`,
        },
        {
          path: `${prefix}playwright.config.ts`,
          content: renderPlaywrightWebConfig(spec.stackId),
          description: `Playwright smoke test config for ${spec.target}`,
        },
        {
          path: `${prefix}tests/e2e/smoke.spec.ts`,
          content: renderWebSmokeSpec(),
          description: `Playwright smoke e2e test for ${spec.target}`,
        },
      );
    } else if (spec.target === "extension") {
      files.push(
        {
          path: `${prefix}eslint.config.mjs`,
          content: renderEslintConfig("extension"),
          description: `ESLint flat config for ${spec.target} (${spec.label})`,
        },
        {
          path: `${prefix}vitest.config.ts`,
          content: renderVitestConfig("node"),
          description: `Vitest config for ${spec.target} (${spec.label})`,
        },
        {
          path: `${prefix}public/manifest.json`,
          content: renderExtensionManifest(spec),
          description: "Minimal-permission MV3 manifest template",
        },
        {
          path: `${prefix}scripts/lint-manifest.mjs`,
          content: renderExtensionManifestLintScript(),
          description: "MV3 manifest & minimal-permission linter",
        },
        {
          path: `${prefix}tests/unit/manifest-permissions.test.ts`,
          content: renderExtensionManifestUnitTest(),
          description: "Vitest MV3 manifest & permission check",
        },
        {
          path: `${prefix}playwright.config.ts`,
          content: renderExtensionPlaywrightConfig(),
          description: "Playwright config for extension-loaded e2e",
        },
        {
          path: `${prefix}tests/e2e/extension.spec.ts`,
          content: renderExtensionE2eSpec(spec.stackId),
          description: "Playwright e2e loading built MV3 extension",
        },
      );
    } else if (spec.target === "apk") {
      files.push(
        {
          path: `${prefix}eslint.config.mjs`,
          content: renderEslintConfig("apk"),
          description: `ESLint flat config for ${spec.target} (${spec.label})`,
        },
        {
          path: `${prefix}vitest.config.ts`,
          content: renderVitestConfig("node"),
          description: `Vitest config for ${spec.target} (${spec.label})`,
        },
        {
          path: `${prefix}android/keystore.properties.example`,
          content: renderAndroidKeystoreExample("gradle"),
          description: "Local-only Android keystore template (CI uses secrets)",
        },
      );
      if (spec.stackId === "expo") {
        files.push({
          path: `${prefix}eas.json`,
          content: renderApkEasConfig(),
          description: "Expo EAS build profiles without hardcoded secrets",
        });
      } else if (spec.stackId === "capacitor") {
        files.push({
          path: `${prefix}capacitor.config.ts`,
          content: renderCapacitorConfig(),
          description: "Capacitor Android app config template",
        });
      }
    }
  } else if (spec.language === "php") {
    files.push(
      {
        path: `${prefix}phpstan.neon`,
        content: renderPhpStanConfig(),
        description: "PHPStan level-8 static analysis baseline",
      },
      {
        path: `${prefix}tests/Unit/BaselineArchitectureTest.php`,
        content: [
          "<?php",
          "",
          "declare(strict_types=1);",
          "",
          "use PHPUnit\\Framework\\TestCase;",
          "",
          "final class BaselineArchitectureTest extends TestCase",
          "{",
          "    public function test_baseline_passes(): void",
          "    {",
          "        $this->assertTrue(true);",
          "    }",
          "}",
          "",
        ].join("\n"),
        description: "PHPUnit baseline test",
      },
    );
  } else {
    files.push(
      {
        path: `${prefix}analysis_options.yaml`,
        content: renderFlutterAnalysisOptions(),
        description: "Flutter strict analyzer & lint baseline",
      },
      {
        path: `${prefix}test/unit/baseline_test.dart`,
        content: [
          "import 'package:flutter_test/flutter_test.dart';",
          "",
          "void main() {",
          "  test('baseline passes', () {",
          "    expect(true, isTrue);",
          "  });",
          "}",
          "",
        ].join("\n"),
        description: "Flutter unit test baseline",
      },
      {
        path: `${prefix}android/key.properties.example`,
        content: renderAndroidKeystoreExample("flutter"),
        description: "Local-only Flutter Android signing template (CI uses secrets)",
      },
    );
  }
  return files;
}

/**
 * Build a clean-code scaffold plan where every scaffold unit is emitted as a
 * `DRAFT` task requiring explicit human approval before any file is written.
 */
export function buildBaselineScaffoldPlan(input: BuildBaselineScaffoldInput): BaselineScaffoldPlan {
  if (input.choices.length === 0) {
    throw new Error("Minimal satu target stack harus dipilih untuk membuat baseline.");
  }

  const specs = input.choices.map((choice) => resolveStackLayerSpec(choice));
  const ciWorkflow = renderCiWorkflow(specs, {
    layout: input.layout,
    folderMap: input.folderMap,
  });
  const layerRulesMarkdown = renderLayerRulesMarkdown(specs);

  const repoFiles: BaselineFileSpec[] = [
    {
      path: ".gitignore",
      content: ensureSecurityGitignore(input.existingGitignore ?? null),
      description: "Ignore .env, private keys, certificates, and mobile keystores",
    },
    {
      path: ".env.example",
      content: renderEnvExample(specs),
      description: "Safe environment variable template",
    },
    {
      path: ".gitleaks.toml",
      content: renderGitleaksConfig(),
      description: "Secret scanning configuration",
    },
    {
      path: ".githooks/pre-commit",
      content: renderPreCommitHook(specs),
      description: "Pre-commit secret scan, lint, and typecheck hook",
    },
    {
      path: ".githooks/commit-msg",
      content: renderCommitMsgHook(),
      description: "Conventional commit message hook",
    },
    {
      path: "commitlint.config.mjs",
      content: renderCommitlintConfig(),
      description: "Conventional commitlint configuration",
    },
    {
      path: "CHANGELOG.md",
      content: renderChangelogTemplate(),
      description: "Changelog baseline",
    },
    {
      path: ".github/workflows/ci.yml",
      content: ciWorkflow,
      description: "CI pipeline with gitleaks, lint, typecheck, test, and build",
    },
  ];

  const repoDraft: BaselineScaffoldDraftTask = {
    title: "Scaffold repo clean-code, security, and CI baseline",
    status: "DRAFT",
    requires_human_approval: true,
    target: "repo",
    role: "dx",
    scope_files: repoFiles.map((f) => f.path),
    verify_command: "gitleaks detect --no-git && git check-ignore .env",
    prompt_instruction:
      "Apply repo-wide security (.gitignore, .env.example, .gitleaks.toml), pre-commit/commit-msg hooks, commitlint, CHANGELOG.md, and CI workflow after human approval.",
    files: repoFiles,
  };

  const targetDrafts: BaselineScaffoldDraftTask[] = specs.map((spec) => {
    const prefix = targetPrefix(spec.target, input.layout, input.folderMap);
    const files = buildTargetFiles(spec, prefix);
    return {
      title: `Scaffold clean-code baseline: ${spec.target} (${spec.label})`,
      status: "DRAFT",
      requires_human_approval: true,
      target: spec.target,
      stack: spec.stackId,
      role: spec.target === "api" ? "backend" : "frontend",
      scope_files: files.map((f) => f.path),
      verify_command: [
        spec.manifestLintCommand,
        spec.lintCommand,
        spec.typecheckCommand !== spec.lintCommand ? spec.typecheckCommand : undefined,
        spec.testCommand,
        spec.buildCommand,
        spec.e2eCommand,
      ]
        .filter((cmd): cmd is string => Boolean(cmd))
        .join(" && "),
      prompt_instruction: [
        `Scaffold ${spec.target} (${spec.label}) clean-code baseline after human approval.`,
        `Layers: ${spec.layers.join(" -> ")}.`,
        `Directories: ${spec.directories.join(", ")}.`,
        `Test structure: ${spec.testStructure}.`,
      ].join(" "),
      files,
    };
  });

  return {
    specs,
    draft_tasks: [repoDraft, ...targetDrafts],
    layer_rules_markdown: layerRulesMarkdown,
    ci_workflow: ciWorkflow,
  };
}
