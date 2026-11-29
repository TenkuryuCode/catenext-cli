import { chmod, copyFile, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { slow } from "../test-helpers/slow.js";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

const h = createStdioHarness("catenext-mcp-launchers-");

beforeAll(() => h.setupAll({ withGitTemplate: false }));
beforeEach(() => h.setupEach());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

describe("MCP launcher stability", () => {
  it.skipIf(process.platform === "win32")(
    "writes stable ServBay/nvm Node launchers into MCP config",
    async () => {
      async function installVersionedNode(versioned: string, current: string) {
        await mkdir(dirname(versioned), { recursive: true });
        await mkdir(dirname(current), { recursive: true });
        await copyFile(process.execPath, versioned);
        await chmod(versioned, 0o755);
        await symlink(versioned, current);
      }

      const runtime = join(h.fixtureDir, "runtime");
      const servbayVersioned = join(runtime, "ServBay/package/node/24/24.21.0/bin/node");
      const servbayCurrent = join(runtime, "ServBay/package/node/current/bin/node");
      const nvmVersioned = join(runtime, "home/.nvm/versions/node/v22.11.0/bin/node");
      const nvmCurrent = join(runtime, "home/.nvm/current/bin/node");
      await installVersionedNode(servbayVersioned, servbayCurrent);
      await installVersionedNode(nvmVersioned, nvmCurrent);

      // Hide PATH executables so init must prefer the unversioned ServBay current link.
      const emptyBin = join(runtime, "empty-bin");
      await mkdir(emptyBin, { recursive: true });
      const isolatedEnv = { PATH: emptyBin };

      h.cli(["init", "--yes", "--platform", "claude-code"], undefined, {
        command: servbayVersioned,
        env: isolatedEnv,
      });
      const servbayLaunch = await h.readClaudeLaunch();
      expect(servbayLaunch.command).toBe(servbayCurrent);
      expect(servbayLaunch.command).not.toContain("24.21.0");
      expect(servbayLaunch.args[0]).toBe(await realpath(h.entry));

      await rm(join(h.root, ".mcp.json"));
      h.cli(["init", "--platform", "claude-code", "--yes"], undefined, {
        command: nvmVersioned,
        env: isolatedEnv,
      });
      const nvmLaunch = await h.readClaudeLaunch();
      expect(nvmLaunch.command).toBe(nvmCurrent);
      expect(nvmLaunch.command).not.toMatch(/v22\.11\.0/);
    },
    slow(30_000),
  );
});
