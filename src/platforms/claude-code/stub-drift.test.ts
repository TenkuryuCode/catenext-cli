import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderOrchestratorStub, renderSubagent } from "../../agents/subagents.js";
import { generateStackPersonas } from "../../init/seed.js";
import { adel } from "../test-helpers.js";
import { inspectClaudeStubDrift, stubDriftIssues } from "./verify.js";

const ctx = { stack: ["ts"], personas: [adel] };
const refs = [{ alias: adel.alias, role: adel.role }];

async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "stub-drift-"));
  await mkdir(join(root, ".claude", "agents"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(root, ".claude", "agents", name), body);
  }
  return root;
}

describe("claude-code stub drift", () => {
  it("new stubs carry a version + body-hash marker and verify clean", async () => {
    const md = renderSubagent(adel, ctx, "claude-code");
    expect(md).toMatch(/^<!-- catenext:version \S+ body:[0-9a-f]{12} -->$/m);
    const root = await fixture({
      [`${adel.alias}.md`]: md,
      "orchestrator.md": renderOrchestratorStub(ctx, "claude-code"),
    });
    const line = await inspectClaudeStubDrift(root, refs, md.match(/version (\S+)/)?.[1]);
    expect(line?.ok).toBe(true);
  });

  it("flags old stubs (no model, no marker) as drift with a fix hint", async () => {
    const old = [
      "---",
      `name: ${adel.alias}`,
      'description: "Catenext persona"',
      "disallowedTools: Edit",
      "---",
      "<!-- catenext:persona -->",
      "",
      "body",
    ].join("\n");
    const root = await fixture({ [`${adel.alias}.md`]: old });
    const line = await inspectClaudeStubDrift(root, refs, "1.0.0");
    expect(line?.ok).toBe(false);
    expect(line?.hint).toContain("model");
    expect(line?.hint).toContain("penanda versi");
    expect(line?.hint).toContain("catenext sync --fix");
  });

  it("flags version mismatch and edited body", () => {
    const md = renderSubagent(adel, ctx, "claude-code");
    const opts = { alias: adel.alias, isOrchestrator: false, cliVersion: "9.9.9" };
    expect(stubDriftIssues("f", md, opts).join()).toContain("CLI v9.9.9");
    const edited = md.replace("## Boundaries", "## Boundaries\n\n- hand edit");
    const v = md.match(/catenext:version (\S+)/)?.[1] ?? "";
    expect(stubDriftIssues("f", edited, { ...opts, cliVersion: v }).join()).toContain("hash");
  });

  it("CRLF checkouts (autocrlf) report no drift for persona + orchestrator stubs", async () => {
    const md = renderSubagent(adel, ctx, "claude-code");
    const crlf = (t: string) => t.replace(/\n/g, "\r\n");
    const root = await fixture({
      [`${adel.alias}.md`]: crlf(md),
      "orchestrator.md": crlf(renderOrchestratorStub(ctx, "claude-code")),
    });
    const line = await inspectClaudeStubDrift(root, refs, md.match(/version (\S+)/)?.[1]);
    expect(line?.ok).toBe(true);
  });

  it("claude-code orchestrator stub includes create_tasks target-location and GRAPH_HINTS brief contract", () => {
    const orch = renderOrchestratorStub(ctx, "claude-code");
    expect(orch).toContain("create_tasks");
    expect(orch).toContain("code_map");
    expect(orch).toContain("scope_files");
    expect(orch).toContain("GRAPH_HINTS");
  });

  it("stack-generated personas render drift-free Claude Code stubs with clean-code rules", async () => {
    const stackPersonas = generateStackPersonas({
      targets: ["web", "api", "apk"],
      stack: ["nextjs", "hono", "expo"],
      layout: "monorepo",
    }).map((p) => ({ ...p, scope: "project" as const }));
    const stackCtx = { stack: ["nextjs", "hono", "expo"], personas: stackPersonas };
    const files: Record<string, string> = {
      "orchestrator.md": renderOrchestratorStub(stackCtx, "claude-code"),
    };
    let cliVersion: string | undefined;
    for (const p of stackPersonas) {
      const md = renderSubagent(p, stackCtx, "claude-code");
      expect(md).toMatch(/^<!-- catenext:version \S+ body:[0-9a-f]{12} -->$/m);
      cliVersion ??= md.match(/catenext:version (\S+)/)?.[1];
      files[`${p.alias}.md`] = md;
    }
    const dir = await fixture(files);
    const line = await inspectClaudeStubDrift(
      dir,
      stackPersonas.map((p) => ({ alias: p.alias, role: p.role })),
      cliVersion,
    );
    expect(line?.ok).toBe(true);
  });
});
