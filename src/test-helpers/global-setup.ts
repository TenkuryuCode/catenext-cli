import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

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

  process.env.CATENEXT_TEST_BUNDLE = entry;

  return async () => {
    delete process.env.CATENEXT_TEST_BUNDLE;
    await rm(scratch, { recursive: true, force: true });
  };
}
