import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertNoSymlinkedDependencyDirs, detectInstallArgv, runSetup, setupEnv } from "./setup.js";
import { createWorktreeTestHarness, git } from "./test-helpers.js";

const harness = createWorktreeTestHarness();
beforeAll(() => harness.setupAll());
afterEach(() => harness.teardownEach());
afterAll(() => harness.teardownAll());

/** Stub install: absolute node binary appends one line per run; no network. */
function stub(script: string): string[] {
  return [process.execPath, "-e", script];
}
const COUNT = stub(
  "require('fs').appendFileSync('runs.log', (process.env.CATENEXT_VERIFY_MAX_WORKERS||'') + ':' + (process.env.TURBO_CACHE_DIR||'') + '\\n')",
);

async function runs(root: string): Promise<string[]> {
  try {
    return (await readFile(join(root, "runs.log"), "utf8")).trim().split("\n");
  } catch {
    return [];
  }
}

describe("detectInstallArgv", () => {
  it("detects by lockfile priority", async () => {
    const { root } = await harness.initGitRepo();
    await expect(detectInstallArgv(root)).resolves.toBeNull();
    await expect(detectInstallArgv(root, false)).resolves.toBeNull();
    const cases: Array<[string, string[]]> = [
      ["go.sum", ["go", "mod", "download"]],
      ["composer.lock", ["composer", "install"]],
      ["Gemfile.lock", ["bundle", "install"]],
      ["poetry.lock", ["poetry", "install"]],
      ["uv.lock", ["uv", "sync", "--frozen"]],
      ["bun.lockb", ["bun", "install", "--frozen-lockfile"]],
      ["yarn.lock", ["yarn", "install", "--frozen-lockfile"]],
      ["package-lock.json", ["npm", "ci"]],
      ["pnpm-lock.yaml", ["pnpm", "install", "--frozen-lockfile"]],
    ];
    for (const [lockfile, argv] of cases) {
      await writeFile(join(root, lockfile), "x\n");
      await expect(detectInstallArgv(root)).resolves.toEqual({ lockfile, argv });
    }
  });

  it("distinguishes yarn berry from classic", async () => {
    const { root } = await harness.initGitRepo();
    await writeFile(join(root, "yarn.lock"), "# yarn lockfile v1\n");
    await expect(detectInstallArgv(root)).resolves.toMatchObject({
      argv: ["yarn", "install", "--frozen-lockfile"],
    });
    await writeFile(join(root, "yarn.lock"), "__metadata:\n  version: 8\n");
    await expect(detectInstallArgv(root)).resolves.toMatchObject({
      argv: ["yarn", "install", "--immutable"],
    });
  });

  it("uses configured argv with detected lockfile", async () => {
    const { root } = await harness.initGitRepo();
    await expect(detectInstallArgv(root, ["make", "deps"])).resolves.toEqual({
      lockfile: null,
      argv: ["make", "deps"],
    });
  });
});

