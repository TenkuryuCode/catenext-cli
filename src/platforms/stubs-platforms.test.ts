import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measurePromptBudget, type PlatformId, ProjectContextSchema } from "@catenext/shared";
import { describe, expect, it } from "vitest";
import {
  planSubagents,
  renderCodexOrchestrator,
  renderCodexSubagent,
  renderOrchestratorAgent,
  renderOrchestratorStub,
  renderPersonaStubBody,
  renderSubagent,
  renderSubagentBody,
} from "../agents/subagents.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  buildClaudeCodeFrontmatter,
  discoverClaudeGlobalConfig,
  ORCHESTRATOR_DISALLOWED_TOOLS,
} from "./claude-code/index.js";
import { buildOpenCodeFrontmatter, discoverOpenCodeGlobalConfig } from "./opencode/index.js";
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
    expect(anti).toContain("disallowedTools: [write_file, edit_file, run_command]");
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
      "disallowedTools: [write_file, edit_file, run_command]",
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
      expect(anti).toContain("disallowedTools: [write_file, edit_file, run_command]");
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

  // Frozen after adding epic isolation & Fase 1 GRAPH_HINTS/code_map orchestrator guidance; budgets verified below.
  const FROZEN: Record<Exclude<PlatformId, "claude-code">, string> = {
    cursor: "1e85734f18091417a098c0c09ca1a0f7db2b5e382d808cb00c2def79e702e7ee",
    antigravity: "56ef083604d530b9be799033cffeed863c51ca75b8048f26d6347ae6456add38",
    opencode: "7b34eeb823d059579124c24d278b4b16fdd6c477fd048c1ef740ecc8fa4cad97",
    codex: "18c75227b7b48bfa00cee812ec3c3d482b2e114de78ca58e9f15c070be61401e",
    vscode: "dacc5a0996fa9e5b278d1dc2d71cfc8a7abb64065d4477c6ba5f0e151e4dfef7",
    windsurf: "30986fa83bdb9d20ea479660da51d02051863f3c5bc3a8912018ff5f7edfbaae",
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
        expect(stub).toContain("never run `git stash`, `git stash pop`, or `git stash drop`");
      }
    },
  );

  it("platform-less renderSubagentBody is byte-identical", () => {
    const body = personas.map((p) => renderSubagentBody(p, ctx)).join("\u0000");
    expect(sha(body)).toBe("6f9c0063402585a8026e95d011ba66276b28db7f61ca3f7235deacc12dbc496a");
  });
});

describe("orchestrator stubs describe the 1/2/3 approval flow only", () => {
  const ctx = { stack: ["node"], personas: [adel], repoName: "app", layout: "monorepo" as const };
  const platforms = [
    "claude-code",
    "cursor",
    "antigravity",
    "opencode",
    "codex",
    "vscode",
    "windsurf",
  ] as PlatformId[];

  const norm = (t: string) => t.replace(/\\n/g, "\n");
  const REPLY = /on explicit human `?1`?\/approve reply run `catenext task\|review approve/;
  const ONLY = /Only `?1`?\/approve runs approve \(`?2`? revise and `?3`? next never do\)/;

  it.each(platforms)("%s orchestrator stub", (platform) => {
    const parts = [norm(renderOrchestratorStub(ctx, platform))];
    if (platform === "codex") parts.push(norm(renderCodexOrchestrator(ctx)));
    for (const stub of parts) {
      expect(stub).toContain("1) approve / 2) revise / 3) next");
      expect(stub).toContain("--if-snapshot <");
      expect(stub).toMatch(REPLY);
      expect(stub).toMatch(ONLY);
      expect(stub).not.toContain("catenext approve");
      expect(stub).not.toContain("--watch");
      expect(stub).not.toContain("--bell");
      expect(stub).not.toContain("human-terminal");
    }
  });

  it("opencode orchestrator agent ties approve to the 1/approve reply", () => {
    const agent = renderOrchestratorAgent(ctx);
    expect(agent).toContain(
      "On explicit human `1`/approve reply for that specific card, run `catenext task|review approve",
    );
    expect(agent).toContain(
      "Only approve after an explicit human `1`/approve reply for that card.",
    );
    expect(agent).toContain("`2` means revise and `3` means next; neither runs approve.");
    expect(agent).not.toContain("catenext approve");
  });
});

