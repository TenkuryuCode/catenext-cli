import type { PlatformProbe } from "../doctor/index.js";

/**
 * Deterministic win32 host probe for tests whose subject is NOT the Windows diagnostics. Without
 * it, `runDoctor` on a real Windows runner reports whatever that machine has (git core.longpaths,
 * installed rg, readable process table), so `report.ok` depends on the runner. Pair with
 * `testAcl` (state-file ACLs). Ignored on non-win32 platforms.
 */
const GIT = "C:\\fixture\\git\\git.exe";
const RG = "C:\\fixture\\tools\\rg.exe";

export const healthyWin32Probe: PlatformProbe = {
  nodeVersion: "v22.16.0",
  bin: {
    env: { Path: "C:\\fixture\\git;C:\\fixture\\tools" },
    isExecutable: (p: string) => p === GIT || p === RG,
    processCwd: "C:\\fixture\\cwd",
    realpath: (p: string) => p,
  },
  exec: async (file, args) => {
    if (args[0] === "--version") return `${file === RG ? "ripgrep" : "git version"} 0.0.0`;
    if (file === GIT && args.join(" ") === "config --get core.longpaths") return "true";
    return null;
  },
};

/** Spread into `runDoctor` options (with `testAcl`) for deterministic win32 diagnostics. */
export const doctorProbes = { probe: healthyWin32Probe } as const;

/** Findings whose status comes from the machine, not from the code under test. */
export function isHostDependentCheck(id: string): boolean {
  return id.startsWith("win32.") || id === "sqlite.permissions" || id === "sqlite.dir_permissions";
}

/**
 * Checks that make a real-process doctor report fail for reasons that are about the runner
 * (win32 warnings: longpaths, ACLs). On other platforms nothing is excluded.
 */
export function blockingChecks(
  checks: ReadonlyArray<{ id: string; status: string }>,
  platform: NodeJS.Platform = process.platform,
): Array<{ id: string; status: string }> {
  return checks.filter(
    ({ id, status }) =>
      (status === "error" || status === "warning") &&
      !(platform === "win32" && status === "warning" && isHostDependentCheck(id)),
  );
}
