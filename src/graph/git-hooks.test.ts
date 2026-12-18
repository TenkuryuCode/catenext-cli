import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { indexProjectGraph, symbolSearch } from "../db/graph-index.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  CATENEXT_GIT_HOOKS,
  CATENEXT_HOOK_MARKER,
  CHAINED_HOOK_SUFFIX,
  installGitHooks,
  renderHookScript,
  runHookReindex,
  uninstallGitHooks,
} from "./git-hooks.js";

const isWindows = process.platform === "win32";
const temps: string[] = [];

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) await rmTemp(dir);
  }
});

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

async function tempRepo(prefix = "catenext-hooks-"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temps.push(root);
  git(root, "init", "-q", "-b", "main");
  return root;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe("git hook install/uninstall", () => {
  it("installs managed, executable hooks idempotently in the hooks dir Git runs", async () => {
    const root = await tempRepo();
    const first = await installGitHooks({ root });
    expect(first.hooks_dir).toBe(join(root, ".git", "hooks"));
    expect(first.hooks.map((h) => h.action)).toEqual(["installed", "installed", "installed"]);
    for (const hook of CATENEXT_GIT_HOOKS) {
      const path = join(first.hooks_dir, hook);
      const content = await readFile(path, "utf8");
      expect(content).toBe(renderHookScript(hook));
      expect(content).toContain(`${CATENEXT_HOOK_MARKER}: ${hook}`);
      expect(content).toContain(`catenext index --hook ${hook}`);
      expect(content).not.toContain("\r");
      if (!isWindows) expect((await stat(path)).mode & 0o111).not.toBe(0);
    }
    const again = await installGitHooks({ root });
    expect(again.hooks.map((h) => h.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
  });

  it("honours core.hooksPath", async () => {
    const root = await tempRepo();
    git(root, "config", "core.hooksPath", "custom-hooks");
    const res = await installGitHooks({ root });
    expect(res.hooks_dir).toBe(join(root, "custom-hooks"));
    expect(existsSync(join(root, "custom-hooks", "post-merge"))).toBe(true);
  });

  it("chains an existing user hook instead of overwriting it, and restores it on uninstall", async () => {
    const root = await tempRepo();
    const hooksDir = join(root, ".git", "hooks");
    await mkdir(hooksDir, { recursive: true });
    const userHook = "#!/bin/sh\necho user > user-hook-ran.txt\n";
    await writeFile(join(hooksDir, "post-commit"), userHook, { mode: 0o755 });

    const res = await installGitHooks({ root });
    expect(res.hooks.find((h) => h.hook === "post-commit")?.action).toBe("chained");
    expect(await readFile(join(hooksDir, `post-commit${CHAINED_HOOK_SUFFIX}`), "utf8")).toBe(
      userHook,
    );

    const removed = await uninstallGitHooks({ root });
    expect(removed.hooks).toEqual([
      { hook: "post-commit", action: "restored" },
      { hook: "post-checkout", action: "removed" },
      { hook: "post-merge", action: "removed" },
    ]);
    expect(await readFile(join(hooksDir, "post-commit"), "utf8")).toBe(userHook);
    expect(existsSync(join(hooksDir, `post-commit${CHAINED_HOOK_SUFFIX}`))).toBe(false);
    expect(existsSync(join(hooksDir, "post-merge"))).toBe(false);
  });

  it("reports a conflict and touches nothing when the chain slot is already taken", async () => {
    const root = await tempRepo();
    const hooksDir = join(root, ".git", "hooks");
    await mkdir(hooksDir, { recursive: true });
    await writeFile(join(hooksDir, "post-merge"), "#!/bin/sh\necho mine\n", { mode: 0o755 });
    await writeFile(join(hooksDir, `post-merge${CHAINED_HOOK_SUFFIX}`), "#!/bin/sh\necho old\n");
    const res = await installGitHooks({ root });
    expect(res.hooks.find((h) => h.hook === "post-merge")?.action).toBe("conflict");
    expect(await readFile(join(hooksDir, "post-merge"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    // Uninstall never removes a hook Catenext did not write.
    const removed = await uninstallGitHooks({ root });
    expect(removed.hooks.find((h) => h.hook === "post-merge")?.action).toBe("skipped");
    expect(existsSync(join(hooksDir, "post-merge"))).toBe(true);
  });

  it.skipIf(isWindows)(
    "runs the chained hook and the reindex command on commit, and a failing command never blocks Git",
    async () => {
      const root = await tempRepo();
      const bin = await mkdtemp(join(tmpdir(), "catenext-hook-bin-"));
      temps.push(bin);
      const fake = join(bin, "fake-catenext");
      const log = join(bin, "calls.log");
      // Records its argv, then fails: the commit must still succeed.
      await writeFile(fake, `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`, { mode: 0o755 });
      const hooksDir = join(root, ".git", "hooks");
      await mkdir(hooksDir, { recursive: true });
      await writeFile(join(hooksDir, "post-commit"), "#!/bin/sh\necho user > .user-ran\n", {
        mode: 0o755,
      });
      await installGitHooks({ root, command: fake });

      await writeFile(join(root, "a.ts"), "export const a = 1;\n");
      git(root, "add", "a.ts");
      git(root, "commit", "-q", "-m", "init");
      expect(git(root, "rev-list", "--count", "HEAD")).toBe("1");
      expect(existsSync(join(root, ".user-ran"))).toBe(true);
      expect(
        await waitFor(async () =>
          existsSync(log)
            ? (await readFile(log, "utf8")).includes("index --hook post-commit")
            : false,
        ),
      ).toBe(true);

      git(root, "checkout", "-q", "-b", "feature");
      expect(
        await waitFor(async () =>
          (await readFile(log, "utf8")).includes("index --hook post-checkout"),
        ),
      ).toBe(true);
    },
  );

  it.skipIf(isWindows)(
    "treats CATENEXT_NO_AUTO_REINDEX=0, false, FALSE, and empty as enabled, and 1/true as disabled",
    async () => {
      const bin = await mkdtemp(join(tmpdir(), "catenext-hook-env-"));
      temps.push(bin);
      const fake = join(bin, "fake-catenext");
      const log = join(bin, "calls.log");
      const hookPath = join(bin, "post-commit");
      await writeFile(fake, `#!/bin/sh\necho "$MARKER" >> "${log}"\n`, { mode: 0o755 });
      await writeFile(hookPath, renderHookScript("post-commit", fake), { mode: 0o755 });

      const runCase = (marker: string, envValue?: string) => {
        const env: NodeJS.ProcessEnv = { ...process.env, MARKER: marker };
        if (envValue === undefined) delete env.CATENEXT_NO_AUTO_REINDEX;
        else env.CATENEXT_NO_AUTO_REINDEX = envValue;
        execFileSync("/bin/sh", [hookPath], { cwd: bin, env, stdio: "ignore" });
      };

      runCase("empty", "");
      runCase("zero", "0");
      runCase("false-lower", "false");
      runCase("false-upper", "FALSE");
      runCase("one", "1");
      runCase("true-lower", "true");
      // Run one trailing enabled sentinel so we know all earlier background jobs had a chance to execute.
      runCase("sentinel", "0");

      const expected = ["empty", "zero", "false-lower", "false-upper", "sentinel"];
      expect(
        await waitFor(async () => {
          if (!existsSync(log)) return false;
          const lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
          return expected.every((m) => lines.includes(m));
        }),
      ).toBe(true);
      const lines = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
      expect(lines).not.toContain("one");
      expect(lines).not.toContain("true-lower");
    },
  );
});

describe("runHookReindex", () => {
  async function projectRepo() {
    const root = await tempRepo("catenext-hook-reindex-");
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: randomUUID(),
      project_name: "HookRepo",
      repo_name: "hook-app",
    });
    await mkdir(join(root, ".catenext"), { recursive: true });
    await writeFile(join(root, ".catenext", "config.yaml"), yamlStringify(config), "utf8");
    await writeFile(join(root, ".gitignore"), ".catenext/\n");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a.ts"), "export function alpha() { return 1; }\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "init");
    await new LocalService(root, config, "human").callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      repos: ["hook-app"],
    });
    const dbPath = join(root, ".catenext", "catenext.sqlite");
    await indexProjectGraph(dbPath, config.project_id, root);
    return { root, config, dbPath };
  }

  it("edit + commit updates symbols without a manual `catenext index`", async () => {
    const { root, config, dbPath } = await projectRepo();
    expect(symbolSearch(dbPath, config.project_id, "betaAfterCommit")).toEqual([]);
    await writeFile(
      join(root, "src", "a.ts"),
      "export function alpha() { return 1; }\nexport function betaAfterCommit() { return 2; }\n",
    );
    await writeFile(join(root, "src", "new.ts"), "export const gammaNew = 3;\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "edit");

    const outcome = await runHookReindex({ cwd: join(root, "src"), env: {} });
    expect(outcome.status).toBe("indexed");
    const names = (q: string) =>
      symbolSearch(dbPath, config.project_id, q).map((h) => `${h.path}:${h.name}`);
    expect(names("betaAfterCommit")).toEqual(["src/a.ts:betaAfterCommit"]);
    expect(names("gammaNew")).toEqual(["src/new.ts:gammaNew"]);
  });

  it("skips when disabled, outside a project, or without a state DB, and never throws", async () => {
    expect(await runHookReindex({ env: { CATENEXT_NO_AUTO_REINDEX: "1" } })).toEqual({
      status: "skipped",
      reason: "disabled",
    });
    const plain = await tempRepo();
    expect(await runHookReindex({ cwd: plain, env: {} })).toEqual({
      status: "skipped",
      reason: "no_project",
    });
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: randomUUID(),
      project_name: "NoState",
      repo_name: "no-state",
    });
    await mkdir(join(plain, ".catenext"), { recursive: true });
    await writeFile(join(plain, ".catenext", "config.yaml"), yamlStringify(config), "utf8");
    expect(await runHookReindex({ cwd: plain, env: {} })).toEqual({
      status: "skipped",
      reason: "no_state",
    });
    await writeFile(join(plain, ".catenext", "config.yaml"), "::: not yaml", "utf8");
    expect(await runHookReindex({ cwd: plain, env: {} })).toEqual({ status: "failed" });
  });
});