describe("runSetup", () => {
  it("runs only when lockfile hash changes; exports env", async () => {
    const { root } = await harness.initGitRepo();
    await writeFile(join(root, "pnpm-lock.yaml"), "lock: 1\n");
    const options = {
      setup: { install: COUNT },
      cache: { env: { TURBO_CACHE_DIR: "/tmp/turbo-cache" } },
      verify: { max_workers: 3 },
    };
    const first = await runSetup(root, options);
    expect(first).toMatchObject({ ran: true, lockfile: "pnpm-lock.yaml" });
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await runs(root)).toEqual(["3:/tmp/turbo-cache"]);

    const second = await runSetup(root, options);
    expect(second).toEqual({ ...first, ran: false });
    expect(await runs(root)).toHaveLength(1);

    await writeFile(join(root, "pnpm-lock.yaml"), "lock: 2\n");
    const third = await runSetup(root, options);
    expect(third.ran).toBe(true);
    expect(third.hash).not.toBe(first.hash);
    expect(await runs(root)).toHaveLength(2);

    const state = JSON.parse(
      await readFile(
        join(git(root, "rev-parse", "--absolute-git-dir"), "catenext-setup.json"),
        "utf8",
      ),
    );
    expect(state).toMatchObject({ lockfile: "pnpm-lock.yaml", hash: third.hash });
  });

  it("skips when install is false or nothing detected", async () => {
    const { root } = await harness.initGitRepo();
    await expect(runSetup(root)).resolves.toEqual({ ran: false, lockfile: null, hash: null });
    await writeFile(join(root, "go.sum"), "x\n");
    const skipped = await runSetup(root, { setup: { install: false } });
    expect(skipped).toMatchObject({ ran: false, lockfile: "go.sum" });
    expect(skipped.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("maps failure and timeout to setup_failed without recording state", async () => {
    const { root } = await harness.initGitRepo();
    await writeFile(join(root, "uv.lock"), "x\n");
    await expect(
      runSetup(root, { setup: { install: stub("process.exit(3)") } }),
    ).rejects.toMatchObject({
      code: "setup_failed",
      details: { exit_code: 3, lockfile: "uv.lock" },
    });
    await expect(
      runSetup(root, { setup: { install: stub("setTimeout(() => {}, 30000)"), timeout_s: 1 } }),
    ).rejects.toMatchObject({ code: "setup_failed", message: expect.stringMatching(/timed out/) });
    await expect(
      runSetup(root, { setup: { install: ["catenext-no-such-installer-xyz"] } }),
    ).rejects.toMatchObject({ code: "setup_failed" });
    // Still runs next time since no success was recorded.
    await expect(runSetup(root, { setup: { install: COUNT } })).resolves.toMatchObject({
      ran: true,
    });
  });

  it("scrubs GIT_* from env", () => {
    process.env.GIT_DIR_TEST_SCRUB = "x";
    try {
      const env = setupEnv();
      expect(env.GIT_DIR_TEST_SCRUB).toBeUndefined();
      expect(env.CATENEXT_VERIFY_MAX_WORKERS).toBe("2");
    } finally {
      delete process.env.GIT_DIR_TEST_SCRUB;
    }
  });

  it("forwards only allowlisted inherited env, never secrets or GIT_* (any case)", () => {
    const env = setupEnv(
      {
        env: {
          TURBO_CACHE_DIR: "/cache",
          NPM_TOKEN: "leak",
          GIT_SSH_COMMAND: "leak",
        },
      },
      { max_workers: 3 },
      {
        PATH: "/bin",
        HOME: "/home/x",
        LANG: "C",
        LC_ALL: "C",
        TMPDIR: "/tmp",
        CATENEXT_MCP_ROLE: "worker",
        OPENAI_API_KEY: "leak",
        AWS_SECRET_ACCESS_KEY: "leak",
        GITHUB_TOKEN: "leak",
        DB_PASSWORD: "leak",
        NODE_OPTIONS: "--require=/evil.js",
        git_dir: "leak",
        Git_Work_Tree: "leak",
        CATENEXT_API_KEY: "leak",
      },
    );
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      LANG: "C",
      LC_ALL: "C",
      TMPDIR: "/tmp",
      CATENEXT_MCP_ROLE: "worker",
      TURBO_CACHE_DIR: "/cache",
      CATENEXT_VERIFY_MAX_WORKERS: "3",
    });
  });

  it("forwards non-secret proxy bypass and CA bundle env, while excluding HTTP(S)_PROXY", () => {
    const env = setupEnv({ env: { HTTP_PROXY: "http://proxy.internal:8080" } }, undefined, {
      PATH: "/bin",
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: ".internal",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      SSL_CERT_DIR: "/etc/ssl/certs",
      HTTPS_PROXY: "http://user:pass@proxy.internal:8443",
      https_proxy: "http://user:pass@proxy.internal:8443",
      http_proxy: "http://proxy.internal:8080",
    });
    expect(env).toEqual({
      PATH: "/bin",
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: ".internal",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      SSL_CERT_DIR: "/etc/ssl/certs",
      HTTP_PROXY: "http://proxy.internal:8080",
      CATENEXT_VERIFY_MAX_WORKERS: "2",
    });
  });

  it("installer process never sees service secrets", async () => {
    const { root } = await harness.initGitRepo();
    await writeFile(join(root, "go.sum"), "x\n");
    process.env.CATENEXT_TEST_FAKE_API_KEY = "leak";
    process.env.ANTHROPIC_API_KEY_TEST_ONLY = "leak";
    try {
      await runSetup(root, {
        setup: {
          install: stub(
            "require('fs').writeFileSync('env.json', JSON.stringify(Object.keys(process.env)))",
          ),
        },
      });
    } finally {
      delete process.env.CATENEXT_TEST_FAKE_API_KEY;
      delete process.env.ANTHROPIC_API_KEY_TEST_ONLY;
    }
    const keys = JSON.parse(await readFile(join(root, "env.json"), "utf8")) as string[];
    expect(keys).not.toContain("CATENEXT_TEST_FAKE_API_KEY");
    expect(keys).not.toContain("ANTHROPIC_API_KEY_TEST_ONLY");
    expect(keys.some((k) => /^GIT_/i.test(k))).toBe(false);
  });

  it("rejects symlinked node_modules or vendor dirs even when install is skipped", async () => {
    const { dir, root } = await harness.initGitRepo();
    const external = join(dir, "shared-deps");
    await mkdir(external);
    await symlink(external, join(root, "node_modules"));
    await expect(runSetup(root, { setup: { install: false } })).rejects.toMatchObject({
      code: "setup_failed",
      message: expect.stringMatching(/symlink.*Remove the symlink/i),
      details: { path: "node_modules", kind: "symlink_dependency_dir" },
    });

    const { root: vendorRoot } = await harness.initGitRepo();
    await symlink(external, join(vendorRoot, "vendor"));
    await expect(assertNoSymlinkedDependencyDirs(vendorRoot)).rejects.toMatchObject({
      code: "setup_failed",
      message: expect.stringMatching(/vendor.*symlink.*rm vendor/i),
    });

    const { root: monoRoot } = await harness.initGitRepo();
    await mkdir(join(monoRoot, "apps", "cli"), { recursive: true });
    await symlink(external, join(monoRoot, "apps", "cli", "node_modules"));
    await expect(assertNoSymlinkedDependencyDirs(monoRoot)).rejects.toMatchObject({
      code: "setup_failed",
      details: { path: "apps/cli/node_modules", kind: "symlink_dependency_dir" },
    });

    const { root: realRoot } = await harness.initGitRepo();
    await mkdir(join(realRoot, "node_modules"));
    await mkdir(join(realRoot, "vendor"));
    await expect(assertNoSymlinkedDependencyDirs(realRoot)).resolves.toBeUndefined();
  });
});
