import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as json } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENTRY_MARKER,
  MASTER_MARKER,
  MASTER_PROMPT_FILE,
  PLATFORM_ENTRY_FILES,
  planEntryPointers,
} from "../agents/entry-pointers.js";
import { planSubagents, SUBAGENT_MARKER } from "../agents/subagents.js";
import { CONFIG_PATH, readConfig, stateFilePath } from "../core/config.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { verifySetup } from "../verify/index.js";
import { AGENTS_MD, BLOCK_START } from "./agents-md.js";
import { CLAUDE_ALLOW_RULES, CLAUDE_DENY_RULES } from "./claude-rules.js";
import {
  CLAUDE_LOCAL_SETTINGS as LOCAL,
  CLAUDE_SHARED_SETTINGS as SHARED,
} from "./claude-settings.js";
import { applyInit, planInit } from "./index.js";
import {
  applyFileEdits,
  CHANGELOG_MD,
  detectVersionChange,
  entryIsStale,
  hasContextOrDocsChanges,
  insertChangelogUnreleasedEntry,
  planRemove,
  planSync,
} from "./maintenance.js";

const CMD = { command: "node", args: ["cli.js"] };
const NEW = () => ({ command: "node", args: ["new.js"] });
let root: string;
const read = (path: string) => readFile(join(root, path), "utf8");
const write = async (path: string, contents: string) => {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), contents);
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-maint-"));
  await write(
    ".mcp.json",
    '{\n  // user comment\n  "mcpServers": { "gh": { "command": "gh", "args": [] } }\n}\n',
  );
  await applyInit(root, await planInit({ root, mcpCommand: CMD }));
});
afterEach(() => rmTemp(root));

