import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  hasVersionedSegment,
  isCmdShim,
  nodeLauncherWarning,
  stableNodeCommand,
  stableScriptPath,
} from "./node-command.js";

const SERVBAY = resolve("/Applications/ServBay/package/node/24/24.21.0/bin/node");

describe("stableNodeCommand", () => {
  it("menulis `node` jika node pertama di PATH adalah binary yang sama", () => {
    const binDir = resolve("/Applications/ServBay/bin");
    const binNode = join(binDir, "node");
    const real = (p: string) => (p === binNode ? SERVBAY : p);
    const exec = (p: string) => p === binNode;
    expect(
      stableNodeCommand(SERVBAY, [resolve("/usr/sbin"), binDir].join(delimiter), real, exec),
    ).toBe("node");
  });

  it("tetap path absolut jika node di PATH adalah binary lain", () => {
    const localBin = resolve("/usr/local/bin");
    const exec = (p: string) => p === join(localBin, "node");
    expect(stableNodeCommand(SERVBAY, localBin, (p) => p, exec)).toBe(SERVBAY);
  });

  it("uses a verified ServBay current link without relying on PATH", () => {
    const current = resolve("/Applications/ServBay/package/node/current/bin/node");
    const localBin = resolve("/usr/local/bin");
    const old = join(localBin, "node");
    const real = (p: string) => (p === current ? SERVBAY : p);
    expect(stableNodeCommand(SERVBAY, localBin, real, (p) => [current, old].includes(p))).toBe(
      current,
    );
    expect(
      stableNodeCommand(
        SERVBAY,
        undefined,
        (p) => p,
        (p) => p === current,
      ),
    ).toBe(SERVBAY);
    expect(stableNodeCommand(SERVBAY, undefined, real, () => false)).toBe(SERVBAY);
  });

  it("does not hide a pinned nvm executable or skip the first PATH executable", () => {
    const nvm = resolve("/home/test/.nvm/versions/node/v22.11.0/bin/node");
    const usrBin = resolve("/usr/bin");
    const testBin = resolve("/home/test/bin");
    const exec = (p: string) => [nvm, join(usrBin, "node"), join(testBin, "node")].includes(p);
    const real = (p: string) => (p === join(testBin, "node") ? nvm : p);
    expect(stableNodeCommand(nvm, dirname(nvm), real, exec)).toBe(nvm);
    expect(stableNodeCommand(nvm, [usrBin, testBin].join(delimiter), real, exec)).toBe(nvm);
    expect(stableNodeCommand(nvm, testBin, real, exec)).toBe("node");
    expect(nodeLauncherWarning(nvm)).toContain("--mcp-command");
    expect(nodeLauncherWarning(resolve("/home/test/.nvm/current/bin/node"))).toBeNull();
    expect(nodeLauncherWarning("node")).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "verifies executable files and real symlinks",
    async () => {
      const dir = mkdtempSync(join(realpathSync(tmpdir()), "catenext-node-"));
      try {
        const target = join(dir, "versions/node/v22.11.0/bin/node");
        const currentDir = join(dir, "current");
        const current = join(currentDir, "bin/node");
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        symlinkSync(dirname(dirname(target)), currentDir, "dir");
        expect(stableNodeCommand(target, undefined)).toBe(current);
        chmodSync(target, 0o644);
        expect(stableNodeCommand(target, undefined)).toBe(target);
        rmSync(target);
        mkdirSync(target);
        expect(stableNodeCommand(target, undefined)).toBe(target);
      } finally {
        await rmTemp(dir);
      }
    },
  );

  it("tetap path absolut jika node tidak ada di PATH", () => {
    expect(
      stableNodeCommand(
        SERVBAY,
        "/usr/bin",
        (p) => p,
        () => false,
      ),
    ).toBe(SERVBAY);
    expect(
      stableNodeCommand(
        SERVBAY,
        undefined,
        (p) => p,
        () => false,
      ),
    ).toBe(SERVBAY);
  });
});

describe("hasVersionedSegment", () => {
  it("mengenali folder berversi", () => {
    expect(hasVersionedSegment(SERVBAY)).toBe(true);
    expect(hasVersionedSegment("/Users/a/.nvm/versions/node/v22.11.0/bin/node")).toBe(true);
    expect(hasVersionedSegment("/usr/local/bin/node")).toBe(false);
  });
});

describe("isCmdShim", () => {
  it("rejects .cmd/.bat on any platform", () => {
    expect(isCmdShim("C:\\Users\\a b\\AppData\\Roaming\\npm\\catenext.cmd", "darwin")).toBe(true);
    expect(isCmdShim("run.BAT", "linux")).toBe(true);
  });
  it("rejects bare npm-style names on win32 only", () => {
    for (const name of ["npx", "pnpm", "npm", "yarn", "catenext", "NPX"]) {
      expect(isCmdShim(name, "win32")).toBe(true);
      expect(isCmdShim(name, "linux")).toBe(false);
    }
  });
  it("accepts node.exe and absolute node paths", () => {
    expect(isCmdShim("C:\\Program Files\\nodejs\\node.exe", "win32")).toBe(false);
    expect(isCmdShim("node", "win32")).toBe(false);
  });
});

describe("stableScriptPath", () => {
  it("resolves versioned ServBay and nvm script paths to current symlink when available", () => {
    const servbayScript = resolve(
      "/Applications/ServBay/package/node/24/24.21.0/lib/node_modules/catenext/dist/index.js",
    );
    const servbayCurrent = resolve(
      "/Applications/ServBay/package/node/current/lib/node_modules/catenext/dist/index.js",
    );
    expect(
      stableScriptPath(
        servbayScript,
        (p) => (p === servbayCurrent ? servbayScript : p),
        (p) => p === servbayCurrent,
      ),
    ).toBe(servbayCurrent);

    const nvmScript = resolve(
      "/home/test/.nvm/versions/node/v22.11.0/lib/node_modules/catenext/dist/index.js",
    );
    const nvmCurrent = resolve("/home/test/.nvm/current/lib/node_modules/catenext/dist/index.js");
    expect(
      stableScriptPath(
        nvmScript,
        (p) => (p === nvmCurrent ? nvmScript : p),
        (p) => p === nvmCurrent,
      ),
    ).toBe(nvmCurrent);
  });

  it("keeps relative or unpinned script paths unchanged", () => {
    expect(stableScriptPath("cli.js")).toBe("cli.js");
    expect(
      stableScriptPath(
        resolve("/repo/apps/cli/dist/index.js"),
        (p) => p,
        () => true,
      ),
    ).toBe(resolve("/repo/apps/cli/dist/index.js"));
  });
});
