import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { rmTemp } from "./rm-temp.js";

function resolveSharedEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../../../packages/shared/src/index.ts"),
    resolve(here, "../../shared/src/index.ts"),
  ];
  const shared = candidates.find((p) => existsSync(p));
  if (!shared) throw new Error("Source @catenext/shared tidak ditemukan.");
  return shared;
}

export default async function setup(): Promise<() => Promise<void>> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "catenext-vitest-bundle-")));
  // Simulate an npx cache to catch regressions that launch npx from generated MCP entries.
  const bundleDir = join(scratch, "_npx", "launcher");
  await mkdir(bundleDir, { recursive: true });
  const entry = join(bundleDir, "catenext.mjs");

  await build({
    entryPoints: [fileURLToPath(new URL("../index.ts", import.meta.url))],
    outfile: entry,
    bundle: true,
    format: "esm",
    mainFields: ["module", "main"],
    platform: "node",
    target: "node22",
    alias: {
      "@catenext/shared": resolveSharedEntry(),
    },
    banner: {
      js: 'import { createRequire as __catenextCreateRequire } from "node:module"; const require = __catenextCreateRequire(import.meta.url);',
    },
  });

  const prevSkipWin32Probes = process.env.CATENEXT_TEST_SKIP_WIN32_PROBES;
  process.env.CATENEXT_TEST_BUNDLE = entry;
  // Skip redundant default win32 icacls/whoami/PowerShell spawns in temp DB & lock tests;
  // tests that inject explicit probes (aclProbe / processInfo) still exercise those paths.
  process.env.CATENEXT_TEST_SKIP_WIN32_PROBES = "1";

  return async () => {
    delete process.env.CATENEXT_TEST_BUNDLE;
    if (prevSkipWin32Probes === undefined) {
      delete process.env.CATENEXT_TEST_SKIP_WIN32_PROBES;
    } else {
      process.env.CATENEXT_TEST_SKIP_WIN32_PROBES = prevSkipWin32Probes;
    }
    await rmTemp(scratch);
  };
}