describe("local sync", () => {
  it("does not replace a working custom command", async () => {
    expect((await planSync({ root, fix: false, defaultCommand: NEW })).edits).toEqual([]);
  });

  it("refreshes managed approval instructions without touching config or user text", async () => {
    await write("CATENEXT.md", "<!-- catenext:master -->\nOld master prompt\n");
    await write(
      AGENTS_MD,
      `Team instructions\n\n${BLOCK_START}\nOld gate\n<!-- catenext:end -->\n`,
    );
    const opts = { root, fix: false, defaultCommand: NEW };
    const { edits } = await planSync(opts);
    expect(edits.map(({ path }) => path)).toEqual([AGENTS_MD, "CATENEXT.md"]);
    expect(await read("CATENEXT.md")).toContain("Old master prompt");
    await applyFileEdits(root, edits);
    expect(await read(AGENTS_MD)).toContain("Team instructions");
    expect(await read(AGENTS_MD)).toContain("--if-snapshot");
    expect(await read("CATENEXT.md")).toContain("--if-snapshot <hex> --json");
    expect(await read("CATENEXT.md")).not.toContain("catenext approve");
    expect((await planSync(opts)).edits).toEqual([]);
    await write("CATENEXT.md", "Custom master prompt\n");
    expect((await planSync(opts)).edits).toEqual([]);
  });

  it("removes obsolete pre-1.0 config keys only with --fix and keeps comments", async () => {
    const original = await read(CONFIG_PATH);
    const legacy =
      `${original.replace(/\n$/, "")}\n` +
      "isolation:\n  mode: inplace\n  max_worktrees: 2\n" +
      "lease:\n  ttl_minutes: 10\n" +
      "# team note: keep me\nmcp:\n  profile: minimal\n  modules:\n    graph: true\n    worktree: true\n";
    await write(CONFIG_PATH, legacy);
    const preview = await planSync({ root, fix: false, defaultCommand: NEW });
    expect(preview.edits.find((edit) => edit.path === CONFIG_PATH)).toBeUndefined();
    expect(
      preview.findings.some(
        (finding) =>
          finding.level === "fixable" &&
          finding.message.includes("isolation, lease, mcp.modules.worktree"),
      ),
    ).toBe(true);

    const fixed = await planSync({ root, fix: true, defaultCommand: NEW });
    await applyFileEdits(root, fixed.edits);
    const after = await read(CONFIG_PATH);
    expect(after).not.toContain("isolation:");
    expect(after).not.toContain("lease:");
    expect(after).not.toContain("worktree: true");
    expect(after).toContain("graph: true");
    expect(after).toContain("# team note: keep me");
    expect((await readConfig(root)).mcp?.profile).toBe("minimal");
    const again = await planSync({ root, fix: true, defaultCommand: NEW });
    expect(again.edits.find((edit) => edit.path === CONFIG_PATH)).toBeUndefined();
  });

  it("repairs duplicates and stale commands only with --fix and keeps comments", async () => {
    const source =
      '{"mcpServers": {\n  "catenext":{"command":"catenext","args":["mcp"]},\n  // neighbor comment\n  "x"  : {"command":"x","args":[]},\n  "catenext":{"command":"/gone/node","args":["/gone/script.js","mcp"]},\n}}\n';
    await write(".mcp.json", source);
    const opts = { root, platforms: ["claude-code"] as const, defaultCommand: NEW };
    const plan = await planSync({ ...opts, fix: false });
    expect(plan.edits).toEqual([]);
    expect(plan.findings).toMatchObject([{ level: "fixable" }]);
    const fix = await planSync({ ...opts, fix: true });
    expect(await read(".mcp.json")).toBe(source);
    await applyFileEdits(root, fix.edits);
    const text = await read(".mcp.json");
    expect(text.match(/"catenext"/g)).toHaveLength(1);
    expect(text).toContain('// neighbor comment\n  "x"  : {"command":"x","args":[]},');
    expect(json(text)).toMatchObject({
      mcpServers: {
        catenext: {
          command: "node",
          args: [
            "new.js",
            "mcp",
            "--role",
            "orchestrator",
            "--platform",
            "claude-code",
            "--root",
            root,
          ],
        },
      },
    });
  });

  it("rewrites the legacy Claude workspace token to an absolute --root with --fix", async () => {
    const legacy = "$" + "{CLAUDE_PROJECT_DIR}";
    await write(
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "node",
            args: [
              "new.js",
              "mcp",
              "--role",
              "orchestrator",
              "--platform",
              "claude-code",
              "--root",
              legacy,
            ],
          },
        },
      }),
    );
    const opts = { root, platforms: ["claude-code"] as const, defaultCommand: NEW };
    const plan = await planSync({ ...opts, fix: false });
    expect(plan.edits).toEqual([]);
    expect(plan.findings).toMatchObject([{ level: "fixable" }]);
    await applyFileEdits(root, (await planSync({ ...opts, fix: true })).edits);
    const args = json(await read(".mcp.json")).mcpServers.catenext.args;
    expect(args.slice(-2)).toEqual(["--root", root]);
    expect((await planSync({ ...opts, fix: false })).edits).toEqual([]);
  });

  it("does not replace malformed files even with fix", async () => {
    const source = "{broken";
    await write(".cursor/mcp.json", source);
    const { edits, findings } = await planSync({
      root,
      platforms: ["cursor"],
      fix: true,
      defaultCommand: NEW,
    });
    expect(edits).toEqual([]);
    expect(findings).toMatchObject([{ level: "warn" }]);
    expect(await read(".cursor/mcp.json")).toBe(source);
  });

  it("tracks explicitly added platforms and refuses stale plans", async () => {
    const { edits } = await planSync({
      root,
      platforms: ["vscode"],
      fix: false,
      defaultCommand: NEW,
    });
    expect(edits.map(({ path }) => path)).toEqual([".vscode/mcp.json", CONFIG_PATH]);
    await write(".vscode/mcp.json", '{"servers":{}}');
    await expect(applyFileEdits(root, edits)).rejects.toThrow(/berubah/);
    const updated = await planSync({
      root,
      platforms: ["vscode"],
      fix: false,
      defaultCommand: NEW,
    });
    await applyFileEdits(root, updated.edits);
    expect((await readConfig(root)).platforms).toContain("vscode");
  });

  it("forces MCP command and AGENTS.md block rewrite when force is true", async () => {
    await rm(join(root, AGENTS_MD), { force: true });
    const plan = await planSync({
      root,
      platforms: ["claude-code"],
      fix: false,
      force: true,
      defaultCommand: NEW,
    });
    expect(plan.edits.map((e) => e.path)).toEqual([".mcp.json", AGENTS_MD]);
    await applyFileEdits(root, plan.edits);
    expect(json(await read(".mcp.json"))).toMatchObject({
      mcpServers: {
        catenext: {
          command: "node",
          args: [
            "new.js",
            "mcp",
            "--role",
            "orchestrator",
            "--platform",
            "claude-code",
            "--root",
            root,
          ],
        },
      },
    });
    expect(await read(AGENTS_MD)).toContain(BLOCK_START);
  });

  it("preserves explicit --role override on --fix while defaulting to --role orchestrator on --force", async () => {
    await write(
      ".agents/mcp_config.json",
      JSON.stringify({
        mcpServers: {
          catenext: {
            command: "catenext",
            args: ["mcp", "--role", "worker", "--root", "/wrong/repo"],
          },
        },
      }),
    );
    const fix = await planSync({
      root,
      platforms: ["antigravity"],
      fix: true,
      defaultCommand: NEW,
    });
    await applyFileEdits(root, fix.edits);
    expect(json(await read(".agents/mcp_config.json"))).toEqual({
      mcpServers: {
        catenext: {
          command: "catenext",
          args: ["mcp", "--role", "worker", "--platform", "antigravity", "--root", root],
        },
      },
    });

    const force = await planSync({
      root,
      platforms: ["antigravity"],
      fix: false,
      force: true,
      defaultCommand: NEW,
    });
    await applyFileEdits(root, force.edits);
    expect(json(await read(".agents/mcp_config.json"))).toEqual({
      mcpServers: {
        catenext: {
          command: "node",
          args: [
            "new.js",
            "mcp",
            "--role",
            "orchestrator",
            "--platform",
            "antigravity",
            "--root",
            root,
          ],
        },
      },
    });
  });

  it("checks platform set membership without rewriting config when same set is reordered", async () => {
    const plan = await planSync({
      root,
      platforms: ["antigravity", "codex", "cursor", "claude-code"],
      fix: false,
      defaultCommand: NEW,
    });
    expect(plan.edits.map((e) => e.path)).not.toContain(CONFIG_PATH);

    const added = await planSync({
      root,
      platforms: ["opencode"],
      fix: false,
      defaultCommand: NEW,
    });
    expect(added.edits.map((e) => e.path)).toContain(CONFIG_PATH);
  });
});

