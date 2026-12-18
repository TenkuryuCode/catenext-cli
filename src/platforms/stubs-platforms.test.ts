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
import { buildClaudeCodeFrontmatter, discoverClaudeGlobalConfig } from "./claude-code/index.js";
import { buildOpenCodeFrontmatter, discoverOpenCodeGlobalConfig } from "./opencode/index.js";
import { adel, IMPLEMENTER_TOOLS, READ_ONLY_TOOLS } from "./test-helpers.js";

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
    expect(anti).not.toContain("disallowedTools:");
    expect(anti).toContain("Do not edit files");
    expect(anti).not.toContain("Implement inside FILES");
    expect(anti).not.toContain("--create-worktree");

    const claude = renderSubagent(architect, ctx, "claude-code");
    expect(claude).toContain(`\ntools: ${READ_ONLY_TOOLS}\n`);

    const opencode = renderSubagent(architect, ctx, "opencode");
    expect(opencode).toContain("  edit: deny");

    const vscode = renderSubagent(architect, ctx, "vscode");
    expect(vscode).toContain("tools: ['read', 'search', 'execute']");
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
      "tools: [read_file, run_command, send_message]",
    );
    expect(renderSubagent(aliasArchitect, ctx, "opencode")).toContain("  edit: deny");
    expect(renderSubagent(aliasArchitect, ctx, "vscode")).toContain(
      "tools: ['read', 'search', 'execute']",
    );
    expect(renderCodexSubagent(aliasArchitect, ctx)).toContain('sandbox_mode = "read-only"');
  });

  it("emits mainAgent: true, subagent: false, inheritMcp: true, and default delegation tools on Antigravity orchestrator stub", () => {
    const ctx = { stack: ["ts"], personas: [adel] };
    const orch = renderOrchestratorStub(ctx, "antigravity");
    expect(orch).toContain("name: orchestrator");
    expect(orch).toContain("model: inherit");
    expect(orch).toContain("subagent: false");
    expect(orch).toContain("mainAgent: true");
    expect(orch).not.toContain("inheritMcp:");
    expect(orch).toContain(
      "tools: [read_file, edit_file, write_file, run_command, invoke_subagent, define_subagent, manage_subagents, send_message, manage_task, ask_question, search_web]",
    );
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
      expect(anti).not.toContain("disallowedTools:");
      expect(anti).toContain("Do not edit files");

      const claude = renderSubagent(persona, ctx, "claude-code");
      expect(claude).toContain(`\ntools: ${READ_ONLY_TOOLS}\n`);
      expect(claude).toContain("Do not edit files");

      const opencode = renderSubagent(persona, ctx, "opencode");
      expect(opencode).toContain("permission:\n  edit: deny");
      expect(opencode).toContain("Do not edit files");

      const vscode = renderSubagent(persona, ctx, "vscode");
      expect(vscode).toContain("tools: ['read', 'search', 'execute']");
      expect(vscode).not.toContain("'edit'");
      expect(vscode).not.toContain("'runCommands'");
      expect(vscode).toContain("Do not edit files");

      const cursor = renderSubagent(persona, ctx, "cursor");
      expect(cursor).toContain("Do not edit files");

      const codex = renderSubagent(persona, ctx, "codex");
      expect(codex).toContain('sandbox_mode = "read-only"');
      expect(codex).toContain("Do not edit files");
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

  // Frozen after v1.1.0 L1 senior-stub upgrade (direct-edit, critical partner, fast execution, anti-AI-slop).
  const FROZEN: Record<Exclude<PlatformId, "claude-code">, string> = {
    cursor: "4939ff40eea3e41f587878e78bdc4b3794a5c8718814ba810ccaccec9b965f71",
    antigravity: "86a66a0022c27fa6b5132e1ea5608810be39e95c46112303cff270d796ff3c5b",
    opencode: "ace67c1bda76dbb2310c5afef6cec5add2a5dfe50f45fbbe8eb2ba39163331b7",
    codex: "24168f4fea1b909382a7d76d08d36f375b3fc9cf41118e3982a4ccccaa0d9b1e",
    vscode: "0b510e88e0a6d8f5727339463ae63d062abe33c3f4a2d669e64e47b6eb310327",
    windsurf: "f5e95276b66152b0fc0ba8bd8e894793fe6dc282ebc52855c551c4ba62749283",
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
    expect(sha(body)).toBe("4050a73d4e9397a8f87498cc643bf49b89d64c16448fa291ae47883b3d39a8a0");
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
      expect(stub).toContain("search_context");
      expect(stub).toContain("catenext search");
      expect(stub).toContain("get_document('sync-board')");
      expect(stub).toContain("send verbatim");
      expect(stub).toContain("verify");
      expect(stub).not.toContain("CONSTRAINTS");
    }
  });

  it("opencode orchestrator agent ties approve to the 1/approve reply", () => {
    const agent = renderOrchestratorAgent(ctx);
    expect(agent).toContain(
      "Only on an explicit human `1`/approve reply for that specific card, run `catenext task|review approve",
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
    "keeps confirmed renderPersonaStubBody within persona_stub budget (<=550 tokens) across implementer, reviewer, security, and read-verify on %s",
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
        expect(body).toContain("Do not run `catenext`");
        expect(body).toContain("REPORT:");
        expect(body).not.toContain("context_pack");
        expect(body).not.toContain("claim_task");
        if (persona === reviewer || persona === arch) expect(body).toContain("Do not edit files");

        if (platform === "claude-code") {
          expect(stub).toContain("\ntools: ");
          expect(stub).not.toContain("catenext-worker");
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

  it.each([...platforms, "windsurf"] as const)(
    "never sends any persona to the Catenext CLI and renders the same body for every isolation mode on %s",
    (platform) => {
      const contexts = [
        undefined,
        ...(["lean", "balanced"] as const).flatMap((work_style) =>
          (["inplace", "epic", "task"] as const).map((mode) =>
            ProjectContextSchema.parse({
              ...confirmed,
              work_style,
              isolation: { mode, max_worktrees: 2 },
            }),
          ),
        ),
      ];
      for (const projectContext of contexts) {
        const ctx = { stack: ["node"], personas: [...confirmedPersonas], projectContext };
        for (const persona of confirmedPersonas) {
          const stub = renderSubagent(persona, ctx, platform);
          for (const gone of [
            "catenext run",
            "--lease",
            "--resume",
            "--create-worktree",
            "catenext done",
          ]) {
            expect(stub, `${persona.alias}/${projectContext?.work_style}`).not.toContain(gone);
          }
        }
      }
      for (const work_style of ["lean", "balanced"] as const) {
        const bodies = (["inplace", "epic", "task"] as const).map((mode) =>
          renderSubagentBody(
            adel,
            {
              stack: ["node"],
              personas: [adel],
              projectContext: ProjectContextSchema.parse({
                ...confirmed,
                work_style,
                isolation: { mode, max_worktrees: 2 },
              }),
            },
            platform,
          ),
        );
        expect(new Set(bodies).size).toBe(1);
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
  });

  it.each(platforms)(
    "renders dual-profile lean stubs strictly smaller than balanced and within tight budget on %s",
    (platform) => {
      const lean = ProjectContextSchema.parse({
        ...confirmed,
        work_style: "lean",
        isolation: { mode: "inplace", max_worktrees: 2 },
      });
      const balancedCtx = {
        stack: ["node", "typescript"],
        personas: [...confirmedPersonas],
        projectContext: ProjectContextSchema.parse({
          ...confirmed,
          isolation: { mode: "inplace", max_worktrees: 2 },
        }),
      };
      const leanCtx = {
        stack: ["node", "typescript"],
        personas: [...confirmedPersonas],
        projectContext: lean,
      };
      for (const persona of confirmedPersonas) {
        const balancedBody = renderPersonaStubBody(persona, balancedCtx, platform);
        const leanBody = renderPersonaStubBody(persona, leanCtx, platform);
        const balancedTokens = measurePromptBudget("persona_stub", balancedBody).estimatedTokens;
        const leanTokens = measurePromptBudget("persona_stub", leanBody).estimatedTokens;
        expect(
          leanTokens,
          `${platform}/${persona.alias} lean=${leanTokens} balanced=${balancedTokens}`,
        ).toBeLessThan(balancedTokens);
        expect(leanTokens).toBeLessThanOrEqual(420);
      }
    },
  );

  it("aligns confirmed scribe/docs instructions with read-only MCP tool denials", () => {
    const scribe = {
      alias: "scribe",
      role: "docs",
      rules: ["Keep docs tidy"],
      repos: [],
      scope: "project" as const,
    };
    const docs = {
      alias: "docs",
      role: "writer",
      rules: ["Maintain docs"],
      repos: [],
      scope: "project" as const,
    };
    for (const work_style of ["balanced", "lean"] as const) {
      const ctx = {
        stack: ["node"],
        personas: [adel, scribe, docs, arch],
        projectContext: { ...confirmed, work_style },
      };
      // Subagents never save documents: doc text goes in REPORT NOTES for the orchestrator.
      for (const platform of platforms) {
        for (const persona of [scribe, docs]) {
          const body = renderSubagentBody(persona, ctx, platform);
          expect(body).not.toContain("save_document");
          expect(body).toContain(work_style === "lean" ? "inspect only" : "Do not edit files");
        }
      }
    }
  });

  it("keeps trimmed OpenCode renderOrchestratorAgent within ~1-1.5 KB and host-managed isolation", () => {
    const baseCtx = { stack: ["node", "ts"], personas: [adel] };
    const agent = renderOrchestratorAgent(baseCtx);
    expect(Buffer.byteLength(agent, "utf8")).toBeLessThanOrEqual(1600);
    expect(agent).toContain("AGENTS.md");
    expect(agent).toContain("Catenext manages none");
    for (const mode of ["inplace", "epic", "task"] as const) {
      const modeAgent = renderOrchestratorAgent({
        ...baseCtx,
        projectContext: ProjectContextSchema.parse({
          ...confirmed,
          isolation: { mode, max_worktrees: 2 },
        }),
      });
      expect(modeAgent).not.toContain("Isolation (`");
      expect(Buffer.byteLength(modeAgent, "utf8")).toBeLessThanOrEqual(1600);
    }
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
      // Same name as a local persona's role (adel is backend): the local persona owns it.
      await writeFile(
        join(tempHome, ".claude", "agents", "backend.md"),
        ["---", "name: backend", "description: Global backend", "model: sonnet", "---"].join("\n"),
        "utf8",
      );
      // A global orchestrator (marked) is never routed to as a persona.
      await writeFile(
        join(tempHome, ".claude", "agents", "zee.md"),
        [
          "---",
          "name: zee",
          "description: Personal orchestrator",
          "model: opus",
          "---",
          "<!-- catenext:global-orchestrator -->",
        ].join("\n"),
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
      expect(claudeInherited).toContain(`\ntools: ${IMPLEMENTER_TOOLS}\n`);
      expect(claudeInherited).not.toContain("disallowedTools");

      const claudeDefaultFallback = renderSubagent(reviewer, ctx, "claude-code", {
        claudeGlobalAgents: claudeGlobal,
      });
      expect(claudeDefaultFallback).toContain("model: claude-sonnet-4-5");
      expect(claudeDefaultFallback).toContain(`\ntools: ${READ_ONLY_TOOLS}\n`);

      const claudeOverridden = renderSubagent(localOverride, ctx, "claude-code", {
        claudeGlobalAgents: claudeGlobal,
      });
      expect(claudeOverridden).toContain("model: haiku");

      const claudeOrch = renderOrchestratorStub(ctx, "claude-code", {
        claudeGlobalAgents: claudeGlobal,
      });
      // The orchestrator keeps `inherit`: the settings.json default is the main session's model anyway.
      expect(claudeOrch).toContain("model: inherit");
      expect(claudeOrch).not.toContain("claude-sonnet-4-5");
      expect(claudeOrch).not.toContain("tools:");
      expect(claudeOrch).toContain("- `researcher` (global)");
      expect(claudeOrch).not.toContain("`backend` (global)");
      expect(claudeOrch).not.toContain("`zee`");

      // Direct buildClaudeCodeFrontmatter preserves guardrails
      const claudeFm = buildClaudeCodeFrontmatter("reviewer", "Review", reviewer, {
        model: "opus",
      }).join("\n");
      expect(claudeFm).toContain("model: opus");
      expect(claudeFm).toContain(`tools: ${READ_ONLY_TOOLS}`);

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

describe("persona stub execution discipline lines", () => {
  const platforms = [
    "claude-code",
    "cursor",
    "antigravity",
    "opencode",
    "codex",
    "vscode",
  ] as const satisfies readonly PlatformId[];
  const reader = { ...adel, alias: "tester", role: "testing", rules: ["Run tests"] };
  const writer = adel;
  const base = {
    schema_version: 1,
    platforms: [...platforms],
    persona_seed: "matched",
    stack: ["node", "typescript"],
    commands: {},
    folder_map: [],
    conventions: { commit: "conventional" },
    docs_index: [],
    confirmed: true,
    detected_at: "2026-12-01T00:00:00.000Z",
    fingerprint: "a".repeat(64),
  };

  it.each(platforms)("has git/WORKDIR/never lines within budget on %s", (platform) => {
    for (const style of ["lean", "balanced"] as const) {
      const projectContext = ProjectContextSchema.parse({ ...base, work_style: style });
      for (const persona of [writer, reader]) {
        const ctx = { stack: ["node", "typescript"], personas: [persona], projectContext };
        for (const body of [
          renderSubagentBody(persona, ctx, platform),
          renderPersonaStubBody(persona, ctx, platform),
        ]) {
          const label = `${platform}/${style}/${persona.alias}`;
          expect(body, label).toContain("git status -s");
          expect(body, label).toContain("Run every command from WORKDIR");
          expect(body, label).toContain("git reset --hard");
          expect(body, label).toContain("git clean");
          expect(body, label).toContain("sed -i");
          expect(body, label).toContain("ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>");
          expect(body, label).not.toContain("<task id>");
          const b = measurePromptBudget("persona_stub", body);
          expect(b.withinBudget, `${label} tokens=${b.estimatedTokens}`).toBe(true);
          expect(b.estimatedTokens, `${label} headroom`).toBeLessThanOrEqual(540);
        }
      }
    }
  });
});
