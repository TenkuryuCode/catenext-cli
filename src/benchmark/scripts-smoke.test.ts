import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const benchCli = path.resolve(repoRoot, "scripts/benchmark/cli.ts");
const cliEntry = path.resolve(repoRoot, "apps/cli/dist/index.js");

let bundleDir = "";
let bundledBenchCli = "";

beforeAll(async () => {
  if (!existsSync(benchCli)) return;
  const sharedEntry = [
    path.resolve(repoRoot, "packages/shared/src/index.ts"),
    path.resolve(repoRoot, "apps/cli/src/shared/index.ts"),
  ].find((p) => existsSync(p));
  bundleDir = await realpath(await mkdtemp(path.join(tmpdir(), "catenext-bench-bundle-")));
  bundledBenchCli = path.join(bundleDir, "cli.mjs");
  await build({
    entryPoints: [
      benchCli,
      path.resolve(repoRoot, "scripts/benchmark/micro.ts"),
      path.resolve(repoRoot, "scripts/benchmark/effectiveness.ts"),
    ],
    outdir: bundleDir,
    outExtension: { ".js": ".mjs" },
    splitting: true,
    bundle: true,
    format: "esm",
    mainFields: ["module", "main"],
    platform: "node",
    target: "node22",
    ...(sharedEntry ? { alias: { "@catenext/shared": sharedEntry } } : {}),
    banner: {
      js: 'import { createRequire as __catenextCreateRequire } from "node:module"; const require = __catenextCreateRequire(import.meta.url);',
    },
  });
});

afterAll(() => rmTemp(bundleDir));

interface SmokeReport {
  suite: string;
  scales: string[];
  micro?: {
    schemaOverhead: Array<{ role: string; toolCount: number }>;
    scales: Array<{
      scale: string;
      coldStart: { totalColdStartMs: number };
      tools: Array<{ tool: string; okCalls: number }>;
    }>;
  };
  effectiveness?: {
    scales: Array<{
      scale: string;
      overall: {
        tokenSavedPct: number;
        avgTurnsSaved: number;
        mcpRecallAt5: number;
        mcpMrr: number;
        driftCatchRate: number;
      };
      categories: Array<{ category: string }>;
    }>;
  };
  baselineDiff?: {
    regressions: unknown[];
    deltas: unknown[];
  };
}

describe("scripts/benchmark smoke suite", () => {
  it.skipIf(!existsSync(benchCli))(
    "runs cli.ts --suite all --scales small --iterations 1 --json --save --baseline and cleans up temp repos",
    async () => {
      const tmpOut = await mkdtemp(path.join(tmpdir(), "catenext-smoke-out-"));
      const savedPath = path.join(tmpOut, "baseline.json");
      // Dedicated temp root for the spawned benchmark CLI so concurrently running test files
      // (benchmark.test.ts, format.test.ts, context-benchmark.test.ts) cannot pollute the leak check.
      const isolatedTmp = await mkdtemp(path.join(tmpdir(), "catenext-smoke-tmp-"));
      const childEnv = { ...process.env, TMPDIR: isolatedTmp, TMP: isolatedTmp, TEMP: isolatedTmp };

      try {
        const { stdout } = await execFileAsync(
          process.execPath,
          [
            bundledBenchCli,
            "--suite",
            "all",
            "--scales",
            "small",
            "--iterations",
            "1",
            "--cli",
            cliEntry,
            "--json",
            "--save",
            savedPath,
          ],
          { cwd: repoRoot, env: childEnv },
        );

        const report = JSON.parse(stdout) as SmokeReport;
        expect(report.suite).toBe("all");
        expect(report.scales).toEqual(["small"]);
        expect(report.micro?.schemaOverhead.map(({ role }) => role)).toEqual([
          "worker",
          "reviewer",
          "orchestrator",
          "all",
        ]);
        expect(report.micro?.scales[0]?.coldStart.totalColdStartMs).toBeGreaterThan(0);
        const tools = report.micro?.scales[0]?.tools ?? [];
        expect(tools.map(({ tool }) => tool)).toEqual(
          expect.arrayContaining(["code_map", "find_files", "symbol_references"]),
        );
        for (const tool of tools) {
          expect(tool.okCalls).toBe(1);
        }

        const evalSmall = report.effectiveness?.scales[0];
        expect(evalSmall).toBeDefined();
        expect(evalSmall?.categories.map((c) => c.category)).toEqual([
          "symbol_lookup",
          "impact_analysis",
          "decision_recall",
          "doc_section",
          "stale_worktree_drift",
        ]);
        expect(evalSmall?.overall.tokenSavedPct).toBeGreaterThan(0);
        expect(evalSmall?.overall.avgTurnsSaved).toBeGreaterThan(0);
        expect(evalSmall?.overall.mcpRecallAt5).toBeGreaterThan(0.5);
        expect(evalSmall?.overall.mcpMrr).toBeGreaterThan(0.5);
        expect(evalSmall?.overall.driftCatchRate).toBe(1);

        const savedJson = await readFile(savedPath, "utf8");
        expect(JSON.parse(savedJson)).toMatchObject({ suite: "all", scales: ["small"] });

        // Run eval-only against saved baseline and verify 0 regressions
        const { stdout: diffStdout } = await execFileAsync(
          process.execPath,
          [
            bundledBenchCli,
            "--suite",
            "eval",
            "--scales",
            "small",
            "--cli",
            cliEntry,
            "--json",
            "--baseline",
            savedPath,
          ],
          { cwd: repoRoot, env: childEnv },
        );
        const diffReport = JSON.parse(diffStdout) as SmokeReport;
        expect(diffReport.baselineDiff?.deltas.length).toBeGreaterThan(0);
        expect(diffReport.baselineDiff?.regressions).toHaveLength(0);

        const leaked = (await readdir(isolatedTmp)).filter((name) =>
          name.startsWith("catenext-bench-"),
        );
        expect(leaked).toEqual([]);
      } finally {
        await rmTemp(tmpOut);
        await rmTemp(isolatedTmp);
      }
    },
    slow(60_000),
  );
});