describe("Claude Code single catenext server (retired catenext-worker)", () => {
  const opts = { platforms: ["claude-code"] as const, defaultCommand: NEW };
  const args = (role: string, base: string[] = []) => [
    ...base,
    "mcp",
    "--role",
    role,
    "--platform",
    "claude-code",
    "--root",
    root,
  ];

  it("init writes only catenext and re-sync is a no-op", async () => {
    const servers = json(await read(".mcp.json")).mcpServers;
    expect(Object.keys(servers)).toEqual(["gh", "catenext"]);
    expect(await read(".mcp.json")).toContain("// user comment");
    expect((await planSync({ root, ...opts, fix: true })).edits).toEqual([]);
    expect(Object.keys(json(await read(".cursor/mcp.json")).mcpServers)).toEqual(["catenext"]);
  });

  it("removes a managed catenext-worker entry only with --fix", async () => {
    const legacy = `{\n  // user comment\n  "mcpServers": {\n    "catenext": ${JSON.stringify({
      command: "catenext",
      args: args("orchestrator"),
    })},\n    "catenext-worker": ${JSON.stringify({
      command: "catenext",
      args: args("worker"),
    })}\n  }\n}\n`;
    await write(".mcp.json", legacy);
    const plan = await planSync({ root, ...opts, fix: false });
    expect(plan.edits).toEqual([]);
    expect(plan.findings).toMatchObject([
      { level: "fixable", message: expect.stringContaining("catenext-worker sudah tidak dipakai") },
    ]);
    const fix = await planSync({ root, ...opts, fix: true });
    expect(fix.findings).toMatchObject([
      { level: "ok", message: ".mcp.json: entri catenext-worker dihapus." },
    ]);
    await applyFileEdits(root, fix.edits);
    const text = await read(".mcp.json");
    expect(text).toContain("// user comment");
    expect(json(text).mcpServers).toEqual({
      catenext: { command: "catenext", args: args("orchestrator") },
    });
    expect((await planSync({ root, ...opts, fix: false })).edits).toEqual([]);
  });

  it("keeps an unmanaged catenext-worker entry through sync and remove", async () => {
    const foreign = { command: "other-tool", args: ["serve"] };
    await write(
      ".mcp.json",
      JSON.stringify({ mcpServers: { "catenext-worker": foreign } }, null, 2),
    );
    const plan = await planSync({ root, ...opts, fix: true });
    expect(plan.findings).toMatchObject([
      { level: "ok", message: ".mcp.json: entri catenext ditambahkan." },
    ]);
    await applyFileEdits(root, plan.edits);
    expect(json(await read(".mcp.json")).mcpServers).toEqual({
      "catenext-worker": foreign,
      catenext: { command: "node", args: args("orchestrator", ["new.js"]) },
    });
    await applyFileEdits(root, await planRemove({ root, platforms: ["claude-code"] }));
    expect(json(await read(".mcp.json")).mcpServers).toEqual({ "catenext-worker": foreign });
  });
});

