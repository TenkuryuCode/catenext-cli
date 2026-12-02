import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_LAYER_RULES_END,
  CLAUDE_LAYER_RULES_START,
  removeClaudeLayerRules,
  upsertClaudeLayerRules,
} from "./claude-rules.js";
import {
  buildBaselineScaffoldPlan,
  listBuiltinStackSpecs,
  renderChangelogTemplate,
  renderCiWorkflow,
  renderCommitlintConfig,
  renderCommitMsgHook,
  renderEnvExample,
  renderGitleaksConfig,
  renderPreCommitHook,
  resolveStackLayerSpec,
} from "./clean-code-baseline.js";
import { ensureGitignore, ensureSecurityGitignore, SECURITY_IGNORE_PATTERNS } from "./gitignore.js";

describe("clean-code-baseline", () => {
  it("covers all 4 targets and 15 built-in stacks with non-empty layers and commands", () => {
    const specs = listBuiltinStackSpecs();
    expect(specs).toHaveLength(15);
    const targets = new Set(specs.map((s) => s.target));
    expect(targets).toEqual(new Set(["web", "api", "extension", "apk"]));

    for (const spec of specs) {
      expect(spec.layers.length).toBeGreaterThanOrEqual(3);
      expect(spec.directories.length).toBeGreaterThanOrEqual(4);
      expect(spec.lintCommand.length).toBeGreaterThan(0);
      expect(spec.typecheckCommand.length).toBeGreaterThan(0);
      expect(spec.testCommand.length).toBeGreaterThan(0);
      expect(spec.buildCommand.length).toBeGreaterThan(0);
      expect(spec.rules.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("falls back cleanly to target-level layer rules for custom stacks", () => {
    const customApi = resolveStackLayerSpec({
      target: "api",
      stack: "Go (Gin)",
    });
    expect(customApi.target).toBe("api");
    expect(customApi.label).toBe("Go (Gin)");
    expect(customApi.layers).toEqual(["Controller/Router", "Service", "Repository", "Schema/DTO"]);

    const customWeb = resolveStackLayerSpec({
      target: "web",
      stack: "Remix",
    });
    expect(customWeb.target).toBe("web");
    expect(customWeb.layers).toContain("hooks/composables");
  });

  it("adds security gitignore patterns idempotently and preserves CRLF", () => {
    const once = ensureSecurityGitignore("node_modules/\r\n");
    for (const pattern of SECURITY_IGNORE_PATTERNS) {
      expect(once).toContain(pattern);
    }
    expect(once).toContain("\r\n");
    expect(ensureSecurityGitignore(once)).toBe(once);

    const combined = ensureGitignore("node_modules/\n", { claudeCode: true, security: true });
    expect(combined).toContain(".catenext/state.json");
    expect(combined).toContain(".claude/settings.local.json");
    expect(combined).toContain("*.keystore");
    expect(combined).toContain("!.env.example");
    expect(ensureGitignore(combined, { claudeCode: true, security: true })).toBe(combined);
  });

  it("generates safe .env.example, gitleaks, pre-commit, commitlint, and changelog templates", () => {
    const specs = [
      resolveStackLayerSpec({ target: "api", stack: "NestJS", optionId: "nestjs" }),
      resolveStackLayerSpec({ target: "web", stack: "Vite + Vue", optionId: "vite-vue" }),
      resolveStackLayerSpec({ target: "apk", stack: "Expo", optionId: "expo" }),
    ];

    const envExample = renderEnvExample(specs);
    expect(envExample).toContain("DATABASE_URL=");
    expect(envExample).toContain("PUBLIC_API_BASE_URL=");
    expect(envExample).toContain("MOBILE_API_BASE_URL=");
    expect(envExample).toContain("change-me-in-local-env-only");

    const gitleaks = renderGitleaksConfig();
    expect(gitleaks).toContain("useDefault = true");
    expect(gitleaks).toContain(".env");

    const preCommit = renderPreCommitHook(specs);
    expect(preCommit).toContain("gitleaks protect --staged --redact");
    expect(preCommit).toContain("pnpm run lint");
    expect(preCommit).toContain("pnpm run typecheck");

    const commitMsg = renderCommitMsgHook();
    expect(commitMsg).toContain("Conventional Commits");

    expect(renderCommitlintConfig()).toContain("@commitlint/config-conventional");
    expect(renderChangelogTemplate()).toContain("## [Unreleased]");
  });

  it("generates CI workflow with gitleaks and lint+typecheck+test+build for every target", () => {
    const specs = [
      resolveStackLayerSpec({ target: "web", stack: "Next.js", optionId: "nextjs" }),
      resolveStackLayerSpec({ target: "api", stack: "Laravel", optionId: "laravel" }),
      resolveStackLayerSpec({ target: "extension", stack: "WXT", optionId: "wxt" }),
      resolveStackLayerSpec({ target: "apk", stack: "Flutter", optionId: "flutter" }),
    ];

    const ci = renderCiWorkflow(specs, {
      layout: "monorepo",
      folderMap: {
        web: "apps/web",
        api: "apps/api",
        extension: "apps/extension",
        apk: "apps/apk",
      },
    });

    expect(ci).toContain("gitleaks/gitleaks-action@v2");
    expect(ci).toContain("working-directory: apps/web");
    expect(ci).toContain("working-directory: apps/api");
    expect(ci).toContain("working-directory: apps/extension");
    expect(ci).toContain("working-directory: apps/apk");
    expect(ci).toContain("composer run lint");
    expect(ci).toContain("composer run test");
    expect(ci).toContain("flutter analyze");
    expect(ci).toContain("flutter test");
    expect(ci).toContain("flutter build apk --debug");
  });

  it("emits every scaffold unit as a DRAFT task requiring human approval", () => {
    expect(() => buildBaselineScaffoldPlan({ choices: [] })).toThrow(/Minimal satu target/);

    const plan = buildBaselineScaffoldPlan({
      choices: [
        { target: "api", stack: "NestJS", optionId: "nestjs" },
        { target: "web", stack: "Vite + Vue", optionId: "vite-vue" },
      ],
      layout: "monorepo",
      folderMap: { api: "apps/api", web: "apps/web" },
    });

    expect(plan.draft_tasks).toHaveLength(3);
    for (const draft of plan.draft_tasks) {
      expect(draft.status).toBe("DRAFT");
      expect(draft.requires_human_approval).toBe(true);
      expect(draft.scope_files.length).toBeGreaterThan(0);
      expect(draft.verify_command.length).toBeGreaterThan(0);
    }

    const repoTask = plan.draft_tasks[0];
    expect(repoTask?.role).toBe("dx");
    expect(repoTask?.scope_files).toContain(".gitignore");
    expect(repoTask?.scope_files).toContain(".env.example");
    expect(repoTask?.scope_files).toContain(".gitleaks.toml");
    expect(repoTask?.scope_files).toContain(".github/workflows/ci.yml");

    const apiTask = plan.draft_tasks[1];
    expect(apiTask?.role).toBe("backend");
    expect(apiTask?.scope_files).toContain("apps/api/biome.json");
    expect(apiTask?.scope_files).toContain("apps/api/tsconfig.json");
    expect(apiTask?.scope_files).toContain("apps/api/tests/unit/baseline.test.ts");

    const webTask = plan.draft_tasks[2];
    expect(webTask?.role).toBe("frontend");
    expect(webTask?.scope_files).toContain("apps/web/biome.json");
  });

  it("upserts and removes layer rules in CLAUDE.md idempotently", () => {
    const specs = [
      resolveStackLayerSpec({ target: "api", stack: "Hono", optionId: "hono" }),
      resolveStackLayerSpec({ target: "web", stack: "Vite + Vue", optionId: "vite-vue" }),
    ];

    const initial = "# Claude\n\n@CATENEXT.md\n";
    const once = upsertClaudeLayerRules(initial, specs);
    expect(once).toContain(CLAUDE_LAYER_RULES_START);
    expect(once).toContain(CLAUDE_LAYER_RULES_END);
    expect(once).toContain("Router/Controller -> Service -> Repository -> Schema/DTO");
    expect(once).toContain("pages/views -> composables -> services/api-client -> types/schemas");
    expect(upsertClaudeLayerRules(once, specs)).toBe(once);

    const removed = removeClaudeLayerRules(once);
    expect(removed).toBe("# Claude\n\n@CATENEXT.md\n");
    expect(removeClaudeLayerRules(upsertClaudeLayerRules(null, specs))).toBeNull();
  });

  it("scaffolds web preset with vitest, eslint, typecheck, and Playwright smoke", () => {
    const plan = buildBaselineScaffoldPlan({
      choices: [{ target: "web", stack: "Vite + React", optionId: "vite-react" }],
      layout: "polyrepo",
    });

    const webTask = plan.draft_tasks[1];
    expect(webTask?.target).toBe("web");
    expect(webTask?.scope_files).toEqual(
      expect.arrayContaining([
        "biome.json",
        "eslint.config.mjs",
        "tsconfig.json",
        "vitest.config.ts",
        "playwright.config.ts",
        "tests/unit/baseline.test.ts",
        "tests/e2e/smoke.spec.ts",
      ]),
    );
    expect(webTask?.verify_command).toContain("pnpm run lint");
    expect(webTask?.verify_command).toContain("pnpm run typecheck");
    expect(webTask?.verify_command).toContain("pnpm run test");
    expect(webTask?.verify_command).toContain("pnpm run test:e2e");

    const smokeFile = webTask?.files.find((f) => f.path === "tests/e2e/smoke.spec.ts");
    expect(smokeFile?.content).toContain("pageerror");
    expect(smokeFile?.content).toContain('await page.goto("/")');

    expect(plan.ci_workflow).toContain("pnpm exec playwright install --with-deps chromium");
    expect(plan.ci_workflow).toContain("pnpm run test:e2e");
  });

  it("scaffolds extension preset with MV3 manifest lint, minimal permissions, and extension-loaded e2e", async () => {
    const execFileAsync = promisify(execFile);
    const plan = buildBaselineScaffoldPlan({
      choices: [{ target: "extension", stack: "WXT", optionId: "wxt" }],
      layout: "monorepo",
      folderMap: { extension: "apps/extension" },
    });

    const extTask = plan.draft_tasks[1];
    expect(extTask?.target).toBe("extension");
    expect(extTask?.scope_files).toEqual(
      expect.arrayContaining([
        "apps/extension/eslint.config.mjs",
        "apps/extension/vitest.config.ts",
        "apps/extension/public/manifest.json",
        "apps/extension/scripts/lint-manifest.mjs",
        "apps/extension/tests/unit/manifest-permissions.test.ts",
        "apps/extension/playwright.config.ts",
        "apps/extension/tests/e2e/extension.spec.ts",
      ]),
    );
    expect(extTask?.verify_command).toContain("node scripts/lint-manifest.mjs");
    expect(extTask?.verify_command).toContain("pnpm run test:e2e");

    const manifestFile = extTask?.files.find(
      (f) => f.path === "apps/extension/public/manifest.json",
    );
    const lintScriptFile = extTask?.files.find(
      (f) => f.path === "apps/extension/scripts/lint-manifest.mjs",
    );
    const e2eFile = extTask?.files.find(
      (f) => f.path === "apps/extension/tests/e2e/extension.spec.ts",
    );
    expect(manifestFile).toBeDefined();
    expect(lintScriptFile).toBeDefined();
    expect(e2eFile?.content).toContain("--load-extension=");
    expect(e2eFile?.content).toContain("--disable-extensions-except=");
    expect(e2eFile?.content).toContain(".output/chrome-mv3");

    const manifest = JSON.parse(manifestFile?.content ?? "{}") as {
      manifest_version: number;
      permissions: string[];
      host_permissions: string[];
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["storage"]);
    expect(manifest.host_permissions).toEqual([]);

    // Execute generated lint-manifest.mjs against valid and invalid manifests
    const scratch = await mkdtemp(join(tmpdir(), "catenext-ext-preset-"));
    try {
      await mkdir(join(scratch, "public"), { recursive: true });
      await mkdir(join(scratch, "scripts"), { recursive: true });
      await writeFile(join(scratch, "public/manifest.json"), manifestFile?.content ?? "");
      await writeFile(join(scratch, "scripts/lint-manifest.mjs"), lintScriptFile?.content ?? "");

      const { stdout } = await execFileAsync(process.execPath, ["scripts/lint-manifest.mjs"], {
        cwd: scratch,
      });
      expect(stdout).toContain("Manifest lint passed");

      await writeFile(
        join(scratch, "public/manifest.json"),
        JSON.stringify({
          manifest_version: 2,
          name: "Bad",
          version: "0.1.0",
          permissions: ["<all_urls>"],
        }),
      );
      await expect(
        execFileAsync(process.execPath, ["scripts/lint-manifest.mjs"], { cwd: scratch }),
      ).rejects.toThrow();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }

    expect(plan.ci_workflow).toContain("node scripts/lint-manifest.mjs");
    expect(plan.ci_workflow).toContain("pnpm exec playwright install --with-deps chromium");
  });

  it("scaffolds APK presets (Expo, Capacitor, Flutter) with CI debug build and secret-only keystore", () => {
    const plan = buildBaselineScaffoldPlan({
      choices: [
        { target: "apk", stack: "Expo", optionId: "expo" },
        { target: "apk", stack: "Capacitor", optionId: "capacitor" },
        { target: "apk", stack: "Flutter", optionId: "flutter" },
      ],
      layout: "monorepo",
    });

    const [, expoTask, capTask, flutterTask] = plan.draft_tasks;
    expect(expoTask?.scope_files).toContain("apps/apk/eas.json");
    expect(expoTask?.scope_files).toContain("apps/apk/android/keystore.properties.example");
    expect(capTask?.scope_files).toContain("apps/apk/capacitor.config.ts");
    expect(capTask?.scope_files).toContain("apps/apk/android/keystore.properties.example");
    expect(flutterTask?.scope_files).toContain("apps/apk/analysis_options.yaml");
    expect(flutterTask?.scope_files).toContain("apps/apk/android/key.properties.example");

    // CI includes Java 17, Android SDK, debug APK builds, and secret-only keystore injection + cleanup
    expect(plan.ci_workflow).toContain("actions/setup-java@v4");
    expect(plan.ci_workflow).toContain("android-actions/setup-android@v3");
    expect(plan.ci_workflow).toContain("npx expo prebuild --platform android --non-interactive");
    expect(plan.ci_workflow).toContain("npx cap sync android");
    expect(plan.ci_workflow).toContain("./gradlew assembleDebug");
    expect(plan.ci_workflow).toContain("flutter build apk --debug");
    expect(plan.ci_workflow).toContain("secrets.ANDROID_KEYSTORE_BASE64");
    expect(plan.ci_workflow).toContain("secrets.ANDROID_KEYSTORE_PASSWORD");
    expect(plan.ci_workflow).toContain("secrets.ANDROID_KEY_ALIAS");
    expect(plan.ci_workflow).toContain("secrets.ANDROID_KEY_PASSWORD");
    expect(plan.ci_workflow).toContain("rm -f android/ci-release.keystore");
    expect(plan.ci_workflow).toContain("actions/upload-artifact@v4");

    // Never emit actual keystore binary/files or hardcoded secrets
    for (const draft of [expoTask, capTask, flutterTask]) {
      for (const file of draft?.files ?? []) {
        expect(file.path).not.toMatch(/\.(?:keystore|jks)$/);
        expect(file.path).not.toMatch(/\/key\.properties$/);
      }
    }
  });
});
