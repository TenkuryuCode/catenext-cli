import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keywordFallback } from "../search/index.js";
import { savePath, setPath } from "../test-helpers/env-path.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { git } from "../worktrees/git-parsers.js";
import {
  BinaryNotFoundError,
  clearBinCache,
  pathEntries,
  requireBin,
  resolveBin,
} from "./bin-resolve.js";

const identity = (p: string) => p;

/** Fake filesystem: only listed paths are "executable files". */
const fakeFs = (files: string[]) => {
  const set = new Set(files);
  return (p: string) => set.has(p);
};

describe("resolveBin (win32 rules, simulated)", () => {
  const base = { platform: "win32" as const, realpath: identity, processCwd: "D:\\elsewhere" };

  it("ignores git.exe/git.cmd planted in cwd and '.' entries, returns the PATH git.exe", () => {
    const isExecutable = fakeFs([
      "C:\\repo\\git.exe",
      "C:\\repo\\git.cmd",
      "C:\\Program Files\\Git\\cmd\\git.cmd",
      "C:\\Program Files\\Git\\cmd\\git.exe",
    ]);
    const env = { Path: '.;;C:\\repo;relative\\bin;C:foo;\\rooted;"C:\\Program Files\\Git\\cmd"' };
    expect(resolveBin("git", { ...base, env, cwd: "c:\\REPO\\", isExecutable })).toBe(
      "C:\\Program Files\\Git\\cmd\\git.exe",
    );
  });

  it("never returns .cmd/.bat shims and never searches relative entries", () => {
    const isExecutable = fakeFs([
      "C:\\tools\\git.cmd",
      "C:\\tools\\git.bat",
      "C:\\tools\\git",
      "C:\\cwd\\relative\\bin\\git.exe",
    ]);
    const env = { PATH: "relative\\bin;C:\\tools" };
    expect(resolveBin("git", { ...base, env, cwd: "C:\\cwd", isExecutable })).toBeNull();
    expect(() => requireBin("git", { ...base, env, cwd: "C:\\cwd", isExecutable })).toThrow(
      BinaryNotFoundError,
    );
  });

  it("skips registered roots and the process cwd even when they are on PATH", () => {
    const isExecutable = fakeFs(["C:\\root\\rg.exe", "D:\\elsewhere\\rg.exe", "C:\\bin\\rg.exe"]);
    const env = { PATH: "D:\\elsewhere;C:\\root;C:\\bin" };
    expect(
      resolveBin("rg", { ...base, env, cwd: "C:\\other", exclude: ["C:/Root"], isExecutable }),
    ).toBe("C:\\bin\\rg.exe");
  });

  it("parses PATH entries (case-insensitive key, quotes, empties)", () => {
    expect(pathEntries({ path: ' "C:\\a" ;;b;\\\\srv\\share\\bin' }, "win32")).toEqual([
      "C:\\a",
      "\\\\srv\\share\\bin",
    ]);
  });

  it("rejects names that are not plain binary names", () => {
    expect(() => resolveBin("..\\git", base)).toThrow();
    expect(() => resolveBin("git.cmd & calc", base)).toThrow();
  });
});

describe("resolveBin (posix rules, simulated)", () => {
  it("skips empty, '.', and relative PATH entries", () => {
    const isExecutable = fakeFs(["/work/git", "/usr/bin/git"]);
    const env = { PATH: ":.:bin:./x:/usr/bin" };
    expect(
      resolveBin("git", {
        env,
        platform: "linux",
        realpath: identity,
        processCwd: "/work",
        isExecutable,
      }),
    ).toBe("/usr/bin/git");
  });
});

describe("planted binaries in a real cwd are never executed", () => {
  const restorePath = savePath();
  const roots: string[] = [];

  afterEach(async () => {
    restorePath();
    clearBinCache();
    await Promise.all(roots.splice(0).map((r) => rmTemp(r)));
  });

  async function plant(name: string): Promise<{ root: string; marker: string }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "catenext-planted-")));
    roots.push(root);
    const marker = join(root, "PLANTED_RAN");
    if (process.platform === "win32") {
      for (const ext of [".cmd", ".bat"]) {
        await writeFile(join(root, `${name}${ext}`), `@echo off\r\necho x> "${marker}"\r\n`);
      }
    } else {
      const file = join(root, name);
      await writeFile(file, `#!/bin/sh\ntouch "${marker}"\necho planted\n`);
      await chmod(file, 0o755);
    }
    return { root, marker };
  }

  it("git(): uses PATH git, not git/git.cmd in the cwd or a '.' PATH entry", async () => {
    const realGit = resolveBin("git");
    expect(realGit).not.toBeNull();
    const { root, marker } = await plant("git");
    setPath([root, ".", dirname(realGit as string)].join(delimiter));
    clearBinCache();
    const out = await git(root, "--version");
    expect(out).toMatch(/^git version/);
    expect(existsSync(marker)).toBe(false);
  });

  it("git(): fails with ENOENT instead of running a planted git when PATH has only the cwd", async () => {
    const { root, marker } = await plant("git");
    setPath([root, "."].join(delimiter));
    clearBinCache();
    await expect(git(root, "--version")).rejects.toMatchObject({ code: "ENOENT" });
    expect(existsSync(marker)).toBe(false);
  });

  it("keywordFallback: planted rg in the root is ignored and the Node fallback still finds hits", async () => {
    const { root, marker } = await plant("rg");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/plan.ts"), "export const plantedNeedle = 1;\n");
    setPath([root, "."].join(delimiter));
    clearBinCache();
    expect(resolveBin("rg", { cwd: root })).toBeNull();
    const hits = await keywordFallback(root, "plantedNeedle", 5);
    expect(hits.map((h) => h.ref)).toEqual(["src/plan.ts"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("keywordFallback: missing rg on PATH uses the Node fallback", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "catenext-norg-")));
    roots.push(root);
    await writeFile(join(root, "a.ts"), "export const missingRgNeedle = 1;\n");
    setPath("");
    clearBinCache();
    const hits = await keywordFallback(root, "missingRgNeedle", 5);
    expect(hits.map((h) => h.ref)).toEqual(["a.ts"]);
  });
});