describe("Claude Code managed settings", () => {
  const opts = { platforms: ["claude-code"] as const, defaultCommand: NEW };
  const messages = (plan: { findings: { level: string; message: string }[] }, level: string) =>
    plan.findings.filter((f) => f.level === level).map((f) => f.message);

  it("is written by init (local ignored by git) and a re-sync is a no-op", async () => {
    expect(json(await read(LOCAL)).permissions.allow).toEqual(CLAUDE_ALLOW_RULES);
    expect(json(await read(SHARED)).permissions.deny).toEqual(CLAUDE_DENY_RULES);
    expect((await read(".gitignore")).split("\n")).toContain(".claude/settings.local.json");
    for (const fix of [false, true]) {
      const plan = await planSync({ root, ...opts, fix });
      expect(plan.edits).toEqual([]);
      expect(plan.findings).toEqual([]);
    }
  });

  it("re-adds missing values additively, prunes stale ones only with --fix", async () => {
    const user = `{\n  // mine\n  "model": "opus",\n  "permissions": {\n    "allow": ["Bash(ls)", "mcp__catenext__*"]\n  }\n}\n`;
    await write(LOCAL, user);
    const plan = await planSync({ root, ...opts, fix: false });
    expect(plan.edits.map(({ path }) => path)).toEqual([LOCAL]);
    expect(messages(plan, "fixable")).toEqual([
      `${LOCAL}: permissions.allow mcp__catenext__* basi (namespace Catenext). Jalankan \`catenext sync --fix\`.`,
    ]);
    expect(messages(plan, "ok")).toEqual([
      `${LOCAL}: setelan Claude Code diperbarui.`,
      expect.stringContaining(`jalankan \`claude\` sekali di ${root}`),
    ]);
    await applyFileEdits(root, plan.edits);
    const added = await read(LOCAL);
    expect(added).toContain("// mine");
    expect(json(added).permissions.allow).toEqual([
      "Bash(ls)",
      "mcp__catenext__*",
      ...CLAUDE_ALLOW_RULES,
    ]);
    expect((await planSync({ root, ...opts, fix: false })).edits).toEqual([]);

    const fix = await planSync({ root, ...opts, fix: true });
    expect(messages(fix, "ok")).toEqual([
      `${LOCAL}: permissions.allow mcp__catenext__* dipangkas (basi).`,
      `${LOCAL}: setelan Claude Code diperbarui.`,
      expect.stringContaining("terima workspace trust"),
    ]);
    expect(messages(fix, "fixable")).toEqual([]);
    await applyFileEdits(root, fix.edits);
    const pruned = json(await read(LOCAL));
    expect(pruned.model).toBe("opus");
    expect(pruned.permissions.allow).toEqual(["Bash(ls)", ...CLAUDE_ALLOW_RULES]);
    expect((await planSync({ root, ...opts, fix: true })).edits).toEqual([]);
  });

  it("warns and leaves a malformed file untouched while syncing the rest", async () => {
    await write(LOCAL, "{ not json");
    await rm(join(root, SHARED));
    const plan = await planSync({ root, ...opts, fix: true });
    expect(messages(plan, "warn")).toEqual([expect.stringContaining(`${LOCAL} bukan objek`)]);
    expect(plan.edits.map(({ path }) => path)).toEqual([SHARED]);
    await applyFileEdits(root, plan.edits);
    expect(await read(LOCAL)).toBe("{ not json");
    const removal = await planRemove({ root, platforms: ["claude-code"], onWarning: () => {} });
    expect(removal.map(({ path }) => path)).not.toContain(LOCAL);
  });

  it("does not touch Claude settings for other platforms", async () => {
    await write(LOCAL, "{ not json");
    await rm(join(root, SHARED));
    const plan = await planSync({ root, platforms: ["cursor"], fix: true, defaultCommand: NEW });
    expect(plan.edits).toEqual([]);
    expect(plan.findings).toEqual([]);
    expect(await planRemove({ root, platforms: ["cursor"] })).not.toContainEqual(
      expect.objectContaining({ path: LOCAL }),
    );
  });

  it("remove deletes managed-only files and keeps user keys", async () => {
    const sharedBefore = json(await read(SHARED));
    await write(SHARED, JSON.stringify({ ...sharedBefore, model: "opus" }, null, 2));
    const edits = await planRemove({ root, platforms: ["claude-code"] });
    expect(edits).toContainEqual(expect.objectContaining({ path: LOCAL, after: null }));
    await applyFileEdits(root, edits);
    await expect(read(LOCAL)).rejects.toThrow();
    expect(json(await read(SHARED))).toEqual({ model: "opus" });
    expect(await read(".gitignore")).toContain(".claude/settings.local.json");
  });
});

