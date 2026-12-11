import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as yamlStringify } from "yaml";
import { indexProjectGraph } from "../db/graph-index.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { stripAnsi } from "../ui/index.js";
import { type BenchmarkReport, formatBenchmarkReport } from "./index.js";

const exec = promisify(execFile);
const CLI_DIST = path.resolve(import.meta.dirname, "../../dist/index.js");
const tempDirs: string[] = [];

afterEach(async () => {
  delete process.env.NO_COLOR;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rmTemp(dir);
  }
});

function sampleReport(verdict: BenchmarkReport["verdict"] = "strong"): BenchmarkReport {
  return {
    root: "/tmp/sample-repo",
    repoName: "sample-repo",
    iterations: 3,
    tools: [
      {
        tool: "session_brief",
        calls: 3,
        okCalls: 3,
        p50Ms: 1.2,
        p95Ms: 2.4,
        avgBytes: 420,
        avgTokens: 105,
        baselineTokens: 1050,
        savedPct: 90,
      },
      {
        tool: "get_project_board",
        calls: 3,
        okCalls: 3,
        p50Ms: 0.8,
        p95Ms: 1.5,
        avgBytes: 300,
        avgTokens: 75,
        baselineTokens: 500,
        savedPct: 85,
      },
    ],
    totalMcpTokens: 180,
    totalBaselineTokens: 1550,
    totalSavedPct: 88.4,
    verdict,
  };
}

async function createCliTempRepo(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "catenext-bench-cli-"));
  tempDirs.push(root);
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "CliBench",
    repo_name: "cli-bench",
  });
  await mkdir(path.join(root, ".catenext"), { recursive: true });
  await writeFile(path.join(root, ".catenext", "config.yaml"), yamlStringify(config), "utf8");
  await writeFile(path.join(root, "AGENTS.md"), "# Agents\nRules.\n".repeat(10), "utf8");
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");
  const human = new LocalService(root, config, "human");
  await human.callTool("upsert_persona", { alias: "dx", role: "dx", repos: ["cli-bench"] });
  await indexProjectGraph(human.stateFile, config.project_id, root);
  return root;
}

describe("formatBenchmarkReport", () => {
  it("renders required columns and maps verdict badges", () => {
    const strong = formatBenchmarkReport(sampleReport("strong"), { color: false });
    for (const col of [
      "TOOL",
      "CALLS",
      "P50 (ms)",
      "P95 (ms)",
      "AVG TOKENS",
      "BASELINE",
      "SAVED",
    ]) {
      expect(strong).toContain(col);
    }
    expect(strong).toContain("session_brief");
    expect(strong).toContain("✓ strong");

    const moderate = formatBenchmarkReport(sampleReport("moderate"), { color: false });
    expect(moderate).toContain("! moderate");

    const low = formatBenchmarkReport(sampleReport("low"), { color: false });
    expect(low).toContain("✗ low");
  });

  it("respects NO_COLOR and --json color suppression", () => {
    process.env.NO_COLOR = "1";
    const noColorOut = formatBenchmarkReport(sampleReport("strong"));
    expect(noColorOut).toBe(stripAnsi(noColorOut));

    delete process.env.NO_COLOR;
    const jsonModeOut = formatBenchmarkReport(sampleReport("strong"), { color: true, json: true });
    expect(jsonModeOut).toBe(stripAnsi(jsonModeOut));
  });
});

describe("catenext benchmark CLI", () => {
  it("outputs compact single-line JSON with --json and stays read-only without --save", async () => {
    const root = await createCliTempRepo();
    const { stdout } = await exec(
      "node",
      [CLI_DIST, "benchmark", "--root", root, "--iterations", "1", "--json"],
      { env: { ...process.env, NO_COLOR: "1" } },
    );

    const trimmed = stdout.trim();
    expect(trimmed.includes("\n")).toBe(false);
    const parsed = JSON.parse(trimmed) as BenchmarkReport;
    expect(parsed.repoName).toBe("cli-bench");
    expect(parsed.iterations).toBe(1);
    expect(parsed.tools).toHaveLength(5);
    expect(existsSync(path.join(root, ".catenext", "benchmarks", "latest.json"))).toBe(false);
  });

  it("supports --pretty and --save [path] without polluting --json stdout", async () => {
    const root = await createCliTempRepo();
    const customPath = path.join(root, "out", "bench.json");
    const { stdout } = await exec("node", [
      CLI_DIST,
      "benchmark",
      "--root",
      root,
      "--iterations",
      "1",
      "--json",
      "--pretty",
      "--save",
      customPath,
    ]);

    expect(stdout).toContain('\n  "repoName": "cli-bench"');
    const parsed = JSON.parse(stdout) as BenchmarkReport;
    const saved = JSON.parse(await readFile(customPath, "utf8")) as BenchmarkReport;
    expect(saved).toEqual(parsed);
  });

  it("rejects out-of-range --iterations values", async () => {
    const root = await createCliTempRepo();
    await expect(
      exec("node", [CLI_DIST, "benchmark", "--root", root, "--iterations", "0"]),
    ).rejects.toThrow(/between 1 and 100/);
  });
});
