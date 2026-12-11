import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectContextSchema } from "@catenext/shared";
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
import { adel, bodyOf, IMPLEMENTER_DENY, READ_ONLY_DENY } from "./test-helpers.js";

describe("subagent persona", () => {
  it("berisi alias, role, alur dengan agent_alias, dan aturan", () => {
    const md = renderSubagent(adel);
    expect(md.startsWith("---\nname: adel\n")).toBe(true);
    expect(md).toContain(SUBAGENT_MARKER);
    expect(md).toContain('`agent_alias: "adel"`');
    expect(md).toContain("- Hanya apps/api");
    expect(md).toContain("Owned repos: `be`");
    expect(md).toContain("Stack:");
    expect(md).toContain("TASK_ID");
    expect(md).toContain("claim_task");
    expect(md).toContain("`compact: true`");
    expect(md).toContain("`include_context: true`");
    expect(md).toContain("skip `get_project_context` and `get_ready_tasks`");
    expect(md).toContain("No `TASK_ID` in brief");
    expect(md).toContain("get_document");
    expect(md).toContain("outline_only");
    expect(md).toContain("section");
    expect(md).toContain("graph_neighbors");
    expect(md).toContain("paths[]");
    expect(md).toContain("notes_for_next_agent");
    expect(md).toContain("context_pack.test_files");
    expect(md).toContain("omit `worktree` from `claim_task`");
    expect(md).toContain("parks the checkout detached after handoff");
    expect(md).toContain("legacy when `isolation` is absent");
    expect(md).toContain("--create-worktree");
    expect(md).toContain("cd <worktree_path>");
    expect(md).toContain('--verify "<cmd>"');
    expect(md).not.toContain("Cold start: human/orchestrator");
  });

  it("renders compact deterministic delegation brief template in orchestrator stubs", () => {
    const ctx = { stack: ["ts"], personas: [adel] };
    const opencode = renderOrchestratorAgent(ctx);
    expect(opencode).toContain("## Delegation brief");
    for (const key of [
      "TASK_ID:",
      "WORKTREE:",
      "GOAL:",
      "FILES:",
      "CONTRACTS:",
      "VERIFY:",
      "CONSTRAINTS:",
      "DONE WHEN:",
    ]) {
      expect(opencode).toContain(key);
    }

    const claude = renderOrchestratorStub(ctx, "claude-code");
    expect(claude).toContain(
      "TASK_ID/WORKTREE/GOAL/FILES(scope_files)/GRAPH_HINTS(seed symbols/hops/test_files)/CONTRACTS(doc_refs/sync-board)/VERIFY/CONSTRAINTS/DONE WHEN",
    );

    const codex = renderCodexOrchestrator(ctx);
    expect(codex).toContain(
      "TASK_ID/WORKTREE/GOAL/FILES(scope_files)/GRAPH_HINTS(seed symbols/hops/test_files)/CONTRACTS(doc_refs/sync-board)/VERIFY/CONSTRAINTS/DONE WHEN",
    );
    expect(codex).toContain("Isolation: follow active mode from session_brief");
    expect(codex).not.toContain("\nmodel =");

    const codexWithModelAndIsolation = renderCodexOrchestratorToml(
      {
        ...ctx,
        projectContext: ProjectContextSchema.parse({
          schema_version: 1,
          platforms: ["codex"],
          work_style: "lean",
          persona_seed: "matched",
          stack: ["ts"],
          isolation: { mode: "inplace", max_worktrees: 2 },
          commands: {},
          folder_map: [],
          conventions: { commit: "conventional" },
          docs_index: [],
          confirmed: true,
          detected_at: "2026-12-11T00:00:00.000Z",
          fingerprint: "a".repeat(64),
        }),
      },
      "ts",
      "gpt-5",
    );
    expect(codexWithModelAndIsolation).toContain('model = "gpt-5"');
    expect(codexWithModelAndIsolation).toContain("Isolation (inplace):");
    expect(codexWithModelAndIsolation).not.toContain("Isolation (epic):");
    expect(codexWithModelAndIsolation).not.toContain("Isolation (task):");
    expect(opencode).toContain("runtime.platform");
    expect(opencode).toContain("personas[].platform_models");
    expect(claude).toContain("runtime.platform");
    expect(claude).toContain("personas[].platform_models");
    expect(codex).toContain("runtime.platform");
    expect(codex).toContain("personas[].platform_models");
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
    expect(anti).toContain("inheritMcp: true");
    expect(anti).toContain("commandExecutionPolicy: auto");
    expect(anti).not.toContain("disallowedTools:");
    expect(anti).toContain("Tool capabilities: write/terminal enabled");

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
    expect(antiReviewer).not.toContain("tools:");
    expect(antiReviewer).toContain("disallowedTools: [write_file, edit_file, run_command]");
    expect(antiReviewer).toContain("Tool capabilities: read/verify only");
    expect(antiReviewer).toContain("review_pull_request");
    expect(antiReviewer).toContain("catenext review list");
    expect(antiReviewer).toContain("catenext review claim");
    expect(antiReviewer).toContain("catenext review refresh");
    expect(antiReviewer).toContain("catenext review submit");
    expect(antiReviewer).toContain("diff_meta.scope_drift");
    expect(antiReviewer).toContain("task_verify_command");
    expect(antiReviewer).toContain("verification_command");
    expect(antiReviewer).not.toContain("claim_task");
    expect(antiReviewer).not.toContain("--worktree");
    expect(antiReviewer).not.toContain("complete_handoff");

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
    expect(customReviewer).toContain("review_pull_request");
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
    expect(antiScribe).not.toContain("tools:");
    expect(antiScribe).toContain("disallowedTools: [write_file, edit_file, run_command]");
    expect(antiScribe).toContain("Tool capabilities: read/verify only");
    expect(antiScribe).toContain("save_document");
    expect(antiScribe).toContain("read/verify only");
    expect(antiScribe).not.toContain("Implement, test, commit");
    expect(antiScribe).not.toContain("--create-worktree");
    expect(antiScribe).not.toContain("dedicated worktree");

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
    expect(ocReviewer).toContain("permission:\n  edit: deny\n  bash: deny");

    const ocScribe = renderSubagent(scribe, ctx, "opencode");
    expect(ocScribe).toContain("mode: subagent");
    expect(ocScribe).toContain("permission:\n  edit: deny\n  bash: deny");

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
    expect(ccImpl).toContain(`\ndisallowedTools: ${IMPLEMENTER_DENY}\n`);
    expect(ccImpl).toContain(SUBAGENT_MARKER);

    const ccReviewer = renderSubagent(reviewer, ctx, "claude-code");
    expect(ccReviewer).toContain(`\ndisallowedTools: ${READ_ONLY_DENY}\n`);

    const ccScribe = renderSubagent(scribe, ctx, "claude-code");
    expect(ccScribe).toContain(`\ndisallowedTools: ${READ_ONLY_DENY}\n`);

    // vscode
    const vsImpl = renderSubagent(adel, ctx, "vscode");
    expect(vsImpl).toContain("tools: ['edit', 'search', 'runCommands', 'fetch', 'usages']");
    expect(vsImpl).toContain(SUBAGENT_MARKER);

    const vsReviewer = renderSubagent(reviewer, ctx, "vscode");
    expect(vsReviewer).toContain("tools: ['search', 'fetch', 'usages']");

    const vsScribe = renderSubagent(scribe, ctx, "vscode");
    expect(vsScribe).toContain("tools: ['search', 'fetch', 'usages']");

    const vsOrchStub = renderOrchestratorStub(ctx, "vscode");
    expect(vsOrchStub).toContain("tools: ['agent', 'search', 'runCommands', 'fetch', 'usages']");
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
    expect(md).toContain('Use when asked \\"Sairi\\" or \\"adel, work on\\"');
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