describe("local remove", () => {
  it("removes only selected adapter and preserves project, state, unrelated configs and skills", async () => {
    const config = await readConfig(root);
    const cursor = await read(".cursor/mcp.json");
    await write(".catenext/state.json", '{"private":true}');
    await write(".catenext/skills/dev.md", "keep skill");
    const edits = await planRemove({ root, platforms: ["claude-code"] });
    expect(json(await read(".mcp.json")).mcpServers.catenext).toBeTruthy();
    await applyFileEdits(root, edits);
    expect(await read(".mcp.json")).toContain("// user comment");
    expect(json(await read(".mcp.json"))).toEqual({
      mcpServers: { gh: { command: "gh", args: [] } },
    });
    expect(await read(".cursor/mcp.json")).toBe(cursor);
    expect(await readConfig(root)).toMatchObject({
      project_id: config.project_id,
      platforms: ["cursor", "codex", "antigravity"],
    });
    expect(await read(".catenext/state.json")).toBe('{"private":true}');
    expect(await read(".catenext/skills/dev.md")).toBe("keep skill");
  });

  it("keeps custom state linkage after full removal; sync does not reinstall", async () => {
    const project = await readConfig(root);
    await write(
      CONFIG_PATH,
      `${await read(CONFIG_PATH)}state_file: .catenext/skills/custom-state.md\n`,
    );
    await write(".catenext/skills/custom-state.md", '{"private":true}');
    await write(".claude/agents/local.md", "unmanaged\n");
    await write(".claude/agents/generated.md", `${SUBAGENT_MARKER}\n`);
    await applyFileEdits(root, await planRemove({ root, all: true }));
    expect(await readConfig(root)).toMatchObject({
      project_id: project.project_id,
      platforms: [],
      state_file: ".catenext/skills/custom-state.md",
    });
    expect(await read(".catenext/skills/custom-state.md")).toBe('{"private":true}');
    expect(await read(".gitignore")).toContain(".catenext/state.json");
    expect(await read(".claude/agents/local.md")).toBe("unmanaged\n");
    await expect(read(".claude/agents/generated.md")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await planRemove({ root })).toEqual([]);
    expect((await planSync({ root, fix: true, defaultCommand: NEW })).edits).toEqual([]);
  });

  it("does not delete a foreign MCP server using the same name", async () => {
    const foreign =
      '{"mcpServers":{"catenext":{"url":"https://other.example"},"other":{"command":"tool"}}}';
    await write(".agents/mcp_config.json", foreign);
    await applyFileEdits(root, await planRemove({ root, platforms: ["antigravity"] }));
    expect(await read(".agents/mcp_config.json")).toBe(foreign);
  });

  it("cleans subagent stubs across all selected platforms, CATENEXT.md, and PLATFORM_ENTRY_FILES", async () => {
    const allPlatforms = ["claude-code", "cursor", "codex", "antigravity", "opencode"] as const;
    const syncExtra = await planSync({
      root,
      platforms: ["opencode"],
      fix: false,
      defaultCommand: NEW,
    });
    await applyFileEdits(root, syncExtra.edits);
    const sub = await planSubagents(
      root,
      [{ alias: "be", role: "backend", rules: [], repos: [], scope: "project" }],
      allPlatforms,
    );
    await applyFileEdits(root, sub.edits);
    await write(
      PLATFORM_ENTRY_FILES.opencode ?? ".opencode/CATENEXT.md",
      `${ENTRY_MARKER}\n# opencode\n`,
    );

    expect(await read(MASTER_PROMPT_FILE)).toContain(MASTER_MARKER);
    const partial = await planRemove({ root, platforms: ["cursor"] });
    const partialPaths = partial.map((e) => e.path);
    expect(partialPaths).toContain(PLATFORM_ENTRY_FILES.cursor);
    expect(partialPaths).toContain(join(".cursor", "agents", "be.md"));
    expect(partialPaths).not.toContain(MASTER_PROMPT_FILE);
    expect(partialPaths).not.toContain(PLATFORM_ENTRY_FILES["claude-code"]);

    const full = await planRemove({ root });
    const fullPaths = full.map((e) => e.path);
    expect(fullPaths).toContain(MASTER_PROMPT_FILE);
    for (const p of allPlatforms) {
      const entry = PLATFORM_ENTRY_FILES[p];
      if (entry) expect(fullPaths).toContain(entry);
    }
    expect(fullPaths).toContain(join(".claude", "agents", "be.md"));
    expect(fullPaths).toContain(join(".cursor", "agents", "be.md"));
    expect(fullPaths).toContain(join(".agents", "agents", "be.md"));
    expect(fullPaths).toContain(join(".codex", "agents", "be.toml"));
    expect(fullPaths).toContain(join(".opencode", "agents", "be.md"));
    await applyFileEdits(root, full);
    await expect(read(MASTER_PROMPT_FILE)).rejects.toMatchObject({ code: "ENOENT" });
    for (const p of allPlatforms) {
      const entry = PLATFORM_ENTRY_FILES[p];
      if (entry) await expect(read(entry)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});

it("flags only missing absolute launch paths and leaves PATH commands alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catenext-stale-"));
  try {
    const script = join(dir, "_npx", "catenext.mjs");
    await mkdir(join(dir, "_npx"), { recursive: true });
    await writeFile(script, "");
    expect(entryIsStale({ command: "node", args: [script, "mcp"] })).toBe(false);
    expect(entryIsStale({ command: "node", args: [join(dir, "gone.js"), "mcp"] })).toBe(true);
    expect(entryIsStale({ command: "npx", args: ["-y", "catenext", "mcp"] })).toBe(false);
  } finally {
    await rmTemp(dir);
  }
});

describe("verifySetup", () => {
  it("memeriksa izin file state SQLite 0600 pada POSIX", async () => {
    const config = await readConfig(root);
    const state = stateFilePath(root, config);
    await writeFile(state, "");
    await chmod(state, 0o644);
    const failed = await verifySetup(root, config, ["claude-code"]);
    const stateCheckBad = failed.find((line) => line.label.includes(state));
    if (process.platform !== "win32") {
      expect(stateCheckBad?.ok).toBe(false);
      expect(stateCheckBad?.hint).toContain("chmod 600");
    }

    await chmod(state, 0o600);
    const passed = await verifySetup(root, config, ["claude-code"]);
    const stateCheckOk = passed.find((line) => line.label.includes(state));
    expect(stateCheckOk?.ok).toBe(true);
  });

  it("upgrades schema_version 1 config.yaml on sync --fix and warns on dry-run", async () => {
    const legacy = [
      "schema_version: 1",
      "project_id: 00000000-0000-4000-8000-000000000000",
      "repo_name: demo",
      "platforms: [claude-code]",
      "",
    ].join("\n");
    await writeFile(join(root, CONFIG_PATH), legacy, "utf8");
    const preview = await planSync({
      root,
      fix: false,
      defaultCommand: () => ({ command: "catenext", args: ["mcp"] }),
    });
    expect(preview.findings.some((f) => f.message.includes("schema_version 1"))).toBe(true);

    const applied = await planSync({
      root,
      fix: true,
      defaultCommand: () => ({ command: "catenext", args: ["mcp"] }),
    });
    const cfgEdit = applied.edits.find((e) => e.path === CONFIG_PATH);
    expect(cfgEdit?.after).toContain("schema_version: 2");
  });
});

describe("a project with its own CLAUDE.md", () => {
  const sync = { fix: false, defaultCommand: NEW };
  const entryCheck = async (dir: string) =>
    (await verifySetup(dir, await readConfig(dir), ["claude-code"])).find(
      (line) => line.id === "artifacts.entry.claude-code",
    );

  it.each([
    "# My project\n\nUse tabs.\n",
    "# My project\r\n\r\nUse tabs.",
    "Rules: @AGENTS.md\n",
    "We plan to try Catenext later.\n",
  ])("init adds the block once, verify accepts it, and remove restores %j", async (mine) => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-own-claude-"));
    const own = () => readFile(join(dir, "CLAUDE.md"), "utf8");
    try {
      await writeFile(join(dir, "CLAUDE.md"), mine);
      const setup = { root: dir, platforms: ["claude-code"] as const, mcpCommand: CMD };
      await applyInit(dir, await planInit({ ...setup, platforms: ["claude-code"] }));
      const withBlock = await own();
      expect(withBlock.startsWith(mine)).toBe(true);
      expect(withBlock).toContain("@CATENEXT.md");
      expect(withBlock.match(/@AGENTS\.md/g)).toHaveLength(1);
      expect(await entryCheck(dir)).toMatchObject({ ok: true });

      expect(await planInit({ ...setup, platforms: ["claude-code"] })).toEqual([]);
      expect(await planEntryPointers(dir, ["claude-code"])).toEqual([]);

      await writeFile(join(dir, "CLAUDE.md"), withBlock.replace("in full", "quickly"));
      expect(await entryCheck(dir)).toMatchObject({ ok: false, fixKey: "sync" });
      await applyFileEdits(dir, await planEntryPointers(dir, ["claude-code"]));
      expect(await own()).toBe(withBlock);

      await applyFileEdits(dir, await planRemove({ root: dir }));
      expect(await own()).toBe(mine);
    } finally {
      await rmTemp(dir);
    }
  });

  it("verify points a file without a block to plain sync, and broken markers to a manual fix", async () => {
    await write("CLAUDE.md", "mine\n");
    const missing = await entryCheck(root);
    expect(missing).toMatchObject({ ok: false, fixKey: "sync" });
    expect(missing?.hint).not.toContain("--force");
    await write("CLAUDE.md", "mine\n<!-- catenext:entry:end -->\n");
    const broken = await entryCheck(root);
    expect(broken).toMatchObject({ ok: false, hint: expect.stringContaining("SELURUH isi file") });
    expect(broken?.fixKey).toBeUndefined();
    const warnings: string[] = [];
    const edits = await planRemove({ root, onWarning: (message) => warnings.push(message) });
    expect(edits.map((e) => e.path)).not.toContain("CLAUDE.md");
    expect(warnings).toEqual([expect.stringContaining("CLAUDE.md")]);
  });

  it("leaves an AGENTS.md with broken markers alone and says so", async () => {
    const mine = `Team\n${BLOCK_START}\nno end marker\nkeep me\n`;
    await write(AGENTS_MD, mine);
    const plan = await planSync({ root, ...sync });
    expect(plan.edits).toEqual([]);
    expect(plan.findings).toContainEqual({
      level: "warn",
      message: expect.stringContaining("AGENTS.md: penanda blok Catenext rusak"),
    });
  });
});

