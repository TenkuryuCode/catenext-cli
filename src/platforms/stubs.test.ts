import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  planSubagents,
  renderCodexOrchestrator,
  renderCodexSubagent,
  renderOrchestratorAgent,
  renderOrchestratorStub,
  renderSubagent,
  SUBAGENT_MARKER,
} from "../agents/subagents.js";
import { applyFileEdits, planRemove } from "../init/maintenance.js";
import { renderCodexOrchestratorToml } from "./codex.js";
import { adel, bodyOf, IMPLEMENTER_TOOLS, READ_ONLY_TOOLS } from "./test-helpers.js";

describe("subagent persona", () => {
  it("renders alias, role, rules and the execution-only contract", () => {
    const md = renderSubagent(adel);
    expect(md.startsWith("---\nname: adel\n")).toBe(true);
    expect(md).toContain(SUBAGENT_MARKER);
    expect(md).toContain("**adel** (role: backend)");
    expect(md).toContain("- Hanya apps/api");
    expect(md).toContain("Owned repos: `be`");
    expect(md).toContain("Stack:");
    expect(md).toContain("The orchestrator's message is your whole brief.");
    expect(md).toContain("## 2. Decisions (backend)");
    expect(md).toContain("- Never: unrequested dependencies");
    expect(md).toContain("Do not run `catenext`");
    expect(md).toContain("REPORT:");
    expect(md).toContain("ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>");
    for (const gone of [
      "agent_alias",
      "claim_task",
      "complete_handoff",
      "--lease",
      "--create-worktree",
      "get_ready_tasks",
    ]) {
      expect(md).not.toContain(gone);
    }
  });

  it("renders the start → brief → record delegation loop in orchestrator stubs", () => {
    const ctx = { stack: ["ts"], personas: [adel] };
    const stubs = {
      opencode: renderOrchestratorAgent(ctx),
      claude: renderOrchestratorStub(ctx, "claude-code"),
      codex: renderCodexOrchestrator(ctx),
    };
    for (const text of Object.values(stubs)) {
      expect(text).toContain("catenext task start <id>");
      expect(text).toContain("catenext task brief <id>");
      expect(text).toContain("catenext task record <id>");
      expect(text).toContain("search_context");
      expect(text).toContain("RULES");
      expect(text).toContain("REPORT");
      expect(text).toContain("runtime.platform");
      expect(text).toContain("personas[].platform_models");
      expect(text).toContain("Catenext manages none");
      expect(text).not.toContain("WORKTREE");
      expect(text).not.toContain("Isolation (epic)");
    }
    expect(stubs.codex).not.toContain("\nmodel =");
    const withModel = renderCodexOrchestratorToml(ctx, "ts", "gpt-5");
    expect(withModel).toContain('model = "gpt-5"');
  });

  it("enriches cursor / antigravity / codex with native conventions", () => {
    const cursor = renderSubagent(adel, { stack: ["node"], personas: [adel] }, "cursor");
    expect(cursor).toContain("model: inherit");
    expect(cursor).not.toContain("readonly: true");
    expect(cursor).toContain(SUBAGENT_MARKER);

    const anti = renderSubagent(adel, { stack: ["node"], personas: [adel] }, "antigravity");
    expect(anti).toContain("model: inherit");
    expect(anti).toContain("subagent: true");
    expect(anti).toContain("mainAgent: false");
    expect(anti).toContain("tools: [read_file, write_file, edit_file, run_command, send_message]");
    expect(anti).not.toContain("inheritMcp:");
    expect(anti).toContain("commandExecutionPolicy: auto");
    expect(anti).not.toContain("disallowedTools:");

    const reviewer = {
      alias: "reviewer",
      role: "reviewer",
      rules: ["Review PRs"],
      repos: [],
      scope: "project" as const,
    };
    const antiReviewer = renderSubagent(
      reviewer,
      { stack: ["node"], personas: [adel, reviewer] },
      "antigravity",
    );
    expect(antiReviewer).toContain("tools: [read_file, run_command, send_message]");
    expect(antiReviewer).toContain("commandExecutionPolicy: sandbox");
    expect(antiReviewer).not.toContain("disallowedTools:");
    expect(antiReviewer).toContain("Do not edit files");
    expect(antiReviewer).not.toContain("review_pull_request");
    expect(antiReviewer).not.toContain("claim_task");

    const customReviewer = renderSubagent(
      {
        alias: "qa-rev",
        role: "reviewer",
        rules: ["Review PRs"],
        repos: [],
        scope: "project" as const,
      },
      { stack: ["node"], personas: [adel, reviewer] },
      "claude-code",
    );
    expect(customReviewer).toContain("Do not edit files");
    expect(bodyOf(customReviewer)).not.toContain("claim_task");

    const scribe = {
      alias: "scribe",
      role: "docs",
      rules: ["Keep docs tidy"],
      repos: [],
      scope: "project" as const,
    };
    const antiScribe = renderSubagent(
      scribe,
      { stack: ["node"], personas: [adel, reviewer, scribe] },
      "antigravity",
    );
    expect(antiScribe).toContain("tools: [read_file, run_command, send_message]");
    expect(antiScribe).not.toContain("disallowedTools:");
    expect(antiScribe).not.toContain("save_document");
    expect(antiScribe).not.toContain("--create-worktree");

    const codex = renderCodexSubagent(adel, { stack: ["node"], personas: [adel] });
    expect(codex).toContain(`# ${SUBAGENT_MARKER}`);
    expect(codex).toContain('name = "adel"');
    expect(codex).toContain('sandbox_mode = "workspace-write"');
    expect(codex).toContain("developer_instructions = ");
    expect(codex).toContain("Hanya apps/api");

    const codexReviewer = renderCodexSubagent(reviewer, {
      stack: ["node"],
      personas: [adel, reviewer],
    });
    expect(codexReviewer).toContain('sandbox_mode = "read-only"');

    const codexScribe = renderCodexSubagent(scribe, {
      stack: ["node"],
      personas: [adel, reviewer, scribe],
    });
    expect(codexScribe).toContain('sandbox_mode = "read-only"');
  });

  it("emits platform-native permission/tool frontmatter for opencode, claude-code, and vscode", () => {
    const reviewer = {
      alias: "reviewer",
      role: "reviewer",
      rules: ["Review PRs"],
      repos: [],
      scope: "project" as const,
    };
    const scribe = {
      alias: "scribe",
      role: "docs",
      rules: ["Keep docs tidy"],
      repos: [],
      scope: "project" as const,
    };
    const ctx = { stack: ["node"], personas: [adel, reviewer, scribe] };

    // opencode
    const ocImpl = renderSubagent(adel, ctx, "opencode");
    expect(ocImpl).toContain("mode: subagent");
    expect(ocImpl).toContain("permission:\n  edit: allow");
    expect(ocImpl).not.toContain("bash: deny");
    expect(ocImpl).toContain(SUBAGENT_MARKER);

    const ocReviewer = renderSubagent(reviewer, ctx, "opencode");
    expect(ocReviewer).toContain("mode: subagent");
    expect(ocReviewer).toContain(
      'permission:\n  edit: deny\n  bash: allow\ntools:\n  "catenext_*": false',
    );

    const ocScribe = renderSubagent(scribe, ctx, "opencode");
    expect(ocScribe).toContain("mode: subagent");
    expect(ocScribe).toContain(
      'permission:\n  edit: deny\n  bash: allow\ntools:\n  "catenext_*": false',
    );

    const ocOrchStub = renderOrchestratorStub(ctx, "opencode");
    expect(ocOrchStub).not.toContain("mode: subagent");
    expect(ocOrchStub).not.toContain("permission:");

    // cursor read/verify readonly
    const cursorReviewer = renderSubagent(reviewer, ctx, "cursor");
    expect(cursorReviewer).toContain("model: inherit\nreadonly: true\n---");
    const cursorScribe = renderSubagent(scribe, ctx, "cursor");
    expect(cursorScribe).toContain("model: inherit\nreadonly: true\n---");
    const cursorOrchStub = renderOrchestratorStub(ctx, "cursor");
    expect(cursorOrchStub).not.toContain("readonly: true");

    // claude-code
    const ccImpl = renderSubagent(adel, ctx, "claude-code");
    expect(ccImpl).toContain(`\ntools: ${IMPLEMENTER_TOOLS}\n`);
    expect(ccImpl).toContain(SUBAGENT_MARKER);

    const ccReviewer = renderSubagent(reviewer, ctx, "claude-code");
    expect(ccReviewer).toContain(`\ntools: ${READ_ONLY_TOOLS}\n`);

    const ccScribe = renderSubagent(scribe, ctx, "claude-code");
    expect(ccScribe).toContain(`\ntools: ${READ_ONLY_TOOLS}\n`);

    // vscode
    const vsImpl = renderSubagent(adel, ctx, "vscode");
    expect(vsImpl).toContain("tools: ['read', 'edit', 'search', 'execute']");
    expect(vsImpl).toContain(SUBAGENT_MARKER);

    const vsReviewer = renderSubagent(reviewer, ctx, "vscode");
    expect(vsReviewer).toContain("tools: ['read', 'search', 'execute']");

    const vsScribe = renderSubagent(scribe, ctx, "vscode");
    expect(vsScribe).toContain("tools: ['read', 'search', 'execute']");

    const vsOrchStub = renderOrchestratorStub(ctx, "vscode");
    expect(vsOrchStub).toContain(
      "tools: ['agent', 'read', 'edit', 'search', 'execute', 'web', 'catenext/*']",
    );
    expect(vsOrchStub).not.toContain("\nmodel:");
  });

  it("membuat, memperbarui, menghapus file Catenext saja, dan tidak menimpa file manusia", async () => {
    const root = await mkdtemp(join(tmpdir(), "catenext-sub-"));
    await mkdir(join(root, ".claude", "agents"), { recursive: true });
    await writeFile(join(root, ".claude", "agents", "citra.md"), "subagent buatan sendiri\n");

    const first = await planSubagents(root, [
      adel,
      { alias: "citra", role: "architect", rules: [], repos: [], scope: "project" },
    ]);
    expect(first.skipped).toEqual([join(".claude", "agents", "citra.md")]);
    await applyFileEdits(root, first.edits);
    expect(await readFile(join(root, ".claude", "agents", "adel.md"), "utf8")).toContain("adel");
    expect(await readFile(join(root, ".claude", "agents", "citra.md"), "utf8")).toBe(
      "subagent buatan sendiri\n",
    );

    // Refresh orchestrator for adel-only, then idempotent.
    const mid = await planSubagents(root, [adel]);
    expect(mid.edits.map((e) => e.path)).toContain(join(".claude", "agents", "orchestrator.md"));
    await applyFileEdits(root, mid.edits);
    expect((await planSubagents(root, [adel])).edits).toEqual([]);
    const gone = await planSubagents(root, []);
    expect(gone.edits.map((e) => e.path).sort()).toEqual([
      join(".claude", "agents", "adel.md"),
      join(".claude", "agents", "orchestrator.md"),
    ]);
    expect(gone.edits.find((e) => e.path.endsWith("adel.md"))?.after).toBeNull();

    // remove ikut membersihkan subagent buatan Catenext.
    const removed = await planRemove({ root, all: false });
    expect(removed.map((e) => e.path)).toContain(join(".claude", "agents", "adel.md"));
    expect(removed.map((e) => e.path)).not.toContain(join(".claude", "agents", "citra.md"));
  });

  it("does not fall back to .claude/agents for vscode; writes Copilot stubs under .github/agents", async () => {
    const root = await mkdtemp(join(tmpdir(), "catenext-sub-nofallback-"));
    const vscode = await planSubagents(root, [adel], ["vscode"]);
    expect(vscode.edits.map((e) => e.path).sort()).toEqual([
      join(".github", "agents", "adel.md"),
      join(".github", "agents", "orchestrator.md"),
    ]);
    expect(vscode.skipped).toEqual([]);
    await applyFileEdits(root, vscode.edits);
    expect(await readFile(join(root, ".github", "agents", "adel.md"), "utf8")).toContain(
      "name: adel",
    );

    const codex = await planSubagents(root, [adel], ["codex"]);
    expect(codex.edits.map((e) => e.path).sort()).toEqual([
      join(".codex", "agents", "adel.toml"),
      join(".codex", "agents", "orchestrator.toml"),
    ]);
    await applyFileEdits(root, codex.edits);
    expect(await readFile(join(root, ".codex", "agents", "adel.toml"), "utf8")).toContain(
      'name = "adel"',
    );
  });

  it("writes antigravity stubs under native .agents/agents", async () => {
    const root = await mkdtemp(join(tmpdir(), "catenext-sub-anti-"));
    const planned = await planSubagents(root, [adel], ["antigravity"]);
    expect(planned.edits.map((e) => e.path)).toContain(join(".agents", "agents", "adel.md"));
    await applyFileEdits(root, planned.edits);
    const body = await readFile(join(root, ".agents", "agents", "adel.md"), "utf8");
    expect(body).toContain("subagent: true");
  });

  it("overwrites non-Catenext stubs when force is true", async () => {
    const root = await mkdtemp(join(tmpdir(), "catenext-sub-force-"));
    await mkdir(join(root, ".claude", "agents"), { recursive: true });
    await writeFile(join(root, ".claude", "agents", "orchestrator.md"), "custom orchestrator\n");
    await writeFile(join(root, ".claude", "agents", "adel.md"), "custom adel\n");

    const skipped = await planSubagents(root, [adel], ["claude-code"]);
    expect(skipped.skipped).toEqual([
      join(".claude", "agents", "orchestrator.md"),
      join(".claude", "agents", "adel.md"),
    ]);
    expect(skipped.edits).toEqual([]);

    const forced = await planSubagents(root, [adel], ["claude-code"], {}, { force: true });
    expect(forced.skipped).toEqual([]);
    expect(forced.edits.map((e) => e.path)).toEqual([
      join(".claude", "agents", "orchestrator.md"),
      join(".claude", "agents", "adel.md"),
    ]);
    await applyFileEdits(root, forced.edits);
    expect(await readFile(join(root, ".claude", "agents", "adel.md"), "utf8")).toContain(
      SUBAGENT_MARKER,
    );
  });
});

