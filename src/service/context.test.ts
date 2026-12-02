import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  assertLocalRootPath,
  assertRootPathPolicy,
  manageRoots,
  nonLocalPathKind,
  registerPolyrepoRoots,
} from "./context.js";
import type { WorkflowContext } from "./types.js";

// Wrap every sync fs entry point that manage_roots/root policy can reach, so tests can prove
// that UNC/device paths are refused before the filesystem is touched.
const fsSpies = vi.hoisted(() => ({
  existsSync: vi.fn(),
  lstatSync: vi.fn(),
  statSync: vi.fn(),
  realpathSync: vi.fn(),
  realpathNative: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  fsSpies.existsSync.mockImplementation(actual.existsSync);
  fsSpies.lstatSync.mockImplementation(actual.lstatSync);
  fsSpies.statSync.mockImplementation(actual.statSync);
  fsSpies.realpathSync.mockImplementation(actual.realpathSync);
  fsSpies.realpathNative.mockImplementation(actual.realpathSync.native);
  const realpathSync = Object.assign(fsSpies.realpathSync, { native: fsSpies.realpathNative });
  const overrides = {
    existsSync: fsSpies.existsSync,
    lstatSync: fsSpies.lstatSync,
    statSync: fsSpies.statSync,
    realpathSync,
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

type ManageRootsInput = Parameters<typeof manageRoots>[1];

const allFsSpies = () => Object.values(fsSpies);
const expectNoFsAccess = () => {
  for (const spy of allFsSpies()) expect(spy).not.toHaveBeenCalled();
};

/** Backslash forms; each is also tested in forward-slash and mixed-separator spellings. */
const DEVICE_FORMS = [
  "\\\\?\\C:\\Windows",
  "\\\\?\\C:\\Users\\dev\\repo",
  "\\\\?\\UNC\\attacker\\share\\repo",
  "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1",
  "\\\\.\\C:\\work\\repo",
  "\\\\.\\pipe\\catenext",
  "\\\\.\\PhysicalDrive0",
  "\\??\\C:\\Windows",
];
const UNC_FORMS = [
  "\\\\attacker\\share",
  "\\\\attacker\\share\\repo",
  "\\\\attacker.example.com\\share\\repo",
  "\\\\host\\C$",
  "\\\\localhost\\C$\\Windows",
  "\\\\127.0.0.1\\c$\\Users\\dev",
  "\\\\wsl$\\Ubuntu\\home\\dev\\repo",
  "\\\\wsl.localhost\\Ubuntu\\home\\dev",
  "\\\\host@SSL@443\\DavWWWRoot\\repo",
  "\\\\attacker",
];

const spellings = (form: string): string[] => {
  const forward = form.replaceAll("\\", "/");
  const mixed = `${form.slice(0, 1)}/${form.slice(2)}`; // e.g. `\/host\share`
  const mixed2 = `/${form.slice(1)}`; // e.g. `/\host\share`
  return [...new Set([form, forward, mixed, mixed2, `  ${form}`])];
};
const DEVICE_INPUTS = DEVICE_FORMS.flatMap(spellings);
const UNC_INPUTS = UNC_FORMS.flatMap(spellings);
const ALL_INPUTS = [...DEVICE_INPUTS, ...UNC_INPUTS];

const deniedWith = (re: RegExp) =>
  expect.objectContaining({ code: "permission_denied", message: expect.stringMatching(re) });

beforeEach(() => {
  for (const spy of allFsSpies()) spy.mockClear();
});

describe("nonLocalPathKind (pure string classification)", () => {
  it.each(DEVICE_INPUTS)("classifies %s as device namespace", (input) => {
    expect(nonLocalPathKind(input)).toBe("device");
  });

  it.each(UNC_INPUTS)("classifies %s as UNC", (input) => {
    expect(nonLocalPathKind(input)).toBe("unc");
  });

  it.each([
    "C:\\Users\\dev\\repo",
    "C:/Users/dev/repo",
    "D:\\a\\catenext",
    "/home/dev/repo",
    "/tmp/catenext-x",
    "relative/repo",
    "./repo",
    "C:\\work\\?\\odd",
  ])("treats %s as local", (input) => {
    expect(nonLocalPathKind(input)).toBeNull();
  });
});

describe("assertRootPathPolicy rejects UNC/device paths before realpath", () => {
  const home = "C:\\Users\\dev";
  const env = {
    SystemRoot: "C:\\Windows",
    ProgramFiles: "C:\\Program Files",
    APPDATA: `${home}\\AppData\\Roaming`,
    LOCALAPPDATA: `${home}\\AppData\\Local`,
  };

  for (const platform of ["win32", "linux", "darwin"] as const) {
    describe(platform, () => {
      const policyHome = platform === "win32" ? home : "/home/dev";
      it.each(DEVICE_INPUTS)("refuses device form %s without fs access", (input) => {
        const realpath = vi.fn((p: string) => p);
        expect(() =>
          assertRootPathPolicy(input, { platform, home: policyHome, env, realpath }),
        ).toThrow(deniedWith(/device-namespace/));
        expect(realpath).not.toHaveBeenCalled();
        expectNoFsAccess();
      });

      it.each(UNC_INPUTS)("refuses UNC form %s without fs access", (input) => {
        const realpath = vi.fn((p: string) => p);
        expect(() =>
          assertRootPathPolicy(input, { platform, home: policyHome, env, realpath }),
        ).toThrow(deniedWith(/UNC\/network share/));
        expect(realpath).not.toHaveBeenCalled();
        expectNoFsAccess();
      });
    });
  }

  it("does not echo the untrusted path in the error message", () => {
    const secret = "\\\\attacker.example.com\\loot-7f3a\\repo";
    let message = "";
    try {
      assertRootPathPolicy(secret, { platform: "win32", home, env, realpath: (p) => p });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/UNC/);
    expect(message).not.toContain("attacker");
    expect(message).not.toContain("loot-7f3a");
  });

  it("refuses a local path whose canonical form lands on a share (junction/mapped target)", () => {
    const realpath = vi.fn((p: string) =>
      p.startsWith("C:\\work\\link") ? "\\\\?\\UNC\\attacker\\share\\repo" : p,
    );
    expect(() =>
      assertRootPathPolicy("C:\\work\\link\\repo", { platform: "win32", home, env, realpath }),
    ).toThrow(deniedWith(/UNC/));
  });

  it("never canonicalizes a network-hosted %APPDATA% / home while checking a local root", () => {
    const realpath = vi.fn((p: string) => p);
    const netEnv = { ...env, APPDATA: "\\\\fileserver\\profiles\\dev\\AppData\\Roaming" };
    expect(() =>
      assertRootPathPolicy("D:\\src\\repo", {
        platform: "win32",
        home: "\\\\fileserver\\home\\dev",
        env: netEnv,
        realpath,
      }),
    ).not.toThrow();
    for (const [arg] of realpath.mock.calls) expect(nonLocalPathKind(arg)).toBeNull();
  });

  it.each([
    "C:\\work\\NUL",
    "C:\\work\\con\\repo",
    "C:\\work\\COM1.txt",
    "C:\\work\\lpt\u00b9",
    "C:\\work\\aux. ",
  ])("refuses reserved Windows device name %s on win32 without fs access", (input) => {
    const realpath = vi.fn((p: string) => p);
    expect(() => assertRootPathPolicy(input, { platform: "win32", home, env, realpath })).toThrow(
      deniedWith(/reserved Windows device name/),
    );
    expect(realpath).not.toHaveBeenCalled();
  });

  it("keeps device names legal on POSIX hosts", () => {
    expect(() =>
      assertRootPathPolicy("/home/dev/code/aux", {
        platform: "linux",
        home: "/home/dev",
        env: {},
        realpath: (p) => p,
      }),
    ).not.toThrow();
  });

  it.each([
    "C:\\Users\\dev\\source\\repos\\app",
    "C:/Users/dev/source/repos/app",
    "D:\\a\\catenext\\catenext",
    "C:\\Users\\dev\\AppData\\Local\\Temp\\catenext-x",
    "C:\\work\\console\\repo",
    "C:\\work\\com10",
  ])("still allows normal win32 project root %s", (input) => {
    expect(() =>
      assertRootPathPolicy(input, { platform: "win32", home, env, realpath: (p) => p }),
    ).not.toThrow();
  });

  it("assertLocalRootPath accepts ordinary absolute paths on every platform", () => {
    expect(() => assertLocalRootPath("/home/dev/repo", { platform: "linux" })).not.toThrow();
    expect(() => assertLocalRootPath("C:\\Users\\dev\\repo", { platform: "win32" })).not.toThrow();
  });
});

describe("manageRoots add", () => {
  let tmp: string;

  const workflow = () => {
    const dirty = vi.fn();
    const project = {
      workspace_roots: [],
      permissions: [],
    } as unknown as WorkflowContext["project"];
    const wf = { project, caller: "human", dirty } as unknown as WorkflowContext;
    return { wf, dirty, project };
  };
  const add = (wf: WorkflowContext, path: string) =>
    manageRoots(wf, { action: "add", path } as ManageRootsInput);

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "catenext-roots-"));
  });
  afterEach(async () => {
    await rmTemp(tmp);
  });

  it.each(ALL_INPUTS)("refuses %s before any fs call and registers nothing", (input) => {
    const { wf, dirty, project } = workflow();
    expect(() => add(wf, input)).toThrow(deniedWith(/must be a local directory/));
    expectNoFsAccess();
    expect(dirty).not.toHaveBeenCalled();
    expect(project.workspace_roots).toEqual([]);
  });

  it("still registers a normal absolute git directory (fs spies are live)", async () => {
    const repo = join(tmp, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const { wf, dirty } = workflow();
    const out = add(wf, repo);
    expect(out.roots).toHaveLength(1);
    expect(out.roots[0]?.path).toBe(repo);
    expect(dirty).toHaveBeenCalledOnce();
    expect(fsSpies.lstatSync).toHaveBeenCalled();
    expect(fsSpies.existsSync).toHaveBeenCalled();
  });
});

describe("registerPolyrepoRoots", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "catenext-polyrepo-"));
  });

  afterEach(async () => {
    await rmTemp(tmp);
  });

  it("registers external target repos with ownerPersona and skips primary root", async () => {
    const primary = join(tmp, "api");
    const web = join(tmp, "web");
    await mkdir(join(primary, ".git"), { recursive: true });
    await mkdir(join(web, ".git"), { recursive: true });
    const dirty = vi.fn();
    const project = {
      personas: [
        { alias: "be", role: "backend", repos: [], rules: [] },
        { alias: "fe", role: "frontend", repos: [], rules: [] },
      ],
      workspace_roots: [],
      permissions: [],
    } as unknown as WorkflowContext["project"];
    const wf = { root: primary, project, caller: "human", dirty } as unknown as WorkflowContext;

    const out = registerPolyrepoRoots(wf, [
      { path: primary, ownerPersona: "be", label: "api" },
      { path: web, ownerPersona: "fe", label: "web" },
    ]);
    expect(out.roots).toHaveLength(1);
    expect(out.roots[0]).toMatchObject({ path: web, owner_persona: "fe", label: "web" });
    expect(dirty).toHaveBeenCalledOnce();
  });

  it("rejects unknown ownerPersona atomically before registering any root", async () => {
    const web = join(tmp, "web");
    const ext = join(tmp, "ext");
    await mkdir(join(web, ".git"), { recursive: true });
    await mkdir(join(ext, ".git"), { recursive: true });
    const dirty = vi.fn();
    const project = {
      personas: [{ alias: "fe", role: "frontend", repos: [], rules: [] }],
      workspace_roots: [],
      permissions: [],
    } as unknown as WorkflowContext["project"];
    const wf = { root: tmp, project, caller: "human", dirty } as unknown as WorkflowContext;

    expect(() =>
      registerPolyrepoRoots(wf, [
        { path: web, ownerPersona: "fe", label: "web" },
        { path: ext, ownerPersona: "ghost", label: "ext" },
      ]),
    ).toThrow(/Persona "ghost" tidak ditemukan/);
    expect(project.workspace_roots).toEqual([]);
    expect(dirty).not.toHaveBeenCalled();
  });
});