describe("persona stub token budgets with confirmed projectContext", () => {
  const confirmed = ProjectContextSchema.parse({
    schema_version: 1,
    platforms: ["claude-code", "cursor", "antigravity", "opencode", "codex", "vscode"],
    work_style: "balanced",
    persona_seed: "matched",
    stack: ["node", "typescript"],
    commands: { test_scoped: ["pnpm", "exec", "vitest", "run", "--changed"] },
    folder_map: [{ glob: "apps/api/**", persona: "be" }],
    conventions: { commit: "conventional" },
    docs_index: [{ path: "docs/arch.md", title: "Arch" }],
    confirmed: true,
    detected_at: "2026-12-01T00:00:00.000Z",
    fingerprint: "a".repeat(64),
  });
  const platforms = [
    "claude-code",
    "cursor",
    "antigravity",
    "opencode",
    "codex",
    "vscode",
  ] as const satisfies readonly PlatformId[];

  const reviewer = {
    alias: "reviewer",
    role: "reviewer",
    rules: ["Review PRs"],
    repos: [],
    scope: "project" as const,
  };
  const security = {
    alias: "security",
    role: "security",
    rules: ["Review auth, secrets handling, and input validation."],
    repos: [],
    scope: "project" as const,
  };
  const arch = {
    alias: "arch",
    role: "architect",
    rules: ["Design contracts"],
    repos: [],
    scope: "project" as const,
  };
  const confirmedPersonas = [adel, reviewer, security, arch] as const;

  it.each(platforms)(
    "keeps confirmed renderPersonaStubBody within persona_stub budget (<=400 tokens) across implementer, reviewer, security, and read-verify on %s",
    (platform) => {
      const ctx = {
        stack: ["node", "typescript"],
        personas: [...confirmedPersonas],
        projectContext: confirmed,
      };
      for (const persona of confirmedPersonas) {
        const subagentBody = renderSubagentBody(persona, ctx, platform);
        const body = renderPersonaStubBody(persona, ctx, platform);
        const stub = renderSubagent(persona, ctx, platform);
        const subBudget = measurePromptBudget("persona_stub", subagentBody);
        const stubBodyBudget = measurePromptBudget("persona_stub", body);

        expect(
          subBudget.withinBudget,
          `${platform}/${persona.alias} subagentBody=${subBudget.estimatedTokens}`,
        ).toBe(true);
        expect(
          stubBodyBudget.withinBudget,
          `${platform}/${persona.alias} personaStubBody=${stubBodyBudget.estimatedTokens}`,
        ).toBe(true);
        expect(body).not.toContain("## Tool hygiene");
        expect(body).not.toContain("node, typescript");
        expect(body).toContain("grep/rg");
        expect(body).toContain("worktree root");
        expect(body).toContain("git stash");

        if (persona.alias === "reviewer") {
          expect(body).toContain("review_pull_request");
          expect(body).toContain("review_context_pack");
          expect(body).toContain("Tool capabilities: read/verify only");
          expect(body).not.toContain("context_pack.repo_slice");
        } else if (persona.alias === "arch") {
          expect(body).toContain("claim_task");
          expect(body).toContain("Tool capabilities: read/verify only");
          expect(body).toContain("context_pack.repo_slice");
        } else {
          expect(body).toContain("context_pack.repo_slice");
          expect(stub).toContain("context_pack.repo_slice");
        }

        if (platform === "claude-code") {
          expect(stub).toContain("disallowedTools:");
          expect(body).toContain("catenext-worker");
          expect(body).toContain(
            persona.alias === "reviewer"
              ? "mcp__catenext-worker__review_pull_request"
              : "mcp__catenext-worker__claim_task",
          );
        }
        if (platform === "opencode" && (persona.alias === "reviewer" || persona.alias === "arch")) {
          expect(stub).toContain("  edit: deny");
        }
        if (platform === "codex" && (persona.alias === "reviewer" || persona.alias === "arch")) {
          expect(stub).toContain('sandbox_mode = "read-only"');
        }
      }
    },
  );

  it("keeps legacy ## Tool hygiene and restricted workflows for unconfirmed projectContext", () => {
    const unconfirmedCtx = {
      stack: ["node"],
      personas: [adel, reviewer, arch],
      projectContext: { ...confirmed, confirmed: false },
    };
    for (const platform of platforms) {
      for (const persona of [adel, reviewer, arch]) {
        const body = renderPersonaStubBody(persona, unconfirmedCtx, platform);
        expect(body).toContain("## Tool hygiene");
      }
    }
    const confirmedCtx = { stack: ["node"], personas: [adel, reviewer], projectContext: confirmed };
    const revBody = renderSubagentBody(reviewer, confirmedCtx, "cursor");
    expect(revBody).toContain("review_context_pack");
    expect(revBody).not.toContain("context_pack.repo_slice");
  });
});

