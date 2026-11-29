import { createHash } from "node:crypto";
import type { PlatformId } from "@catenext/shared";
import { describe, expect, it } from "vitest";
import {
  renderCodexSubagent,
  renderOrchestratorAgent,
  renderOrchestratorStub,
  renderSubagent,
  renderSubagentBody,
} from "../agents/subagents.js";
import { adel, READ_ONLY_DENY } from "./test-helpers.js";

describe("subagent persona — cross-platform & frozen stubs", () => {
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
    expect(claude).toContain(`\ndisallowedTools: ${READ_ONLY_DENY}\n`);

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
      expect(claude).toContain(`\ndisallowedTools: ${READ_ONLY_DENY}\n`);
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

describe("non-claude stub output is frozen", () => {
  const personas = [
    adel,
    {
      alias: "reviewer",
      role: "reviewer",
      rules: ["Review PRs"],
      repos: [],
      scope: "project" as const,
    },
    {
      alias: "scribe",
      role: "docs",
      rules: ["Keep docs tidy"],
      repos: [],
      scope: "project" as const,
    },
    { alias: "arch", role: "architect", rules: [], repos: [], scope: "project" as const },
    {
      alias: "docs",
      role: "writer",
      rules: ["Maintain docs"],
      repos: [],
      scope: "project" as const,
    },
    { alias: "qa-rev", role: "reviewer", rules: [], repos: [], scope: "project" as const },
    {
      ...adel,
      alias: "fe",
      platform_models: {
        cursor: "m1",
        antigravity: "m2",
        opencode: "m3",
        vscode: "m4",
        codex: "m5",
      },
    },
  ];
  const ctx = { stack: ["node", "ts"], personas, repoName: "app", layout: "monorepo" as const };
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");

  // Hashes captured from the renderer (main @ 0.21.0 + load_skill hint); any byte change fails here.
  const FROZEN: Record<Exclude<PlatformId, "claude-code">, string> = {
    cursor: "408f8b11ccf48aeeaaad4b4eb8c477bca6b7050f2613c33492ea7ba3e2c359e2",
    antigravity: "21a8d1383e5d72498ff52d5be711441ec9743fcb99c1e078a001ebe4e7f128f0",
    opencode: "e0ff01e3536a0096ccd9ea881c07b8bad095ba47ef85b00e9c754aaadf61d169",
    codex: "52d08805269d8982c4de67283820f12af137cc477680fec234cc54c2fd2bfce4",
    vscode: "0250b737fc0e4fa19c68589e0f71e90d3592f6fdc810aff78691fe1a70c274e0",
    windsurf: "0ba74b8efd2ffa9b0dcf613ab6dbca7ea3e0f51a2292542215fea09a05aa4a4e",
  };

  it.each(Object.keys(FROZEN) as Exclude<PlatformId, "claude-code">[])(
    "%s persona + orchestrator stubs are byte-identical",
    (platform) => {
      const parts = [
        ...personas.map((p) => renderSubagent(p, ctx, platform)),
        renderOrchestratorStub(ctx, platform),
        ...(platform === "opencode" ? [renderOrchestratorAgent(ctx)] : []),
      ];
      expect(sha(parts.join("\u0000"))).toBe(FROZEN[platform]);
    },
  );

  it("platform-less renderSubagentBody is byte-identical", () => {
    const body = personas.map((p) => renderSubagentBody(p, ctx)).join("\u0000");
    expect(sha(body)).toBe("46ae826d171925629b7bd3e7d6796831784308a73d5d31fcf1e97de79cfe598f");
  });
});
