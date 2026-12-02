import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { InitAnswersSchema } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { DETECT_LIMITS, detectProject, detectStack } from "./detect.js";
import { inspectContextInputs } from "./detect-project.js";

let scratch: string;
let root: string;
beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "catenext-detect-")));
  root = join(scratch, "repo");
  await mkdir(root);
});
afterEach(async () => rmTemp(scratch));

async function write(path: string, text = "") {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

describe("detectProject", () => {
  it("detects a Node monorepo without exposing raw manifest scripts or doc bodies", async () => {
    await write(
      "package.json",
      JSON.stringify({
        packageManager: "pnpm@10.0.0",
        workspaces: ["apps/*"],
        devDependencies: { vitest: "*", typescript: "*" },
        scripts: { test: "vitest run", build: "vite build", lint: "PASSWORD=canary-value tool" },
      }),
    );
    await write("pnpm-lock.yaml");
    await write("apps/web/package.json", '{"dependencies":{"next":"*"}}');
    await write(".github/workflows/ci.yml", "SECRET=not-read");
    await write(".gitlab-ci.yml");
    await write(".circleci/config.yml");
    await write(".commitlintrc.cjs", "throw new Error('never execute config')");
    await write("docs/guide.md", "https://user:never-copy@example.invalid");
    await write("docs/id_ed25519.md", "Ignored credential path");
    await write(".env", "API_KEY=never-read");
    const result = await detectProject(root);
    expect(result).toMatchObject({
      stack: ["node", "nextjs", "typescript"],
      ecosystems: ["node"],
      package_manager: "pnpm",
      package_manager_candidates: { node: ["pnpm"] },
      monorepo: true,
      ci: ["github-actions", "gitlab-ci", "circleci"],
      commit_convention: "conventional",
      commands: {
        build: ["pnpm", "run", "build"],
        test: ["pnpm", "run", "test"],
        test_scoped: ["pnpm", "exec", "vitest", "run", "--changed"],
      },
      docs_index: [{ path: "docs/guide.md", title: "guide" }],
      truncated: false,
    });
    expect(result.folder_map).toContainEqual({ glob: "apps/web/**", persona: "fe", guessed: true });
    expect(result.commands.lint).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/canary-value|never-copy|never-read|id_ed25519/);
    expect(InitAnswersSchema.shape.commands.safeParse(result.commands).success).toBe(true);
    expect(await detectStack(root)).toEqual(["node", "typescript"]);
  });

  it.each([
    ["poetry.lock", "poetry"],
    ["uv.lock", "uv"],
    ["requirements.txt", "pip"],
  ])("detects Python from %s and scopes pytest to a known folder", async (lock, manager) => {
    await write(lock);
    await write("pyproject.toml", '[tool.pytest.ini_options]\naddopts = "-q"');
    await write("tests/unit/test_app.py", "body not read");
    const result = await detectProject(root);
    const runner = manager === "pip" ? ["python", "-m", "pytest"] : [manager, "run", "pytest"];
    expect(result).toMatchObject({
      stack: ["python"],
      package_manager: manager,
      commands: { test: runner, test_scoped: [...runner, "tests/unit"] },
    });
  });

  it("detects Go workspace and fixed command suggestions without running targets", async () => {
    await write("go.mod", "module sample\n");
    await write("go.work", "use ./\n");
    await write("pkg/thing.go");
    await write("Makefile", "lint:\n\t@touch should-not-exist\ninstall: dep\n\t@false\n");
    const result = await detectProject(root);
    expect(result).toMatchObject({
      ecosystems: ["go"],
      package_manager: "go",
      monorepo: true,
      commands: {
        build: ["go", "build", "./..."],
        test: ["go", "test", "./..."],
        test_scoped: ["go", "test", "./pkg/..."],
        lint: ["make", "lint"],
        install: ["make", "install"],
      },
    });
    expect(await readdir(root)).not.toContain("should-not-exist");
  });

  it.each([
    ["Cargo.toml", '[workspace]\nmembers = ["lib"]', "rust", "cargo", true],
    ["composer.json", '{"require":{"laravel/framework":"*"}}', "php", "composer", false],
    ["Gemfile", 'raise "must not run"', "ruby", "bundler", false],
    ["pom.xml", "<project />", "jvm", "maven", false],
    ["build.gradle.kts", "// indicator", "jvm", "gradle", false],
    ["Service.fsproj", "<Project />", "dotnet", "dotnet", false],
    ["app/src/AndroidManifest.xml", "<manifest />", "android", null, false],
  ])("recognizes %s without evaluating it", async (path, content, ecosystem, manager, monorepo) => {
    await write(path, content);
    expect(await detectProject(root)).toMatchObject({
      ecosystems: [ecosystem],
      package_manager: manager,
      monorepo,
    });
  });

  it("detects Android from static Gradle plugin declarations without scanning deep source paths", async () => {
    await write("build.gradle.kts", '// JVM config\nplugins { id("java") }');
    await write("app/build.gradle.kts", 'plugins { id("com.android.application") }');
    await write("app/src/main/AndroidManifest.xml", "<manifest />");
    expect(await detectProject(root)).toMatchObject({
      ecosystems: ["jvm", "android"],
      package_manager: "gradle",
    });
  });

  it("does not invent a manager or commands for empty, malformed, conflicting or polyglot setups", async () => {
    expect(await detectProject(root)).toMatchObject({
      stack: [],
      package_manager: null,
      package_manager_candidates: {},
      commands: {},
      commit_convention: null,
    });
    await write("package.json", "{ bad JSON");
    expect(await detectProject(root)).toMatchObject({
      stack: ["node"],
      package_manager: null,
      commands: {},
    });
    await write(
      "package.json",
      '{"packageManager":"npm@10.0.0","scripts":{"test":"touch unexpected"}}',
    );
    await write("pnpm-lock.yaml");
    await write("go.mod");
    expect(await detectProject(root)).toMatchObject({
      package_manager: null,
      package_manager_candidates: { node: ["npm", "pnpm"], go: ["go"] },
      commands: {},
    });
  });

  it("does not borrow a nested manager for root scripts", async () => {
    await write("package.json", '{"scripts":{"test":"vitest run"}}');
    await write("examples/web/yarn.lock");
    const result = await detectProject(root);
    expect(result.package_manager_candidates).toEqual({ node: ["yarn"] });
    expect(result.commands).toEqual({});
  });

  it("bounds depth, directory entries, and bytes per allowlisted manifest", async () => {
    await write("a/b/c/Cargo.toml");
    await write("node_modules/example/package.json", "{}");
    await write("vendor/dependency/composer.json", "{}");
    await write(
      "package.json",
      `${" ".repeat(DETECT_LIMITS.maxFileBytes)}{"packageManager":"npm@10"}`,
    );
    expect(await detectProject(root)).toMatchObject({
      stack: ["node"],
      package_manager: null,
      truncated: true,
    });
    expect((await detectProject(root)).ecosystems).not.toContain("rust");
    await Promise.all(
      Array.from({ length: DETECT_LIMITS.maxEntries + 1 }, (_, i) => write(`misc-${i}.txt`)),
    );
    expect((await detectProject(root)).truncated).toBe(true);
  });

  it.skipIf(process.platform === "win32")("skips symlinked directories and manifests", async () => {
    const target = join(scratch, "outside");
    await mkdir(target);
    await writeFile(join(target, "package.json"), '{"packageManager":"npm@10"}');
    await symlink(target, join(root, "remote"));
    await symlink(join(target, "package.json"), join(root, "package.json"));
    expect(await detectProject(root)).toMatchObject({
      stack: [],
      package_manager: null,
      commands: {},
    });
  });

  it("skips hardlinked content and does not expose credentials in indicator filenames", async () => {
    const outside = join(scratch, "package.json");
    await writeFile(outside, '{"packageManager":"npm@10"}');
    await link(outside, join(root, "package.json"));
    await write(`docs/ghp_${"x".repeat(24)}.md`);
    expect(await detectProject(root)).toMatchObject({
      package_manager: null,
      truncated: true,
      docs_index: [],
    });
  });

  it("reports disk evidence as a recommendation, not an applied mode", async () => {
    const { disk } = await detectProject(root);
    if (disk === null) return; // statfs may not be available on every filesystem.
    expect(disk.free_bytes).toBeGreaterThanOrEqual(0);
    expect(disk.free_percent).toBeGreaterThanOrEqual(0);
    expect(disk.free_percent).toBeLessThanOrEqual(100);
    expect(["epic", "task"]).toContain(disk.recommended_isolation);
  });

  it("uses recent Git subjects only for an aggregate convention hint", async () => {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "commit.gpgsign=false",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          ...args,
        ],
        { cwd: root, stdio: "ignore" },
      );
    git("init");
    for (const subject of [
      "feat(api): add thing",
      "fix: improve thing",
      "docs: describe thing",
      "informal subject",
    ]) {
      git("commit", "--allow-empty", "-m", subject);
    }
    const result = await detectProject(root);
    expect(result.commit_convention).toBe("conventional");
    expect(JSON.stringify(result)).not.toContain("informal subject");
    git("commit", "--allow-empty", "-m", "another informal subject");
    expect((await detectProject(root)).commit_convention).toBe("free");
  });

  it("prints one JSON line via bundled CLI before init and leaves the directory unchanged", async () => {
    await write("go.mod");
    const cli = process.env.CATENEXT_TEST_BUNDLE;
    if (!cli) throw new Error("Missing test bundle");
    const stdout = execFileSync(process.execPath, [cli, "detect", "--json"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(stdout)).toMatchObject({ ecosystems: ["go"], package_manager: "go" });
    expect(await readdir(root)).toEqual(["go.mod"]);
  });

  it("suggests Cargo/Maven/Gradle/.NET/Go commands and leaves commands empty when runners are absent or conflicting", async () => {
    // Rust single-crate (non-workspace)
    await write("Cargo.toml", '[package]\nname = "app"\nversion = "0.1.0"\n');
    expect(await detectProject(root)).toMatchObject({
      ecosystems: ["rust"],
      package_manager: "cargo",
      monorepo: false,
      commands: { build: ["cargo", "build"], test: ["cargo", "test"] },
    });

    // Python Poetry without pytest config -> detects manager, does not invent pytest commands
    const pyNoTests = join(scratch, "py-no-tests");
    await mkdir(pyNoTests);
    await writeFile(join(pyNoTests, "pyproject.toml"), "[tool.poetry]\nname = 'app'\n");
    expect(await detectProject(pyNoTests)).toMatchObject({
      ecosystems: ["python"],
      package_manager: "poetry",
      commands: {},
    });

    // Conflicting Python managers (uv.lock + poetry.lock) with pytest.ini -> null manager, no commands
    const pyConflict = join(scratch, "py-conflict");
    await mkdir(pyConflict);
    await writeFile(join(pyConflict, "uv.lock"), "");
    await writeFile(join(pyConflict, "poetry.lock"), "");
    await writeFile(join(pyConflict, "pytest.ini"), "[pytest]\n");
    expect(await detectProject(pyConflict)).toMatchObject({
      package_manager: null,
      package_manager_candidates: { python: ["poetry", "uv"] },
      commands: {},
    });

    // JVM Maven, Gradle, conflicting JVM, and .NET
    const mvnDir = join(scratch, "jvm-mvn");
    await mkdir(mvnDir);
    await writeFile(join(mvnDir, "pom.xml"), "<project />");
    expect(await detectProject(mvnDir)).toMatchObject({
      package_manager: "maven",
      commands: { build: ["mvn", "package"], test: ["mvn", "test"] },
    });

    const gradleDir = join(scratch, "jvm-gradle");
    await mkdir(gradleDir);
    await writeFile(join(gradleDir, "build.gradle"), "// groovy");
    expect(await detectProject(gradleDir)).toMatchObject({
      package_manager: "gradle",
      commands: { build: ["gradle", "build"], test: ["gradle", "test"] },
    });

    await writeFile(join(gradleDir, "pom.xml"), "<project />");
    expect(await detectProject(gradleDir)).toMatchObject({
      package_manager: null,
      package_manager_candidates: { jvm: ["gradle", "maven"] },
      commands: {},
    });

    const dotnetDir = join(scratch, "dotnet");
    await mkdir(dotnetDir);
    await writeFile(join(dotnetDir, "App.csproj"), "<Project />");
    expect(await detectProject(dotnetDir)).toMatchObject({
      ecosystems: ["dotnet"],
      package_manager: "dotnet",
      commands: { build: ["dotnet", "build"], test: ["dotnet", "test"] },
    });

    // Go without pkg/internal/cmd -> no test_scoped; Go with internal/ -> ./internal/...
    const goPlain = join(scratch, "go-plain");
    await mkdir(goPlain);
    await writeFile(join(goPlain, "go.mod"), "module plain\n");
    expect((await detectProject(goPlain)).commands).toEqual({
      build: ["go", "build", "./..."],
      test: ["go", "test", "./..."],
    });
    await mkdir(join(goPlain, "internal"));
    expect((await detectProject(goPlain)).commands).toMatchObject({
      test_scoped: ["go", "test", "./internal/..."],
    });
  });

  it("handles polyglot Makefile commands, Node vitest scoped variants, and manifest-only fingerprints", async () => {
    // Polyglot (Node + Go): package.json scripts take precedence over Makefile targets while Makefile fills missing build
    await write("package.json", '{"packageManager":"pnpm@10.0.0","scripts":{"test":"vitest run"}}');
    await write("go.mod", "module poly\n");
    await write("Makefile", "build:\n\techo build\ntest:\n\techo test\n");
    expect(await detectProject(root)).toMatchObject({
      ecosystems: ["node", "go"],
      package_manager: null,
      commands: { build: ["make", "build"], test: ["pnpm", "run", "test"] },
    });

    // Node vitest scoped runners for bun, yarn, npm, and non-vitest jest
    for (const [lock, expected] of [
      ["bun.lock", ["bun", "run", "vitest", "run", "--changed"]],
      ["yarn.lock", ["yarn", "vitest", "run", "--changed"]],
      ["package-lock.json", ["npm", "exec", "--no", "--", "vitest", "run", "--changed"]],
    ] as const) {
      const dir = join(scratch, lock);
      await mkdir(dir);
      await writeFile(join(dir, lock), "");
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ devDependencies: { vitest: "*" }, scripts: { test: "vitest" } }),
      );
      expect((await detectProject(dir)).commands.test_scoped).toEqual(expected);
    }

    const jestDir = join(scratch, "jest");
    await mkdir(jestDir);
    await writeFile(join(jestDir, "pnpm-lock.yaml"), "");
    await writeFile(
      join(jestDir, "package.json"),
      JSON.stringify({ devDependencies: { jest: "*" }, scripts: { test: "jest" } }),
    );
    expect((await detectProject(jestDir)).commands).toEqual({ test: ["pnpm", "run", "test"] });

    // inspectContextInputs ignores non-manifest files and changes fingerprint when manifests change
    const before = await inspectContextInputs(jestDir);
    await mkdir(join(jestDir, "src"), { recursive: true });
    await writeFile(join(jestDir, "src/app.ts"), "export const x = 1;\n");
    expect((await inspectContextInputs(jestDir)).fingerprint).toBe(before.fingerprint);
    await writeFile(
      join(jestDir, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "*" }, scripts: { test: "vitest run" } }),
    );
    expect((await inspectContextInputs(jestDir)).fingerprint).not.toBe(before.fingerprint);

    // Detects web (vitest + playwright), extension (wxt), and apk (flutter) projects
    const extDir = join(scratch, "ext-wxt");
    await mkdir(extDir);
    await writeFile(join(extDir, "pnpm-lock.yaml"), "");
    await writeFile(
      join(extDir, "package.json"),
      JSON.stringify({
        devDependencies: { wxt: "*", vitest: "*", "@playwright/test": "*" },
        scripts: { lint: "eslint .", test: "vitest run", build: "wxt build" },
      }),
    );
    expect(await detectProject(extDir)).toMatchObject({
      ecosystems: ["node"],
      package_manager: "pnpm",
      stack: expect.arrayContaining(["wxt"]),
      commands: {
        lint: ["pnpm", "run", "lint"],
        test: ["pnpm", "run", "test"],
        build: ["pnpm", "run", "build"],
      },
    });

    const flutterDir = join(scratch, "apk-flutter");
    await mkdir(flutterDir);
    await writeFile(join(flutterDir, "pubspec.yaml"), "name: app\n");
    expect(await detectProject(flutterDir)).toMatchObject({
      ecosystems: ["dart"],
      package_manager: "flutter",
      commands: {
        lint: ["flutter", "analyze"],
        test: ["flutter", "test"],
        build: ["flutter", "build", "apk", "--debug"],
      },
    });
  });
});
