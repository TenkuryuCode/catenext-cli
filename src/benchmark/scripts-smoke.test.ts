import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const tsxImport = import.meta.resolve("tsx");
const benchCli = path.resolve(repoRoot, "scripts/benchmark/cli.ts");
const cliEntry = path.resolve(repoRoot, "apps/cli/dist/index.js");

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
      const beforeBenchDirs = new Set(
        (await readdir(tmpdir())).filter((name) => name.startsWith("catenext-bench-")),
      );

      try {
        const { stdout } = await execFileAsync(
          process.execPath,
          [
            "--import",
            tsxImport,
            benchCli,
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
          { cwd: repoRoot },
        );

        const report = JSON.parse(stdout) as SmokeReport;
        expect(report.suite).toBe("all");
        expect(report.scales).toEqual(["small"]);
        expect(report.micro?.schemaOverhead).toHaveLength(3);
        expect(report.micro?.scales[0]?.coldStart.totalColdStartMs).toBeGreaterThan(0);
        for (const tool of report.micro?.scales[0]?.tools ?? []) {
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
            "--import",
            tsxImport,
            benchCli,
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
          { cwd: repoRoot },
        );
        const diffReport = JSON.parse(diffStdout) as SmokeReport;
        expect(diffReport.baselineDiff?.deltas.length).toBeGreaterThan(0);
        expect(diffReport.baselineDiff?.regressions).toHaveLength(0);

        const afterBenchDirs = (await readdir(tmpdir())).filter(
          (name) => name.startsWith("catenext-bench-") && !beforeBenchDirs.has(name),
        );
        expect(afterBenchDirs).toEqual([]);
      } finally {
        await rm(tmpOut, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
