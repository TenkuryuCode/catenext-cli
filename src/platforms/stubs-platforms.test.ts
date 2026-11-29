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
    expect(renderSubagent(adel, ctx, "claude-code")).toContain("\nmodel: inherit");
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

  // Hashes captured from the renderer (terminal approval-queue orchestrator wording; deliberately re-frozen; tool-hygiene rules appended); any byte change fails here.
  const FROZEN: Record<Exclude<PlatformId, "claude-code">, string> = {
    cursor: "870524546a4502011f65a8b930be9f4e73b0bdb349441c626f009b3cd031329b",
    antigravity: "ba36ab60f887cee5899f68f2e5ac0d0ae682e098f8ecb6b630206b8d01a99513",
    opencode: "9c10ccb6b12daf144f130e160f9fe57ec2f8a80437c5e135a5a243c0b34d0579",
    codex: "e785c58e8b708b5932f6a7efbb9616a92d0e7b2c5b0cfe59e489315b6d0c3684",
    vscode: "10bb69eeb2965bc73a1304905bbd5c249034430f1af1b93ca9858b07f983be09",
    windsurf: "6703a5956b227200da93ba51bcf149974016654f12b55104b43887d547613d19",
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

  it.each([...Object.keys(FROZEN), "claude-code"] as PlatformId[])(
    "%s persona stubs carry search-fallback and plain-git rules",
    (platform) => {
      for (const p of personas) {
        const stub = renderSubagent(p, ctx, platform).replace(/\\n/g, "\n");
        expect(stub).toContain("## Tool hygiene");
        expect(stub).toContain("otherwise use grep/rg through the shell");
        expect(stub).toContain("Never assume a tool exists that is not in your tool list");
        expect(stub).toContain("run git as plain single commands from the worktree root");
        expect(stub).toContain("no cd, no -C, no chaining git with other commands");
      }
    },
  );

  it("platform-less renderSubagentBody is byte-identical", () => {
    const body = personas.map((p) => renderSubagentBody(p, ctx)).join("\u0000");
    expect(sha(body)).toBe("46ae826d171925629b7bd3e7d6796831784308a73d5d31fcf1e97de79cfe598f");
  });
});
