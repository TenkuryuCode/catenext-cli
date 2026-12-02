import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MASTER_MARKER, MASTER_PROMPT_FILE } from "../agents/entry-pointers.js";
import { BLOCK_END, BLOCK_START } from "../init/agents-md.js";
import { testAcl } from "../test-helpers/acl-probe.js";
import { doctorProbes } from "../test-helpers/doctor-probe.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { formatDoctorReport, runDoctor } from "./index.js";

/**
 * Uses the real default deep probe (no injected `deepProbe`): a third-party .mcp.json server is a
 * tripwire script that drops a marker file as soon as it is spawned, then exits without answering.
 */
let root: string;
let marker: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "catenext-doctor-spawn-")));
  marker = join(root, "spawned.marker");
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(
    join(root, ".catenext/config.yaml"),
    JSON.stringify({ project_id: randomUUID(), repo_name: "fixture", schema_version: 1 }),
  );
  await writeFile(join(root, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nfixture master\n`);
  await writeFile(join(root, "AGENTS.md"), `# Fixture\n\n${BLOCK_START}\nfixture\n${BLOCK_END}\n`);
  const script = join(root, "tripwire.cjs");
  await writeFile(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");\nprocess.exit(1);\n`,
  );
  await writeFile(
    join(root, ".mcp.json"),
    JSON.stringify({ mcpServers: { tripwire: { command: process.execPath, args: [script] } } }),
  );
});

afterEach(async () => {
  await rmTemp(root);
});

describe("doctor and third-party MCP servers", () => {
  it("spawns nothing from .mcp.json without --deep", async () => {
    const report = await runDoctor({ cwd: root, version: "0.10.0", ...testAcl, ...doctorProbes });
    const withFix = await runDoctor({
      cwd: root,
      version: "0.10.0",
      fix: true,
      ...testAcl,
      ...doctorProbes,
    });
    expect(existsSync(marker)).toBe(false);
    for (const r of [report, withFix])
      expect(r.checks.some(({ id }) => id.startsWith("deep."))).toBe(false);
  });

  it("with --deep reports a broken third-party server instead of a false green", async () => {
    const report = await runDoctor({
      cwd: root,
      version: "0.10.0",
      deep: true,
      ...testAcl,
      ...doctorProbes,
    });
    // Positive control: the tripwire really runs under --deep, so the test above is meaningful.
    expect(existsSync(marker)).toBe(true);
    expect(report.ok).toBe(false);
    const check = report.checks.find(({ id }) => id === "deep.mcp.tripwire");
    expect(check).toMatchObject({ status: "warning", path: ".mcp.json" });
    expect(check?.message).toContain("failed to connect");
    expect(formatDoctorReport(report)).toContain('MCP server "tripwire" failed to connect');
  });
});