describe("persona display names (claude-code only)", () => {
  const named = { ...adel, platform_display_names: { "claude-code": "Sairi" as const } };
  const ctx = { stack: ["node"], personas: [named] };

  it("renders the nickname in description and heading, keeping name=alias", () => {
    const md = renderSubagent(named, ctx, "claude-code");
    expect(md).toContain("name: adel\n");
    expect(md).toContain('Catenext persona \\"adel\\" (Sairi, role backend)');
    expect(md).toContain(
      'Use when asked \\"Sairi\\" or when the orchestrator delegates a brief for adel',
    );
    expect(md).toContain("**adel** (nickname: Sairi; role: backend)");
  });

  it("leaves other platforms and unnamed personas unchanged", () => {
    expect(renderSubagent(named, ctx, "cursor")).not.toContain("Sairi");
    expect(renderSubagent(adel, ctx, "claude-code")).not.toContain("nickname");
  });

  it("keeps apostrophes inside a JSON-quoted description", () => {
    const p = { ...adel, platform_display_names: { "claude-code": "O'Sairi" as const } };
    const md = renderSubagent(p, ctx, "claude-code");
    const desc = md.split("\n").find((l) => l.startsWith("description: ")) ?? "";
    expect(JSON.parse(desc.slice("description: ".length))).toContain("(O'Sairi, role backend)");
  });
});
