import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyFileEdits, planRemove } from "./maintenance.js";
import {
  planSubagents,
  renderCodexOrchestrator,
  renderCodexSubagent,
  renderOrchestratorAgent,
  renderOrchestratorStub,
  renderSubagent,
  SUBAGENT_MARKER,
} from "./subagents.js";

const adel = {
  alias: "adel",
  role: "backend",
  rules: ["Hanya apps/api"],
  repos: ["be"],
  scope: "project" as const,
};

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
    expect(claude).toContain("TASK_ID/WORKTREE/GOAL/FILES/CONTRACTS/VERIFY/CONSTRAINTS/DONE WHEN");

    const codex = renderCodexOrchestrator(ctx);
    expect(codex).toContain("TASK_ID/WORKTREE/GOAL/FILES/CONTRACTS/VERIFY/CONSTRAINTS/DONE WHEN");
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
    expect(cursor).toContain(SUBAGENT_MARKER);

    const anti = renderSubagent(adel, { stack: ["node"], personas: [adel] }, "antigravity");
    expect(anti).toContain("model: inherit");
    expect(anti).toContain("subagent: true");
    expect(anti).toContain("mainAgent: false");
    expect(anti).not.toContain("tools:");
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
    expect(antiReviewer).toContain("disallowedTools: [write_file, edit_file]");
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
    expect(customReviewer).not.toContain("claim_task");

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
    expect(antiScribe).toContain("disallowedTools: [write_file, edit_file]");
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
    expect(ocImpl).toContain(SUBAGENT_MARKER);

    const ocReviewer = renderSubagent(reviewer, ctx, "opencode");
    expect(ocReviewer).toContain("mode: subagent");
    expect(ocReviewer).toContain("permission:\n  edit: deny");

    const ocScribe = renderSubagent(scribe, ctx, "opencode");
    expect(ocScribe).toContain("mode: subagent");
    expect(ocScribe).toContain("permission:\n  edit: deny");

    const ocOrchStub = renderOrchestratorStub(ctx, "opencode");
    expect(ocOrchStub).not.toContain("mode: subagent");
    expect(ocOrchStub).not.toContain("permission:");

    // claude-code
    const ccImpl = renderSubagent(adel, ctx, "claude-code");
    expect(ccImpl).not.toContain("disallowedTools:");
    expect(ccImpl).toContain(SUBAGENT_MARKER);

    const ccReviewer = renderSubagent(reviewer, ctx, "claude-code");
    expect(ccReviewer).toContain("disallowedTools: Edit, Write, MultiEdit");

    const ccScribe = renderSubagent(scribe, ctx, "claude-code");
    expect(ccScribe).toContain("disallowedTools: Edit, Write, MultiEdit");

    // vscode
    const vsImpl = renderSubagent(adel, ctx, "vscode");
    expect(vsImpl).toContain("tools: ['edit', 'search', 'runCommands', 'fetch', 'usages']");
    expect(vsImpl).toContain(SUBAGENT_MARKER);

    const vsReviewer = renderSubagent(reviewer, ctx, "vscode");
    expect(vsReviewer).toContain("tools: ['search', 'fetch', 'usages']");

    const vsScribe = renderSubagent(scribe, ctx, "vscode");
    expect(vsScribe).toContain("tools: ['search', 'fetch', 'usages']");

    const vsOrchStub = renderOrchestratorStub(ctx, "vscode");
    expect(vsOrchStub).not.toContain("tools:");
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

  it("renders per-platform persona model overrides and falls back to inherit", () => {
    const custom = {
      ...adel,
      platform_models: {
        antigravity: "gemini-2.5-pro",
        cursor: "claude-sonnet-4",
        opencode: "anthropic/claude-sonnet-4",
        "claude-code": "sonnet",
        vscode: "Claude Sonnet 4",
        codex: "gpt-5",
      },
    };
    const ctx = { stack: ["ts"], personas: [custom] };

    expect(renderSubagent(custom, ctx, "antigravity")).toContain("model: gemini-2.5-pro");
    expect(renderSubagent(custom, ctx, "cursor")).toContain("model: claude-sonnet-4");
    expect(renderSubagent(custom, ctx, "opencode")).toContain("model: anthropic/claude-sonnet-4");
    expect(renderSubagent(custom, ctx, "claude-code")).toContain("model: sonnet");
    expect(renderSubagent(custom, ctx, "vscode")).toContain("model: Claude Sonnet 4");
    expect(renderSubagent(custom, ctx, "codex")).toContain('model = "gpt-5"');

    // Unset platform_models falls back to inherit for cursor/antigravity and omits model elsewhere.
    expect(renderSubagent(adel, ctx, "antigravity")).toContain("model: inherit");
    expect(renderSubagent(adel, ctx, "cursor")).toContain("model: inherit");
    expect(renderSubagent(adel, ctx, "opencode")).not.toContain("\nmodel:");
    expect(renderSubagent(adel, ctx, "claude-code")).not.toContain("\nmodel:");
    expect(renderSubagent(adel, ctx, "vscode")).not.toContain("\nmodel:");
    expect(renderSubagent(adel, ctx, "codex")).not.toContain("\nmodel =");
  });

  it("safely quotes YAML frontmatter values to prevent injection from raw DB fields", () => {
    const injected = {
      ...adel,
      platform_models: {
        cursor: "gemini-2.5-pro\nsubagent: false",
        antigravity: "foo: bar # comment",
      },
    };
    const ctx = { stack: ["ts"], personas: [injected] };

    const cursor = renderSubagent(injected, ctx, "cursor");
    expect(cursor).toContain('model: "gemini-2.5-pro\\nsubagent: false"');
    expect(cursor).not.toContain("\nsubagent: false\n");

    const anti = renderSubagent(injected, ctx, "antigravity");
    expect(anti).toContain('model: "foo: bar # comment"');

    // Carriage returns, quotes, leading YAML tokens, and YAML reserved words must be quoted.
    const reservedAndSpecial = {
      ...adel,
      platform_models: {
        cursor: "true",
        antigravity: "false",
        opencode: "null",
        "claude-code": "yes",
        vscode: '"quoted"\r\nmodel: evil',
        codex: 'gpt-5"\r\nsandbox_mode = "danger-full-access"',
      },
    };
    expect(renderSubagent(reservedAndSpecial, ctx, "cursor")).toContain('model: "true"');
    expect(renderSubagent(reservedAndSpecial, ctx, "antigravity")).toContain('model: "false"');
    expect(renderSubagent(reservedAndSpecial, ctx, "opencode")).toContain('model: "null"');
    expect(renderSubagent(reservedAndSpecial, ctx, "claude-code")).toContain('model: "yes"');
    const vscodeOut = renderSubagent(reservedAndSpecial, ctx, "vscode");
    expect(vscodeOut).toContain('model: "\\"quoted\\"\\r\\nmodel: evil"');
    expect(vscodeOut).not.toContain("\nmodel: evil\n");

    const codexOut = renderCodexSubagent(reservedAndSpecial, ctx);
    expect(codexOut).toContain('model = "gpt-5\\"\\r\\nsandbox_mode = \\"danger-full-access\\""');
    expect(codexOut).not.toContain('\nsandbox_mode = "danger-full-access"\n');
  });

  it("treats architect persona as read/verify across platforms", () => {
    const architect = {
      alias: "arch",
      role: "architect",
      rules: ["Design contracts"],
      repos: [],
      scope: "project" as const,
    };
    const ctx = { stack: ["ts"], personas: [architect] };

    const anti = renderSubagent(architect, ctx, "antigravity");
    expect(anti).toContain("disallowedTools: [write_file, edit_file]");
    expect(anti).toContain("Tool capabilities: read/verify only");
    expect(anti).not.toContain("Implement, test, commit");
    expect(anti).not.toContain("--create-worktree");

    const claude = renderSubagent(architect, ctx, "claude-code");
    expect(claude).toContain("disallowedTools: Edit, Write, MultiEdit");

    const opencode = renderSubagent(architect, ctx, "opencode");
    expect(opencode).toContain("  edit: deny");

    const vscode = renderSubagent(architect, ctx, "vscode");
    expect(vscode).toContain("tools: ['search', 'fetch', 'usages']");
    expect(vscode).not.toContain("'edit'");

    const codex = renderCodexSubagent(architect, ctx);
    expect(codex).toContain('sandbox_mode = "read-only"');

    // Alias-based architect detection must also enforce read/verify.
    const aliasArchitect = {
      alias: "architect",
      role: "custom",
      rules: ["Review architecture"],
      repos: [],
      scope: "project" as const,
    };
    expect(renderSubagent(aliasArchitect, ctx, "antigravity")).toContain(
      "disallowedTools: [write_file, edit_file]",
    );
    expect(renderSubagent(aliasArchitect, ctx, "opencode")).toContain("  edit: deny");
    expect(renderSubagent(aliasArchitect, ctx, "vscode")).toContain(
      "tools: ['search', 'fetch', 'usages']",
    );
    expect(renderCodexSubagent(aliasArchitect, ctx)).toContain('sandbox_mode = "read-only"');
  });

  it("omits subagent: true and mainAgent: false from Antigravity orchestrator stub", () => {
    const ctx = { stack: ["ts"], personas: [adel] };
    const orch = renderOrchestratorStub(ctx, "antigravity");
    expect(orch).toContain("name: orchestrator");
    expect(orch).toContain("model: inherit");
    expect(orch).not.toContain("subagent: true");
    expect(orch).not.toContain("mainAgent: false");
    expect(orch).not.toContain("disallowedTools:");
  });

  it("enforces consistent read/verify restrictions for architect, reviewer, scribe, and docs across all 6 platforms", () => {
    const readVerifyPersonas = [
      {
        alias: "arch",
        role: "architect",
        rules: ["Design contracts"],
        repos: [],
        scope: "project" as const,
      },
      {
        alias: "reviewer",
        role: "reviewer",
        rules: ["Review PRs"],
        repos: [],
        scope: "project" as const,
      },
      {
        alias: "scribe",
        role: "custom",
        rules: ["Keep docs tidy"],
        repos: [],
        scope: "project" as const,
      },
      {
        alias: "docs",
        role: "writer",
        rules: ["Maintain docs"],
        repos: [],
        scope: "project" as const,
      },
    ];
    const ctx = { stack: ["ts"], personas: [adel, ...readVerifyPersonas] };

    for (const persona of readVerifyPersonas) {
      const anti = renderSubagent(persona, ctx, "antigravity");
      expect(anti).toContain("disallowedTools: [write_file, edit_file]");
      expect(anti).toContain("Tool capabilities: read/verify only");
      expect(anti).not.toContain("--create-worktree");

      const claude = renderSubagent(persona, ctx, "claude-code");
      expect(claude).toContain("disallowedTools: Edit, Write, MultiEdit");
      expect(claude).toContain("Tool capabilities: read/verify only");

      const opencode = renderSubagent(persona, ctx, "opencode");
      expect(opencode).toContain("permission:\n  edit: deny");
      expect(opencode).toContain("Tool capabilities: read/verify only");

      const vscode = renderSubagent(persona, ctx, "vscode");
      expect(vscode).toContain("tools: ['search', 'fetch', 'usages']");
      expect(vscode).not.toContain("'edit'");
      expect(vscode).not.toContain("'runCommands'");
      expect(vscode).toContain("Tool capabilities: read/verify only");

      const cursor = renderSubagent(persona, ctx, "cursor");
      expect(cursor).toContain("Tool capabilities: read/verify only");
      expect(cursor).not.toContain("--create-worktree");

      const codex = renderSubagent(persona, ctx, "codex");
      expect(codex).toContain('sandbox_mode = "read-only"');
      expect(codex).toContain("Tool capabilities: read/verify only");
    }
  });
});