describe("version-upgrade auto-refresh", () => {
  it("detects version mismatch from AGENTS.md block and managed stub headers only", async () => {
    expect(await detectVersionChange(root, "2.0.0")).toEqual({
      changed: false,
      previousVersions: [],
      currentVersion: "2.0.0",
    });

    await write(
      AGENTS_MD,
      `User header\n\n${BLOCK_START}\n<!-- catenext:version 1.0.0 -->\nold\n<!-- catenext:end -->\n`,
    );
    expect(await detectVersionChange(root, "1.0.0")).toEqual({
      changed: false,
      previousVersions: [],
      currentVersion: "1.0.0",
    });
    expect(await detectVersionChange(root, "2.0.0")).toEqual({
      changed: true,
      previousVersions: ["1.0.0"],
      currentVersion: "2.0.0",
    });

    // Unmanaged stub version comment is ignored; managed stub is detected.
    await write(
      AGENTS_MD,
      `${BLOCK_START}\n<!-- catenext:version 2.0.0 -->\nnew\n<!-- catenext:end -->\n`,
    );
    await write(".claude/agents/custom.md", "<!-- catenext:version 0.5.0 -->\nuser stub\n");
    expect((await detectVersionChange(root, "2.0.0", ["claude-code"])).changed).toBe(false);

    await write(
      ".claude/agents/be.md",
      `${SUBAGENT_MARKER}\n<!-- catenext:version 1.2.0 body:abc123def456 -->\nold\n`,
    );
    expect(await detectVersionChange(root, "2.0.0", ["claude-code"])).toEqual({
      changed: true,
      previousVersions: ["1.2.0"],
      currentVersion: "2.0.0",
    });
  });

  it("refreshes managed artifacts on version upgrade without --fix or --force while preserving user files", async () => {
    const cfg = await read(CONFIG_PATH);
    await write(
      CONFIG_PATH,
      `${cfg.replace("schema_version: 2", "schema_version: 1").trimEnd()}\n` +
        "isolation:\n  mode: inplace\n# keep comment\n",
    );
    await write(
      ".mcp.json",
      JSON.stringify(
        {
          mcpServers: {
            catenext: { command: "node", args: ["cli.js", "mcp", "--root", root] },
            "catenext-worker": {
              command: "node",
              args: ["cli.js", "mcp", "--role", "worker", "--root", root],
            },
            other: { command: "gh", args: [] },
          },
        },
        null,
        2,
      ),
    );
    await write(
      LOCAL,
      JSON.stringify({
        model: "opus",
        permissions: { allow: ["Bash(ls)", "mcp__catenext__*"] },
      }),
    );
    await write(
      AGENTS_MD,
      `# Team rules\n\n${BLOCK_START}\n<!-- catenext:version 1.0.0 -->\nold\n<!-- catenext:end -->\n`,
    );
    await write("CATENEXT.md", "Custom unmanaged master\n");

    const plan = await planSync({
      root,
      platforms: ["claude-code"],
      fix: false,
      version: "2.0.0",
      defaultCommand: NEW,
    });
    expect(plan.versionChanged).toBe(true);
    expect(plan.findings.some((f) => f.level === "fixable")).toBe(false);
    await applyFileEdits(root, plan.edits);

    const cfgAfter = await read(CONFIG_PATH);
    expect(cfgAfter).toContain("schema_version: 2");
    expect(cfgAfter).not.toContain("isolation:");
    expect(cfgAfter).toContain("# keep comment");

    const mcpAfter = json(await read(".mcp.json")).mcpServers;
    expect(mcpAfter["catenext-worker"]).toBeUndefined();
    expect(mcpAfter.other).toEqual({ command: "gh", args: [] });
    // Preserves working custom command while adding --platform and --role.
    expect(mcpAfter.catenext.command).toBe("node");
    expect(mcpAfter.catenext.args).toContain("cli.js");
    expect(mcpAfter.catenext.args).toContain("--platform");
    expect(mcpAfter.catenext.args).toContain("claude-code");

    const localAfter = json(await read(LOCAL));
    expect(localAfter.model).toBe("opus");
    expect(localAfter.permissions.allow).toContain("Bash(ls)");
    expect(localAfter.permissions.allow).not.toContain("mcp__catenext__*");

    const agentsAfter = await read(AGENTS_MD);
    expect(agentsAfter).toContain("# Team rules");
    expect(agentsAfter).toContain("<!-- catenext:version 2.0.0 -->");

    // Unmanaged CATENEXT.md is untouched.
    expect(await read("CATENEXT.md")).toBe("Custom unmanaged master\n");

    // Same version does not auto-fix newly introduced obsolete keys without --fix.
    await write(CONFIG_PATH, `${cfgAfter.trimEnd()}\nlease:\n  ttl_minutes: 5\n`);
    const sameVer = await planSync({
      root,
      platforms: ["claude-code"],
      fix: false,
      version: "2.0.0",
      defaultCommand: NEW,
    });
    expect(sameVer.versionChanged).toBeUndefined();
    expect(sameVer.findings.some((f) => f.level === "fixable")).toBe(true);
  });

  it("refreshes managed stubs (dropping inheritMcp) and stamps version without overwriting unmanaged stubs", async () => {
    await write(
      ".agents/agents/be.md",
      `---\nname: be\ninheritMcp: false\n---\n${SUBAGENT_MARKER}\nold body\n`,
    );
    await write(".agents/agents/fe.md", "---\nname: fe\n---\nMy custom frontend agent\n");
    const sub = await planSubagents(
      root,
      [
        { alias: "be", role: "backend", rules: ["Own API."], repos: [], scope: "project" },
        { alias: "fe", role: "frontend", rules: ["Own UI."], repos: [], scope: "project" },
      ],
      ["claude-code", "antigravity"],
      {},
      { version: "2.0.0" },
    );
    const agBe = sub.edits.find((e) => e.path === join(".agents", "agents", "be.md"));
    expect(agBe?.after).not.toContain("inheritMcp");
    expect(sub.skipped).toContain(join(".agents", "agents", "fe.md"));
    const claudeBe = sub.edits.find((e) => e.path === join(".claude", "agents", "be.md"));
    expect(claudeBe?.after).toContain("<!-- catenext:version 2.0.0 ");
  });
});