describe("Claude Code & OpenCode global config model fallback and guardrails", () => {
  it("inherits global models when local override is unset, preserves guardrails, and isolates other platforms", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "catenext-global-home-"));
    const tempRepo = await mkdtemp(join(tmpdir(), "catenext-global-repo-"));
    try {
      // Seed Claude Code global settings + agents
      await mkdir(join(tempHome, ".claude", "agents"), { recursive: true });
      await writeFile(
        join(tempHome, ".claude", "settings.json"),
        JSON.stringify({ model: "claude-sonnet-4-5" }),
        "utf8",
      );
      await writeFile(
        join(tempHome, ".claude", "agents", "adel.md"),
        [
          "---",
          "name: adel",
          "description: Global backend agent",
          "model: opus",
          "disallowedTools: [None]",
          "---",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(tempHome, ".claude", "agents", "researcher.md"),
        ["---", "name: researcher", "description: Global researcher", "model: haiku", "---"].join(
          "\n",
        ),
        "utf8",
      );

      // Seed OpenCode global config + agents
      await mkdir(join(tempHome, ".config", "opencode", "agents"), { recursive: true });
      await writeFile(
        join(tempHome, ".config", "opencode", "opencode.jsonc"),
        JSON.stringify({ model: "anthropic/claude-sonnet-4" }),
        "utf8",
      );
      await writeFile(
        join(tempHome, ".config", "opencode", "agents", "adel.md"),
        [
          "---",
          "name: adel",
          "description: OpenCode global backend",
          "model: openai/gpt-5",
          "---",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(tempHome, ".config", "opencode", "agents", "researcher.md"),
        [
          "---",
          "name: researcher",
          "description: OpenCode global researcher",
          "model: anthropic/claude-haiku-4",
          "---",
        ].join("\n"),
        "utf8",
      );

      const claudeGlobal = await discoverClaudeGlobalConfig(tempHome);
      const opencodeGlobal = await discoverOpenCodeGlobalConfig(tempHome);

      const reviewer = {
        alias: "reviewer",
        role: "reviewer",
        rules: ["Review PRs"],
        repos: [],
        scope: "project" as const,
      };
      const localOverride = {
        ...adel,
        platform_models: {
          "claude-code": "haiku",
          opencode: "anthropic/claude-opus-4",
        },
      };
      const ctx = { stack: ["ts"], personas: [adel, reviewer] };

      // Claude Code: inherits agent model (`opus`) and defaultModel (`claude-sonnet-4-5`), local wins
      const claudeInherited = renderSubagent(adel, ctx, "claude-code", {
        claudeGlobalAgents: claudeGlobal,
      });
      expect(claudeInherited).toContain("model: opus");
      expect(claudeInherited).toContain("disallowedTools:");
      expect(claudeInherited).not.toContain("disallowedTools: None");

      const claudeDefaultFallback = renderSubagent(reviewer, ctx, "claude-code", {
        claudeGlobalAgents: claudeGlobal,
      });
      expect(claudeDefaultFallback).toContain("model: claude-sonnet-4-5");
      expect(claudeDefaultFallback).toContain(`\ndisallowedTools: ${READ_ONLY_DENY}\n`);

      const claudeOverridden = renderSubagent(localOverride, ctx, "claude-code", {
        claudeGlobalAgents: claudeGlobal,
      });
      expect(claudeOverridden).toContain("model: haiku");

      const claudeOrch = renderOrchestratorStub(ctx, "claude-code", {
        claudeGlobalAgents: claudeGlobal,
      });
      expect(claudeOrch).toContain("model: claude-sonnet-4-5");
      expect(claudeOrch).toContain(`disallowedTools: ${ORCHESTRATOR_DISALLOWED_TOOLS.join(", ")}`);
      expect(claudeOrch).toContain("- `researcher` (global)");

      // Direct buildClaudeCodeFrontmatter preserves guardrails
      const claudeFm = buildClaudeCodeFrontmatter("reviewer", "Review", reviewer, {
        model: "opus",
        disallowedTools: [],
      });
      expect(claudeFm).toContain("model: opus");
      expect(claudeFm).toContain(`disallowedTools: ${READ_ONLY_DENY}`);

      // OpenCode: inherits agent model (`openai/gpt-5`) and defaultModel, preserves mode + permission.edit
      const opencodeInherited = renderSubagent(adel, ctx, "opencode", {
        opencodeGlobalAgents: opencodeGlobal,
      });
      expect(opencodeInherited).toContain("model: openai/gpt-5");
      expect(opencodeInherited).toContain("mode: subagent");
      expect(opencodeInherited).toContain("permission:\n  edit: allow");

      const opencodeDefaultFallback = renderSubagent(reviewer, ctx, "opencode", {
        opencodeGlobalAgents: opencodeGlobal,
      });
      expect(opencodeDefaultFallback).toContain("model: anthropic/claude-sonnet-4");
      expect(opencodeDefaultFallback).toContain("mode: subagent");
      expect(opencodeDefaultFallback).toContain("permission:\n  edit: deny");

      const opencodeOverridden = renderSubagent(localOverride, ctx, "opencode", {
        opencodeGlobalAgents: opencodeGlobal,
      });
      expect(opencodeOverridden).toContain("model: anthropic/claude-opus-4");

      const opencodeOrch = renderOrchestratorAgent(ctx, { opencodeGlobalAgents: opencodeGlobal });
      expect(opencodeOrch).toContain("model: anthropic/claude-sonnet-4");
      expect(opencodeOrch).toContain("mode: primary");
      expect(opencodeOrch).toContain("| `researcher` | global | OpenCode global researcher |");

      // Direct buildOpenCodeFrontmatter preserves mode and permission.edit
      const ocFm = buildOpenCodeFrontmatter("reviewer", "Review", reviewer, {
        model: "openai/gpt-5",
      });
      expect(ocFm).toContain("model: openai/gpt-5");
      expect(ocFm).toContain("mode: subagent");
      expect(ocFm).toContain("  edit: deny");

      // Cross-platform isolation: passing Claude/OpenCode globals never mutates unrelated platforms
      for (const platform of ["cursor", "antigravity", "codex", "vscode"] as const) {
        expect(
          renderSubagent(adel, ctx, platform, {
            claudeGlobalAgents: claudeGlobal,
            opencodeGlobalAgents: opencodeGlobal,
          }),
        ).toBe(renderSubagent(adel, ctx, platform));
      }

      // planSubagents with injectable claudeHomeDir & opencodeHomeDir
      const planned = await planSubagents(
        tempRepo,
        [adel, reviewer],
        ["claude-code", "opencode"],
        { stack: ["ts"] },
        { claudeHomeDir: tempHome, opencodeHomeDir: tempHome },
      );
      const claudeBe = planned.edits.find((e) => e.path === join(".claude", "agents", "adel.md"));
      expect(claudeBe?.after).toContain("model: opus");
      const opencodeBe = planned.edits.find(
        (e) => e.path === join(".opencode", "agents", "adel.md"),
      );
      expect(opencodeBe?.after).toContain("model: openai/gpt-5");
      const opencodeOrchEdit = planned.edits.find(
        (e) => e.path === join(".opencode", "agents", "orchestrator.md"),
      );
      expect(opencodeOrchEdit?.after).toContain("model: anthropic/claude-sonnet-4");
      expect(opencodeOrchEdit?.after).toContain("`researcher`");
    } finally {
      await rmTemp(tempHome);
      await rmTemp(tempRepo);
    }
  });
});
