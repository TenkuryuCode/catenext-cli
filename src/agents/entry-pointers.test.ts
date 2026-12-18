import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectContextSchema } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { upsertAgentsBlock } from "../init/agents-md.js";
import { applyFileEdits } from "../init/maintenance.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  ENTRY_BLOCK_START,
  ENTRY_MARKER,
  inspectEntryPointer,
  inspectEntryText,
  MASTER_MARKER,
  MASTER_PROMPT_FILE,
  PLATFORM_ENTRY_FILES,
  planEntryPointers,
  renderClaudeEntry,
  renderEntryBlock,
  renderEntryPointer,
  renderMasterPrompt,
} from "./entry-pointers.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-entry-"));
});

afterEach(async () => {
  await rmTemp(root);
});

describe("entry-pointers rendering", () => {
  it("renderMasterPrompt is a crisp <=30-line boot pointer without duplicating AGENTS.md", () => {
    const md = renderMasterPrompt();
    const lines = md.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(30);
    expect(md.startsWith(MASTER_MARKER)).toBe(true);
    expect(md).toContain("[AGENTS.md](./AGENTS.md)");
    expect(md).toContain("## Bootstrap (install if missing)");
    expect(md).toContain("npm install -g catenext");
    expect(md).toContain("catenext brief");
    expect(md).not.toContain("APPROVAL NEEDED");
    expect(md).toContain("1) approve / 2) revise / 3) next");
    expect(md).toContain("`catenext task|review approve <id> --if-snapshot <hex> --json`");
    expect(md).toContain(
      "only on an explicit human `1`/approve reply for that card (`2` revises, `3` skips; neither approves;",
    );
    expect(md).toContain("subagents and MCP never approve");
    expect(md).not.toContain("catenext approve");
    expect(md).not.toContain("their own terminal");
    expect(md).not.toContain("ACCESS NEEDED");
    expect(md).not.toContain("INTEGRATE READY");
  });

  it("master prompt opens with the mandatory AGENTS.md-first orchestrator step and persona carve-out", () => {
    const md = renderMasterPrompt();
    const first = md.split("\n").find((l) => l.startsWith("**MANDATORY FIRST STEP:**")) ?? "";
    expect(first).toContain(
      "read **[AGENTS.md](./AGENTS.md)** in full before any reply or tool call",
    );
    expect(first).toContain("**orchestrator**");
    expect(first).toContain("plan, delegate to persona subagents, present approvals");
    expect(first).toContain("Do not implement persona tasks unless the human explicitly asks");
    expect(md).toContain(
      "Persona subagents: follow your own agent file and brief; never take the orchestrator role.",
    );
    expect(md.indexOf("MANDATORY FIRST STEP")).toBeLessThan(md.indexOf("## Bootstrap"));
  });

  it("every platform entry stub states the mandatory order, orchestrator role, and persona carve-out", () => {
    const platforms = [
      "claude-code",
      "cursor",
      "codex",
      "opencode",
      "antigravity",
      "vscode",
    ] as const;
    for (const platform of platforms) {
      const path = PLATFORM_ENTRY_FILES[platform] as string;
      const md = renderEntryPointer(platform, path);
      if (platform === "antigravity") {
        // Antigravity auto-loads AGENTS.md, so its slim entry pointer avoids redundant re-read loops.
        expect(md, platform).toContain("auto-loaded");
        expect(md, platform).toContain("session_brief");
        expect(md, platform).toMatch(/\]\(\.\.\/CATENEXT\.md\)/);
        expect(md, platform).toMatch(/\]\(\.\.\/AGENTS\.md\)/);
      } else {
        expect(md, platform).toMatch(
          /\*\*MANDATORY order:\*\* 1\) read \*\*\[CATENEXT\.md\]\([^)]*\)\*\*, then 2\) read \*\*\[AGENTS\.md\]\([^)]*\)\*\* in full, before any reply or tool call\./,
        );
        expect(md, platform).toContain(
          "unless you are a persona subagent. If the human asks you to do a task yourself, follow the Worker path in AGENTS.md.",
        );
      }
      expect(md, platform).toContain("Catenext **orchestrator**");
      expect(md, platform).toContain(
        "Persona subagents follow their own agent file and brief; they never take the orchestrator role.",
      );
      if (platform === "claude-code") {
        expect(md.split("\n")).toEqual(expect.arrayContaining(["@CATENEXT.md", "@AGENTS.md"]));
      } else {
        expect(md, platform).not.toMatch(/^@(CATENEXT|AGENTS)\.md$/m);
      }
    }
  });

  it("renderEntryPointer resolves relative links for root, single-depth, and multi-depth paths", () => {
    const nested = renderEntryPointer("cursor", ".cursor/CATENEXT.md");
    expect(nested.startsWith(ENTRY_MARKER)).toBe(true);
    expect(nested).toContain("# Cursor · Catenext entry");
    expect(nested).toContain("[CATENEXT.md](../CATENEXT.md)");
    expect(nested).toContain("[AGENTS.md](../AGENTS.md)");
    expect(nested).toContain(".cursor/agents/");
    expect(nested).toContain("model: inherit");

    const deep = renderEntryPointer("codex", ".codex/sub/CATENEXT.md");
    expect(deep).toContain("[CATENEXT.md](../../CATENEXT.md)");
    expect(deep).toContain("[AGENTS.md](../../AGENTS.md)");
    expect(deep).toContain(".codex/agents/");
    expect(deep).toContain("TOML");

    const rootLevel = renderEntryPointer("opencode", "ENTRY.md");
    expect(rootLevel).toContain("[CATENEXT.md](./CATENEXT.md)");
    expect(rootLevel).toContain("[AGENTS.md](./AGENTS.md)");
  });

  it("renderClaudeEntry includes marker, local CATENEXT.md link, and .claude/agents/ note", () => {
    const md = renderClaudeEntry();
    expect(md.startsWith(ENTRY_MARKER)).toBe(true);
    expect(md).toContain("# Claude Code · Catenext entry");
    expect(md).toContain("[CATENEXT.md](./CATENEXT.md)");
    expect(md).toContain("[AGENTS.md](./AGENTS.md)");
    expect(md).toContain(".claude/agents/");
  });

  it("antigravity entry points at native .agents/agents/", () => {
    const md = renderEntryPointer("antigravity", ".agents/CATENEXT.md");
    expect(md).toContain(".agents/agents/");
    expect(md).toContain("catenext sync --platform antigravity");
  });

  it("vscode entry points at .github/agents and .vscode/mcp.json", () => {
    const md = renderEntryPointer("vscode", ".vscode/CATENEXT.md");
    expect(md).toContain("# VS Code · Catenext entry");
    expect(md).toContain("[CATENEXT.md](../CATENEXT.md)");
    expect(md).toContain(".github/agents/");
    expect(md).toContain(".vscode/mcp.json");
    expect(md).toContain("catenext sync --platform vscode");
  });
});