describe("non-destructive CHANGELOG.md", () => {
  it("plans creating CHANGELOG.md only when missing and leaves existing history untouched", async () => {
    // beforeEach ran init, which already created CHANGELOG.md.
    expect(await read(CHANGELOG_MD)).toContain("## [Unreleased]");
    expect((await planSync({ root, fix: false, defaultCommand: NEW })).edits).toEqual([]);

    // Custom user history must never be overwritten or removed.
    const custom = "# Changelog\n\n## [1.2.3] - 2026-01-01\n- User release note.\n";
    await write(CHANGELOG_MD, custom);
    expect(
      (await planSync({ root, fix: true, force: true, defaultCommand: NEW })).edits.map(
        (e) => e.path,
      ),
    ).not.toContain(CHANGELOG_MD);
    expect((await planInit({ root, mcpCommand: CMD })).map((e) => e.path)).not.toContain(
      CHANGELOG_MD,
    );
    expect((await planRemove({ root })).map((e) => e.path)).not.toContain(CHANGELOG_MD);
    expect(await read(CHANGELOG_MD)).toBe(custom);

    // Removing CHANGELOG.md causes sync and init to plan creating it again without writing during plan.
    await rm(join(root, CHANGELOG_MD));
    const syncPlan = await planSync({ root, fix: false, defaultCommand: NEW });
    expect(syncPlan.edits.map((e) => e.path)).toEqual([CHANGELOG_MD]);
    expect(syncPlan.edits[0]?.after).toContain("## [Unreleased]");
    await expect(read(CHANGELOG_MD)).rejects.toMatchObject({ code: "ENOENT" });
    await applyFileEdits(root, syncPlan.edits);
    expect(await read(CHANGELOG_MD)).toContain("## [Unreleased]");
  });

  it("insertChangelogUnreleasedEntry inserts once under Unreleased and creates section only when missing", () => {
    const empty = insertChangelogUnreleasedEntry("", "Add scribe persona.");
    expect(empty).toBe("# Changelog\n\n## [Unreleased]\n\n- Add scribe persona.\n");
    expect(insertChangelogUnreleasedEntry(empty, "   ")).toBe(empty);

    const noUnreleased = "# Changelog\n\n## [1.0.0]\n\n- Initial release.\n";
    const withSection = insertChangelogUnreleasedEntry(noUnreleased, "- Add changelog helper.");
    expect(withSection).toBe(
      "# Changelog\n\n## [Unreleased]\n\n- Add changelog helper.\n\n## [1.0.0]\n\n- Initial release.\n",
    );
    // Deduplicates ignoring case, bullet marker, and extra whitespace.
    expect(insertChangelogUnreleasedEntry(withSection, "add   CHANGELOG helper.")).toBe(
      withSection,
    );

    // Appends subsequent bullets in order under Unreleased without disturbing existing headings.
    const two = insertChangelogUnreleasedEntry(withSection, "Second change.");
    expect(two).toBe(
      "# Changelog\n\n## [Unreleased]\n\n- Add changelog helper.\n- Second change.\n\n## [1.0.0]\n\n- Initial release.\n",
    );

    // Works with CRLF line endings.
    const crlf = "# Changelog\r\n\r\n## [Unreleased]\r\n\r\n## [0.1.0]\r\n";
    expect(insertChangelogUnreleasedEntry(crlf, "Fix bug.")).toBe(
      "# Changelog\r\n\r\n## [Unreleased]\r\n\r\n- Fix bug.\r\n\r\n## [0.1.0]\r\n",
    );

    // Detects context/doc paths.
    expect(hasContextOrDocsChanges([".cursor/agents/be.md"])).toBe(false);
    expect(hasContextOrDocsChanges([CHANGELOG_MD])).toBe(true);
    expect(hasContextOrDocsChanges([AGENTS_MD])).toBe(true);
  });
});
