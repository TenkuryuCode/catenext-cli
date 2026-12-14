import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planSubagents } from "../../agents/subagents.js";
import type { PersonaItem } from "../types.js";
import { detectInstalledOpenCodeVersion, OPENCODE_VERSION_ENV } from "./version.js";

const personas: PersonaItem[] = [
  { alias: "be", role: "backend", rules: ["Own API"], repos: [], scope: "project" },
];

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "catenext-opencode-version-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("detectInstalledOpenCodeVersion", () => {
  it("prefers the env override without probing", async () => {
    const root = await tempDir();
    expect(
      await detectInstalledOpenCodeVersion(root, { env: { [OPENCODE_VERSION_ENV]: " 2.0.1 " } }),
    ).toBe("2.0.1");
  });

  it("returns undefined when opencode is not on PATH", async () => {
    const root = await tempDir();
    expect(await detectInstalledOpenCodeVersion(root, { env: { PATH: "" } })).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("parses the version printed by the binary", async () => {
    const root = await tempDir();
    const bin = await tempDir();
    const exe = join(bin, "opencode");
    await writeFile(exe, '#!/bin/sh\necho "opencode v2.3.4"\n');
    await chmod(exe, 0o755);
    expect(
      await detectInstalledOpenCodeVersion(root, { env: { PATH: bin }, timeoutMs: 20_000 }),
    ).toBe("2.3.4");
  });

  it.skipIf(process.platform === "win32")("ignores a binary planted inside the repo", async () => {
    const root = await tempDir();
    const bin = join(root, "bin");
    await mkdir(bin);
    const exe = join(bin, "opencode");
    await writeFile(exe, '#!/bin/sh\necho "2.0.0"\n');
    await chmod(exe, 0o755);
    expect(
      await detectInstalledOpenCodeVersion(root, { env: { PATH: bin }, timeoutMs: 20_000 }),
    ).toBeUndefined();
  });
});

describe("planSubagents OpenCode version wiring", () => {
  async function stubFor(opts: Parameters<typeof planSubagents>[4]): Promise<string> {
    const root = await tempDir();
    const { edits } = await planSubagents(root, personas, ["opencode"], {}, opts);
    const stub = edits.find((e) => e.path.endsWith("be.md"))?.after;
    if (!stub) throw new Error("missing be stub");
    return stub;
  }

  it("renders V2 permissions when the installed version is 2.x", async () => {
    const stub = await stubFor({ opencodeVersion: "2.0.0" });
    expect(stub).toContain("permissions:");
    expect(stub).not.toMatch(/^permission:/m);
  });

  it("keeps V1 by default and for 1.x", async () => {
    const v1 = await stubFor({});
    expect(v1).not.toContain("permissions:");
    expect(await stubFor({ opencodeVersion: "1.19.6" })).toBe(v1);
  });

  it("uses the env override when detection is enabled (tests default to V1)", async () => {
    expect(await stubFor({ detectOpenCodeVersion: true })).toBe(await stubFor({}));
  });
});