describe("planEntryPointers", () => {
  it("creates CATENEXT.md and platform entry pointers, skipping platforms without entry files, and is idempotent", async () => {
    const platforms = [
      "claude-code",
      "cursor",
      "codex",
      "opencode",
      "antigravity",
      "vscode",
      "windsurf",
    ] as const;

    const first = await planEntryPointers(root, platforms);
    expect(first.map((e) => e.path)).toEqual([
      MASTER_PROMPT_FILE,
      PLATFORM_ENTRY_FILES["claude-code"],
      PLATFORM_ENTRY_FILES.cursor,
      PLATFORM_ENTRY_FILES.codex,
      PLATFORM_ENTRY_FILES.opencode,
      PLATFORM_ENTRY_FILES.antigravity,
      PLATFORM_ENTRY_FILES.vscode,
    ]);
    expect(first.every((e) => e.before === null)).toBe(true);

    await applyFileEdits(root, first);
    expect(await readFile(join(root, MASTER_PROMPT_FILE), "utf8")).toBe(renderMasterPrompt());
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe(renderClaudeEntry());
    expect(await readFile(join(root, ".cursor/CATENEXT.md"), "utf8")).toBe(
      renderEntryPointer("cursor", ".cursor/CATENEXT.md"),
    );

    const second = await planEntryPointers(root, platforms);
    expect(second).toEqual([]);
  });

  it("updates stale Catenext-managed files that still carry markers", async () => {
    await writeFile(join(root, MASTER_PROMPT_FILE), `${MASTER_MARKER}\nold master\n`);
    await mkdir(join(root, ".cursor"), { recursive: true });
    await writeFile(join(root, ".cursor/CATENEXT.md"), `${ENTRY_MARKER}\nold cursor\n`);

    const edits = await planEntryPointers(root, ["cursor"]);
    expect(edits).toEqual([
      {
        path: MASTER_PROMPT_FILE,
        before: `${MASTER_MARKER}\nold master\n`,
        after: renderMasterPrompt(),
      },
      {
        path: ".cursor/CATENEXT.md",
        before: `${ENTRY_MARKER}\nold cursor\n`,
        after: renderEntryPointer("cursor", ".cursor/CATENEXT.md"),
      },
    ]);
  });

  it("adds a block to human-authored pointer files, also with force, and replaces CATENEXT.md only with force", async () => {
    await writeFile(join(root, MASTER_PROMPT_FILE), "custom master prompt\n");
    await writeFile(join(root, "CLAUDE.md"), "custom claude instructions\n");
    await mkdir(join(root, ".cursor"), { recursive: true });
    await writeFile(join(root, ".cursor/CATENEXT.md"), "custom cursor pointer\n");

    const plain = await planEntryPointers(root, ["claude-code", "cursor"]);
    expect(plain.map((e) => e.path)).toEqual(["CLAUDE.md", ".cursor/CATENEXT.md"]);

    const warnings: string[] = [];
    const forced = await planEntryPointers(root, ["claude-code", "cursor"], {
      force: true,
      onWarning: (message) => warnings.push(message),
    });
    expect(forced.slice(1)).toEqual(plain);
    expect(forced[0]?.path).toBe(MASTER_PROMPT_FILE);
    expect(warnings).toEqual([expect.stringMatching(/^CATENEXT\.md: --force mengganti SELURUH/)]);

    await applyFileEdits(root, forced);
    expect(await readFile(join(root, MASTER_PROMPT_FILE), "utf8")).toContain(MASTER_MARKER);
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe(
      `custom claude instructions\n\n${renderEntryBlock("claude-code", "CLAUDE.md")}\n`,
    );
    expect(await readFile(join(root, ".cursor/CATENEXT.md"), "utf8")).toBe(
      `custom cursor pointer\n\n${renderEntryBlock("cursor", ".cursor/CATENEXT.md")}\n`,
    );
  });

  it("leaves paths alone that another planner already edits", async () => {
    const planned = new Set([MASTER_PROMPT_FILE]);
    const edits = await planEntryPointers(root, ["claude-code"], { planned });
    expect(edits.map((e) => e.path)).toEqual(["CLAUDE.md"]);
  });

  it("passes projectContext through so antigravity entry pointer matches lean profile", async () => {
    const projectContext = ProjectContextSchema.parse({
      schema_version: 1,
      platforms: ["antigravity"],
      work_style: "lean",
      persona_seed: "matched",
      stack: ["node", "typescript"],
      commands: {},
      folder_map: [],
      conventions: { commit: "conventional" },
      docs_index: [],
      confirmed: true,
      detected_at: "2026-12-01T00:00:00.000Z",
      fingerprint: "a".repeat(64),
    });
    const edits = await planEntryPointers(root, ["antigravity"], { projectContext });
    const anti = edits.find((e) => e.path === PLATFORM_ENTRY_FILES.antigravity);
    expect(anti?.after).toBe(
      renderEntryPointer("antigravity", ".agents/CATENEXT.md", projectContext),
    );
  });
});

describe("pointer block in a file the user owns", () => {
  const inspect = (text: string, agents: string | null = null) =>
    inspectEntryText("claude-code", "CLAUDE.md", text, { agents });

  it("is short, imports both files for Claude Code only, and is invisible to older CLIs", () => {
    const block = renderEntryBlock("claude-code", "CLAUDE.md");
    expect(block).toBe(
      [
        "<!-- catenext:entry:start -->",
        "You are the Catenext **orchestrator** unless you are a persona subagent. Read [CATENEXT.md](./CATENEXT.md), then [AGENTS.md](./AGENTS.md) in full, before any reply or tool call.",
        "",
        "@CATENEXT.md",
        "@AGENTS.md",
        "<!-- catenext:entry:end -->",
      ].join("\n"),
    );
    // Up to 0.26.6, `sync` replaces and `remove` deletes every file that contains ENTRY_MARKER.
    expect(block).not.toContain(ENTRY_MARKER);
    expect(renderEntryBlock("cursor", ".cursor/CATENEXT.md")).not.toMatch(/^@/m);
    expect(renderEntryBlock("cursor", ".cursor/CATENEXT.md")).toContain("](../AGENTS.md)");
  });

  it.each([
    ["LF", "# My project\n\nUse tabs.\n"],
    ["CRLF", "# My project\r\n\r\nUse tabs.\r\n"],
    ["no final newline", "# My project\n\nUse tabs."],
    ["CRLF, no final newline", "# My project\r\n\r\nUse tabs."],
    ["prose about Catenext", "We use Catenext; `<!-- catenext:entry -->` marks its files.\n"],
    ["marker in a code fence", `Example:\n\n\`\`\`\n${ENTRY_MARKER}\n\`\`\`\n`],
    ["empty file", ""],
  ])("keeps every other byte, is idempotent, and removal restores the file: %s", (_name, mine) => {
    const first = inspect(mine);
    expect(first.state).toBe("user");
    const text = first.after ?? "";
    expect(text.startsWith(mine)).toBe(true);
    expect(inspect(text)).toMatchObject({ state: "block", after: text, removed: mine });
  });

  it("updates only an outdated block, where the user put it", () => {
    const old = "<!-- catenext:entry:start -->\r\nold text\r\n<!-- catenext:entry:end -->";
    const entry = inspect(`# Top\r\n\r\n${old}\r\n\r\n## Below\r\n`);
    const block = renderEntryBlock("claude-code", "CLAUDE.md").replace(/\n/g, "\r\n");
    expect(entry.state).toBe("stale-block");
    expect(entry.after).toBe(`# Top\r\n\r\n${block}\r\n\r\n## Below\r\n`);
    expect(entry.removed).toBe("# Top\r\n\r\n## Below\r\n");
  });

  it("does not load AGENTS.md twice and keeps CATENEXT.md reachable", () => {
    const agents = "# Rules\n\nUse tabs everywhere.\n";
    for (const mine of [
      "See @AGENTS.md.\n",
      "@./AGENTS.md\n",
      "# Rules\n\nUse tabs everywhere.\n\nMore.\n",
    ]) {
      const text = inspect(mine, agents).after ?? "";
      expect(text.slice(mine.length)).toContain("\n@CATENEXT.md\n");
      expect(text.slice(mine.length)).not.toContain("\n@AGENTS.md\n");
      expect(inspect(text, agents).state).toBe("block");
    }
    const all = inspect("@CATENEXT.md\n@AGENTS.md\n").after ?? "";
    expect(all.match(/^@/gm)).toHaveLength(2);
    // Not imports for Claude Code: code span, longer path, code fence.
    for (const mine of ["`@AGENTS.md`\n", "@AGENTS.md.bak\n", "```\n@AGENTS.md\n```\n"]) {
      expect(inspect(mine).after?.slice(mine.length)).toContain("\n@AGENTS.md\n");
    }
  });

  it("keeps generated pointers of older releases whole", () => {
    const old = [
      ENTRY_MARKER,
      "# Claude Code · Catenext entry",
      "",
      "**New session:** open **[CATENEXT.md](./CATENEXT.md)** first (master prompt).",
      "Then follow [AGENTS.md](./AGENTS.md) for full orchestrator rules.",
      "",
      "Persona agents (Markdown): [`.claude/agents/`](./.claude/agents/).",
      "",
      "Do not duplicate the master prompt here — this file is only a pointer.",
      "",
      "Useful: `catenext brief` · `catenext board` · `catenext sync --platform claude-code`.",
      "",
    ].join("\n");
    const expected = { state: "generated", after: renderClaudeEntry(), removed: null };
    expect(inspect(old)).toMatchObject(expected);
    const crlf = renderClaudeEntry().replace(/\n/g, "\r\n");
    expect(inspect(crlf)).toMatchObject({ state: "generated", after: crlf });
  });

  it("keeps text a user added to a generated pointer", () => {
    const entry = inspect(`# Mine\n\n${renderClaudeEntry()}\n## Team\n\nUse tabs.\n`);
    expect(entry.state).toBe("mixed");
    expect(entry.after).toBe(
      `# Mine\n\n${renderEntryBlock("claude-code", "CLAUDE.md")}\n\n## Team\n\nUse tabs.\n`,
    );
    expect(entry.removed).toBe("# Mine\n\n## Team\n\nUse tabs.\n");
    expect(inspect(entry.after ?? "").state).toBe("block");
  });

  it("leaves broken markers alone with a clear message; only --force replaces the file", async () => {
    const mine = `# Mine\n${ENTRY_BLOCK_START}\nkeep me\n`;
    await writeFile(join(root, "CLAUDE.md"), mine);
    const warnings: string[] = [];
    const onWarning = (message: string) => warnings.push(message);
    const edits = await planEntryPointers(root, ["claude-code"], { onWarning });
    expect(edits.map((e) => e.path)).toEqual([MASTER_PROMPT_FILE]);
    expect(warnings[0]).toMatch(/CLAUDE\.md: .*tidak bisa disisipkan.*File tidak diubah/);
    const forced = await planEntryPointers(root, ["claude-code"], { force: true, onWarning });
    expect(forced[1]).toEqual({ path: "CLAUDE.md", before: mine, after: renderClaudeEntry() });
    expect(warnings[1]).toMatch(/CLAUDE\.md: --force mengganti SELURUH/);
    // A block appended inside an open code fence would not be read.
    expect(inspect("text\n```\ncode\n")).toMatchObject({ state: "broken" });
  });

  // POSIX only: file symlinks need a privilege on Windows (CLAUDE.md cannot be a junction).
  it.skipIf(process.platform === "win32")(
    "never writes through or replaces a symlink",
    async () => {
      await writeFile(join(root, "AGENTS.md"), "# Rules\n");
      await symlink("AGENTS.md", join(root, "CLAUDE.md"));
      const state = async () => (await inspectEntryPointer(root, "claude-code", "CLAUDE.md")).state;
      for (const force of [false, true]) {
        const edits = await planEntryPointers(root, ["claude-code"], { force });
        expect(edits.map((e) => e.path)).toEqual([MASTER_PROMPT_FILE]);
      }
      expect(await state()).toBe("link");
      await writeFile(join(root, "AGENTS.md"), upsertAgentsBlock("# Rules\n"));
      expect(await state()).toBe("link-ok");
      await rm(join(root, "CLAUDE.md"));
      await symlink("gone.md", join(root, "CLAUDE.md"));
      expect(await state()).toBe("link");
    },
  );
});
