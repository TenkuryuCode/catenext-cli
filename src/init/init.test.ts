import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_PLATFORMS,
  INIT_ANSWERS_PATH,
  measurePromptBudget,
  type PlatformId,
  renderBootstrap,
} from "@catenext/shared";
import { parse } from "jsonc-parser";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CONFIG_PATH, readConfig } from "../core/config.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { getTestBundlePath } from "../test-helpers/stdio-helpers.js";
import { readInitAnswers } from "./answers.js";
import { inspectContextInputs } from "./detect-project.js";
import { ensureGitignore } from "./gitignore.js";
import { applyInit, planInit, renderDiff } from "./index.js";
import {
  CURSOR_WORKSPACE_FOLDER,
  entryBase,
  entryPlatform,
  entryRole,
  inspectMcp,
  MCP_SERVER_KEY,
  MCP_SERVER_KEYS,
  selectedAdapters,
} from "./mcp-config.js";
import { serverKeysFor } from "./mcp-entry.js";

const CMD = { command: "node", args: ["cli.js"] };
const PROJECT = "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f";
const PLATFORMS: PlatformId[] = [...DEFAULT_PLATFORMS, "opencode", "vscode"];
const REPO_DIR = process.platform === "win32" ? "Repo (spaces)" : 'Repo "spaces"';
let workspace: string;
let root: string;
let home: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "catenext-init-"));
  root = join(workspace, REPO_DIR);
  home = join(workspace, "fake-home");
  await mkdir(root);
  await mkdir(join(home, ".gemini", "config"), { recursive: true });
  await writeFile(join(root, "package.json"), '{"dependencies":{"hono":"4"}}');
});
afterEach(() => rmTemp(workspace));

async function write(path: string, contents: string) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), contents);
}

it("plans default adapters without writing, then applies repo-scoped launches", async () => {
  const global = join(home, ".gemini/config/mcp_config.json");
  await writeFile(global, '{"mcpServers":{"other":{}}}');
  const changes = await planInit({ root, mcpCommand: CMD });
  expect(changes.map(({ path }) => path)).toEqual([
    CONFIG_PATH,
    ".mcp.json",
    ".cursor/mcp.json",
    ".codex/config.toml",
    ".agents/mcp_config.json",
    ".claude/settings.local.json",
    ".claude/settings.json",
    ".gitignore",
    "AGENTS.md",
    "CATENEXT.md",
    "CLAUDE.md",
    ".cursor/CATENEXT.md",
    ".codex/CATENEXT.md",
    ".agents/CATENEXT.md",
    "CHANGELOG.md",
  ]);
  expect(await readdir(root)).toEqual(["package.json"]);
  expect(renderDiff(changes)).toContain("+repo_name: repo-spaces");
  expect(renderDiff(changes)).not.toContain("+isolation:");
  await applyInit(root, changes);
  const config = await readConfig(root);
  expect(config).toMatchObject({
    repo_name: "repo-spaces",
    project_name: REPO_DIR,
    stack: ["node", "hono"],
    platforms: DEFAULT_PLATFORMS,
  });
  expect(config.project_id).toMatch(/^[\da-f-]{36}$/);
  const expectedRoots = [root, CURSOR_WORKSPACE_FOLDER, root, root];
  for (const [i, adapter] of (await selectedAdapters(root, DEFAULT_PLATFORMS)).entries()) {
    const source = await readFile(join(root, adapter.path), "utf8");
    expect(inspectMcp(source, adapter)).toEqual({
      count: 1,
      entry: {
        command: "node",
        args: [
          "cli.js",
          "mcp",
          "--role",
          "orchestrator",
          "--platform",
          adapter.ids[0],
          "--root",
          expectedRoots[i],
        ],
      },
      managed: true,
      compatible: true,
    });
    if (adapter.kind !== "toml") expect(() => JSON.parse(source)).not.toThrow();
  }
  expect(await readFile(global, "utf8")).toBe('{"mcpServers":{"other":{}}}');
  const master = await readFile(join(root, "CATENEXT.md"), "utf8");
  expect(master).toContain("## Bootstrap (install if missing)");
  expect(master).toContain("npm install -g catenext");
  expect(await planInit({ root, mcpCommand: CMD })).toEqual([]);
});

it("never writes or changes isolation on fresh init or re-init", async () => {
  const init = { root, platforms: ["cursor"] as const, mcpCommand: CMD };
  await applyInit(root, await planInit(init));
  expect((await readConfig(root)).isolation).toBeUndefined();

  // A legacy isolation block from an older version is kept as-is (ignored at runtime).
  const source = await readFile(join(root, CONFIG_PATH), "utf8");
  await write(CONFIG_PATH, `${source.trimEnd()}\nisolation:\n  mode: task\n`);
  await applyInit(root, await planInit({ ...init, repoName: "updated" }));
  expect((await readConfig(root)).isolation?.mode).toBe("task");
});

it("supports OpenCode workspace JSONC and VS Code editor-managed workspace config", async () => {
  const openCode =
    '{\n  "mcp": {\n    // retain formatting\n    "other"  :  {"type":"local","command":["tool"]},\n  },\n}\n';
  await write("opencode.jsonc", openCode);
  await applyInit(root, await planInit({ root, platforms: PLATFORMS, mcpCommand: CMD }));
  const text = await readFile(join(root, "opencode.jsonc"), "utf8");
  expect(text).toContain(
    '// retain formatting\n    "other"  :  {"type":"local","command":["tool"]},',
  );
  expect(parse(text)).toMatchObject({
    mcp: {
      catenext: {
        type: "local",
        command: [
          "node",
          "cli.js",
          "mcp",
          "--role",
          "orchestrator",
          "--platform",
          "opencode",
          "--root",
          root,
        ],
        enabled: true,
      },
    },
  });
  const vscode = JSON.parse(await readFile(join(root, ".vscode/mcp.json"), "utf8"));
  expect(vscode).toEqual({
    servers: {
      catenext: {
        type: "stdio",
        command: "node",
        args: ["cli.js", "mcp", "--role", "orchestrator", "--platform", "vscode", "--root", root],
      },
    },
  });
  const pointers = [
    "CLAUDE.md",
    ".cursor/CATENEXT.md",
    ".codex/CATENEXT.md",
    ".agents/CATENEXT.md",
    ".opencode/CATENEXT.md",
    ".vscode/CATENEXT.md",
  ];
  for (const path of pointers) {
    const pointer = await readFile(join(root, path), "utf8");
    expect(pointer).toMatch(/\]\(\.{1,2}\/CATENEXT\.md\)/);
    expect(pointer).toMatch(/\]\(\.{1,2}\/AGENTS\.md\)/);
    expect(pointer).not.toContain("--if-snapshot");
  }
  const master = await readFile(join(root, "CATENEXT.md"), "utf8");
  expect(master).toContain("1) approve / 2) revise / 3) next");
  expect(master).toContain("`catenext task|review approve <id> --if-snapshot <hex> --json`");
  expect(master).not.toContain("catenext approve");
  const rules = await readFile(join(root, "AGENTS.md"), "utf8");
  expect(rules).toContain(
    "Act only on fresh, explicit approval in a direct human reply to that specific request (`1` or `approve`); `2` means revise and `3` means next, and neither runs approve.",
  );
  expect(rules).toContain("1) approve");
  expect(rules).toContain("2) revise");
  expect(rules).toContain("3) next");
  expect(rules).toContain("--if-snapshot <approval_snapshot>");
  expect(rules).toContain("board --task <id> --json");
  expect(rules).toContain("task approval never authorizes them.");
  const vscodeEntry = await readFile(join(root, ".vscode/CATENEXT.md"), "utf8");
  expect(vscodeEntry).toContain("VS Code · Catenext entry");
  expect(vscodeEntry).toContain(".github/agents/");
  expect(await planInit({ root, mcpCommand: CMD })).toEqual([]);
});

it("adds a selection without replacing project identity or previous launcher", async () => {
  await applyInit(
    root,
    await planInit({ root, projectId: PROJECT, platforms: ["cursor"], mcpCommand: CMD }),
  );
  const config = await readFile(join(root, CONFIG_PATH), "utf8");
  const cursor = await readFile(join(root, ".cursor/mcp.json"), "utf8");
  await write(CONFIG_PATH, `${config}state_file: ../project-state.json # managed by team\n`);
  await applyInit(
    root,
    await planInit({
      root,
      platforms: ["codex", "cursor"],
      mcpCommand: { command: "new", args: [] },
    }),
  );
  expect(await readConfig(root)).toMatchObject({
    project_id: PROJECT,
    platforms: ["cursor", "codex"],
    state_file: "../project-state.json",
  });
  expect(await readFile(join(root, CONFIG_PATH), "utf8")).toContain("# managed by team");
  expect(await readFile(join(root, ".cursor/mcp.json"), "utf8")).toBe(cursor);
  await expect(
    planInit({ root, projectId: "25c8b7a2-fc5a-4407-bae7-4294a5b604f2", mcpCommand: CMD }),
  ).rejects.toThrow(/identitas/);
});

it("refuses broken configs, foreign entires, symlink paths and global-only Windsurf", async () => {
  await write(".mcp.json", '{"mcpServers":{"catenext":{"url":"https://other.example"}}}');
  await expect(planInit({ root, platforms: ["claude-code"], mcpCommand: CMD })).rejects.toThrow(
    /tidak disentuh/,
  );
  await write(".mcp.json", "{broken");
  await expect(planInit({ root, platforms: ["claude-code"], mcpCommand: CMD })).rejects.toThrow(
    /JSON/,
  );
  await symlink(join(home, ".gemini/config"), join(root, ".agents"), "junction");
  await expect(planInit({ root, platforms: ["antigravity"], mcpCommand: CMD })).rejects.toThrow(
    /symlink/,
  );
  await expect(planInit({ root, platforms: ["windsurf"], mcpCommand: CMD })).rejects.toThrow(
    /global/,
  );
});

it("preserves existing AGENTS.md and allows opting out on init", async () => {
  await write("AGENTS.md", "# Team\n\nUse pnpm.\n");
  const opts = { root, mcpCommand: CMD, platforms: [] };
  expect((await planInit({ ...opts, agentsMd: false })).map(({ path }) => path)).not.toContain(
    "AGENTS.md",
  );
  await applyInit(root, await planInit(opts));
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toMatch(/^# Team\n\nUse pnpm\.\n/);
});

it("adds local state ignores once without rewriting existing rules", () => {
  const once = ensureGitignore("node_modules/\r\n");
  expect(once).toContain(".catenext/catenext.sqlite\r\n");
  expect(once).toContain(".catenext/state.json\r\n");
  expect(ensureGitignore(once)).toBe(once);
  expect(ensureGitignore("/.catenext/\n")).toBe("/.catenext/\n");
});

it("ignores .claude/settings.local.json for Claude Code only, once", () => {
  const plain = ensureGitignore("node_modules/\n");
  expect(plain).not.toContain(".claude/");
  const claude = ensureGitignore(plain, { claudeCode: true });
  expect(claude).toBe(
    `${plain}\n# Catenext: state dan cache lokal, jangan di-commit\n.claude/settings.local.json\n`,
  );
  expect(claude).not.toContain(".claude/settings.json\n");
  expect(ensureGitignore(claude, { claudeCode: true })).toBe(claude);
  for (const covered of ["/.claude/settings.local.json\n", ".claude/\n", "/.claude\n"]) {
    expect(ensureGitignore(`/.catenext/\n${covered}`, { claudeCode: true })).toBe(
      `/.catenext/\n${covered}`,
    );
  }
  expect(ensureGitignore("/.catenext/\r\n", { claudeCode: true })).toBe(
    "/.catenext/\r\n\r\n# Catenext: state dan cache lokal, jangan di-commit\r\n.claude/settings.local.json\r\n",
  );
});

it("writes Claude settings and the .gitignore line only when claude-code is selected", async () => {
  const cursorOnly = await planInit({ root, platforms: ["cursor"], mcpCommand: CMD });
  expect(cursorOnly.map(({ path }) => path)).not.toContain(".claude/settings.local.json");
  expect(cursorOnly.map(({ path }) => path)).not.toContain(".claude/settings.json");
  expect(cursorOnly.find(({ path }) => path === ".gitignore")?.after).not.toContain(".claude/");
  await applyInit(root, cursorOnly);
  const changes = await planInit({ root, platforms: ["claude-code"], mcpCommand: CMD });
  expect(changes.map(({ path }) => path)).toEqual([
    CONFIG_PATH,
    ".mcp.json",
    ".claude/settings.local.json",
    ".claude/settings.json",
    ".gitignore",
    "CLAUDE.md",
  ]);
  await applyInit(root, changes);
  const local = parse(await readFile(join(root, ".claude/settings.local.json"), "utf8"));
  expect(Object.keys(local)).toEqual(["enabledMcpjsonServers", "permissions"]);
  expect(local.enabledMcpjsonServers).toEqual(["catenext"]);
  expect(await readFile(join(root, ".gitignore"), "utf8")).toContain(
    "\n.claude/settings.local.json\n",
  );
  expect(await planInit({ root, mcpCommand: CMD })).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "avoids versioned Node command and script paths when a current symlink exists",
  async () => {
    const base = await realpath(workspace);
    const versionedDir = join(base, "package", "node", "24", "24.21.0");
    const nodeBin = join(versionedDir, "bin", "node");
    const script = join(versionedDir, "lib", "node_modules", "catenext", "dist", "index.js");
    const currentDir = join(base, "package", "node", "current");
    const currentNode = join(currentDir, "bin", "node");
    const currentScript = join(currentDir, "lib", "node_modules", "catenext", "dist", "index.js");

    await mkdir(join(nodeBin, ".."), { recursive: true });
    await mkdir(join(script, ".."), { recursive: true });
    await writeFile(nodeBin, "#!/bin/sh\nexit 0\n");
    await chmod(nodeBin, 0o755);
    await writeFile(script, "// cli\n");
    await symlink(versionedDir, currentDir, "dir");

    await applyInit(
      root,
      await planInit({
        root,
        platforms: ["antigravity"],
        mcpCommand: { command: nodeBin, args: [script] },
      }),
    );

    const antigravity = JSON.parse(await readFile(join(root, ".agents/mcp_config.json"), "utf8"));
    expect(antigravity).toEqual({
      mcpServers: {
        catenext: {
          command: currentNode,
          args: [
            currentScript,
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
  },
);

it("inspects --platform alongside --role and --root in entryBase/entryRole/entryPlatform", () => {
  const entry = {
    command: "node",
    args: ["cli.js", "mcp", "--role", "orchestrator", "--platform", "cursor", "--root", "/repo"],
  };
  expect(entryBase(entry)).toEqual({ command: "node", args: ["cli.js"] });
  expect(entryRole(entry)).toBe("orchestrator");
  expect(entryPlatform(entry)).toBe("cursor");

  const reversed = {
    command: "catenext",
    args: ["mcp", "--platform", "codex", "--allow-crud", "--role", "worker", "--root", "/repo"],
  };
  expect(entryBase(reversed)).toEqual({ command: "catenext", args: [] });
  expect(entryRole(reversed)).toBe("worker");
  expect(entryPlatform(reversed)).toBe("codex");

  const legacy = {
    command: "catenext",
    args: ["mcp", "--root", "/repo"],
  };
  expect(entryBase(legacy)).toEqual({ command: "catenext", args: [] });
  expect(entryRole(legacy)).toBeNull();
  expect(entryPlatform(legacy)).toBeNull();
});

const claudeArgs = (role: string, base: string[] = ["cli.js"]) => [
  ...base,
  "mcp",
  "--role",
  role,
  "--platform",
  "claude-code",
  "--root",
  root,
];

it("writes a single catenext server for Claude Code and is a no-op on re-run", async () => {
  await applyInit(
    root,
    await planInit({ root, platforms: ["claude-code", "cursor"], mcpCommand: CMD }),
  );
  const source = await readFile(join(root, ".mcp.json"), "utf8");
  expect(JSON.parse(source)).toEqual({
    mcpServers: {
      catenext: { command: "node", args: claudeArgs("orchestrator") },
    },
  });
  const [claude] = await selectedAdapters(root, ["claude-code"]);
  if (!claude) throw new Error("missing adapter");
  expect(inspectMcp(source, claude, MCP_SERVER_KEYS.orchestrator)).toMatchObject({
    count: 1,
    managed: true,
    compatible: true,
  });
  const cursor = JSON.parse(await readFile(join(root, ".cursor/mcp.json"), "utf8"));
  expect(Object.keys(cursor.mcpServers)).toEqual(["catenext"]);
  expect(await planInit({ root, mcpCommand: CMD })).toEqual([]);
  expect(serverKeysFor("claude-code")).toEqual(["catenext"]);
  for (const platform of ["cursor", "codex", "vscode", "opencode", "antigravity"] as const) {
    expect(serverKeysFor(platform)).toEqual([MCP_SERVER_KEY]);
  }
});

it("prunes the retired catenext-worker entry from a legacy Claude Code config", async () => {
  const legacy = `${JSON.stringify(
    {
      mcpServers: {
        catenext: { command: "catenext", args: claudeArgs("orchestrator", []) },
        "catenext-worker": { command: "catenext", args: claudeArgs("worker", []) },
      },
    },
    null,
    2,
  )}\n`;
  await write(".mcp.json", legacy);
  const changes = await planInit({ root, platforms: ["claude-code"], mcpCommand: CMD });
  const mcp = changes.find(({ path }) => path === ".mcp.json");
  expect(Object.keys(JSON.parse(mcp?.after ?? "{}").mcpServers)).toEqual(["catenext"]);
});

it("removes a managed catenext-worker entry and never touches a foreign one", async () => {
  await write(
    ".mcp.json",
    JSON.stringify({
      mcpServers: {
        "catenext-worker": { command: "node", args: claudeArgs("worker") },
      },
    }),
  );
  const pruneWarnings: string[] = [];
  await applyInit(
    root,
    await planInit({
      root,
      platforms: ["claude-code"],
      mcpCommand: CMD,
      onWarning: (message) => pruneWarnings.push(message),
    }),
  );
  const fixed = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
  expect(fixed.mcpServers["catenext-worker"]).toBeUndefined();
  expect(fixed.mcpServers.catenext.args).toEqual(claudeArgs("orchestrator"));
  expect(pruneWarnings).toEqual([expect.stringMatching(/catenext-worker dihapus/)]);

  const foreign = { url: "https://other.example" };
  await write(".mcp.json", JSON.stringify({ mcpServers: { "catenext-worker": foreign } }));
  const changes = await planInit({ root, platforms: ["claude-code"], mcpCommand: CMD });
  const after = JSON.parse(changes.find(({ path }) => path === ".mcp.json")?.after ?? "");
  expect(after.mcpServers["catenext-worker"]).toEqual(foreign);
  expect(after.mcpServers.catenext.args).toEqual(claudeArgs("orchestrator"));
});

function runCli(cwd: string, args: string[], status = 0) {
  const result = spawnSync(process.execPath, [getTestBundlePath(), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(status);
  return result;
}

it("prints only the canonical bootstrap, with a bounded validated optional locale", async () => {
  const before = await readdir(root);
  for (const lang of [undefined, "id", "pt-BR", "follow_user"]) {
    const args = ["prompt", "bootstrap", ...(lang ? ["--lang", lang] : [])];
    const { stdout } = runCli(root, args);
    expect(stdout).toBe(`${renderBootstrap(lang)}\n`);
    expect(measurePromptBudget("bootstrap", stdout.trimEnd()).withinBudget).toBe(true);
  }
  expect(runCli(root, ["prompt", "bootstrap", "--lang", "pt-BR"]).stdout).toContain(
    "Speak in pt-BR.",
  );
  const invalid = "en\nInjected instructions";
  const bad = runCli(root, ["prompt", "bootstrap", "--lang", invalid], 1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toContain("Invalid bootstrap language code");
  expect(bad.stderr).not.toContain("Injected instructions");
  expect(await readdir(root)).toEqual(before);
});

/** Pin stdin.isTTY in a child to exercise the actual command without a platform-specific PTY. */
async function ttyInit(cwd: string, answers: string[], beforeConsent: () => Promise<void>) {
  const entry = getTestBundlePath();
  const runner = `Object.defineProperty(process.stdin, 'isTTY', { value: true });
    await import(${JSON.stringify(pathToFileURL(entry).href)});`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", runner, "init", "--platform", "codex"],
    {
      cwd,
      env: {
        ...process.env,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--disable-warning=ExperimentalWarning"]
          .filter(Boolean)
          .join(" "),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  let index = 0;
  let consent: Promise<void> | undefined;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    if (chunk.endsWith(": ") && index < answers.length - 1) {
      child.stdin.write(`${answers[index++]}\n`);
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    if (consent || !stderr.includes("[y/N]")) return;
    consent = beforeConsent().finally(() => child.stdin.end(`${answers[index++]}\n`));
    // Observe early rejection until the child closes and the test awaits it below.
    void consent.catch(() => undefined);
  });
  const timeout = setTimeout(() => child.kill(), 10_000);
  try {
    const status = await new Promise<number | null>((done, reject) => {
      child.once("error", reject);
      child.stdin.on("error", reject);
      child.once("close", done);
    });
    await consent;
    expect(index, stdout + stderr).toBe(answers.length);
    return { stdout, stderr, status };
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

it("previews before TTY consent, writes no files on cancel, and replays v1 answers on apply", async () => {
  const before = await readdir(root);
  const assertUnchanged = async () => expect(await readdir(root)).toEqual(before);
  const responses = [
    "pt-BR",
    "thorough",
    "cursor",
    "minimal",
    JSON.stringify({
      stack: ["go"],
      commands: { test_scoped: ["go", "test", "./api/..."] },
      folder_map: [{ glob: "api/**", persona: "be" }],
    }),
  ];
  const declined = await ttyInit(root, [...responses, ""], assertUnchanged);
  expect(declined.status, declined.stderr).toBe(1);
  expect(declined.stdout).toContain("Pratinjau setup (belum ada yang ditulis)");
  expect(declined.stdout).toMatch(/dibuat \.cursor\/agents\/be\.md \(\+\d+ perkiraan token\)/);
  expect(declined.stdout).toContain(`dibuat ${INIT_ANSWERS_PATH}`);
  expect(declined.stderr).toContain("[y/N]");
  await assertUnchanged();

  const applied = await ttyInit(root, [...responses, "y"], assertUnchanged);
  expect(applied.status, applied.stderr).toBe(0);
  const path = join(root, INIT_ANSWERS_PATH);
  const answers = await readInitAnswers(path);
  expect(answers).toMatchObject({
    schema_version: 2,
    locale: "pt-BR",
    work_style: "thorough",
    platforms: ["cursor"],
    stack: ["go"],
    persona_seed: "minimal",
    confirmed: true,
  });
  expect(answers.isolation).toBeUndefined();
  const ttyConfig = await readConfig(root);
  expect(ttyConfig.verify?.task).toEqual(answers.commands.test_scoped);
  expect(JSON.parse(runCli(root, ["brief", "--json"]).stdout)).toMatchObject({ locale: "pt-BR" });

  const replayRoot = join(workspace, "replay");
  await mkdir(replayRoot);
  await writeFile(join(replayRoot, "package.json"), await readFile(join(root, "package.json")));
  const dry = runCli(replayRoot, ["init", "--answers", path, "--dry-run", "--json"]);
  expect(JSON.parse(dry.stdout)).toMatchObject({ applied: false });
  expect(await readdir(replayRoot)).toEqual(before);
  runCli(replayRoot, ["init", "--answers", path, "--yes", "--json"]);
  const fileConfig = await readConfig(replayRoot);
  expect(fileConfig.isolation).toBeUndefined();
  expect(fileConfig.verify).toEqual(ttyConfig.verify);
  expect(fileConfig.project_context).toEqual({
    ...ttyConfig.project_context,
    detected_at: fileConfig.project_context?.detected_at,
  });
  for (const file of ["AGENTS.md", ".cursor/agents/be.md"]) {
    expect(await readFile(join(root, file), "utf8")).toBe(
      await readFile(join(replayRoot, file), "utf8"),
    );
  }
});

it("validates --answers/--reconfigure flags, preserves existing init-answers.yaml on TTY re-init, and supports scoped reconfigure slices", async () => {
  const answersPath = join(root, "answers.yaml");
  const baseAnswers = [
    "schema_version: 1",
    "locale: en",
    "work_style: balanced",
    "platforms: [cursor, codex]",
    "persona_seed: matched",
    "stack: [go]",
    "commands:",
    "  test_scoped: [go, test, ./pkg/...]",
    "folder_map:",
    "  - glob: pkg/**",
    "    persona: be",
    "conventions:",
    "  commit: conventional",
    "docs_index: []",
    "isolation:",
    "  mode: epic",
    "  max_worktrees: 2",
  ];
  await writeFile(answersPath, `${baseAnswers.join("\n")}\nconfirmed: false\n`);
  const unconfirmedApply = runCli(root, ["init", "--answers", answersPath, "--yes", "--json"], 1);
  expect(unconfirmedApply.stderr).toContain("Menerapkan jawaban init butuh confirmed: true.");
  expect(runCli(root, ["init", "--answers", answersPath, "--dry-run", "--json"]).stdout).toContain(
    '"dry_run": true',
  );
  expect(
    runCli(root, ["init", "--answers", answersPath, "--reconfigure", "commands", "--dry-run"], 1)
      .stderr,
  ).toContain("Menerapkan jawaban init butuh confirmed: true.");

  await writeFile(answersPath, `${baseAnswers.join("\n")}\nconfirmed: true\n`);
  expect(
    runCli(root, ["init", "--answers", answersPath, "--platform", "cursor", "--yes"], 1).stderr,
  ).toContain("Pilih platform di file jawaban saja, jangan sekaligus lewat --platform.");
  expect(runCli(root, ["init", "--reconfigure", "commands"], 1).stderr).toContain(
    "--reconfigure butuh --answers <file>. Contoh: catenext init --reconfigure commands --answers .catenext/init-answers.yaml",
  );
  expect(
    runCli(root, ["init", "--answers", answersPath, "--reconfigure", "commands", "--repo", "x"], 1)
      .stderr,
  ).toContain(
    "Jangan gabungkan --reconfigure dengan override setup (--project, --project-name, --repo, --platform, --mcp-command, --mcp-arg, --no-agents-md). Contoh: catenext init --reconfigure commands --answers .catenext/init-answers.yaml",
  );

  // Before setup exists, reconfigure names the full init command to run first.
  expect(
    runCli(root, ["init", "--answers", answersPath, "--reconfigure", "commands", "--dry-run"], 1)
      .stderr,
  ).toContain(
    "Reconfigure butuh konteks repo yang sudah ada; jalankan dulu `catenext init --answers .catenext/init-answers.yaml --yes`. Contoh: catenext init --reconfigure commands --answers .catenext/init-answers.yaml",
  );

  runCli(root, ["init", "--answers", answersPath, "--yes", "--json"]);

  // The retired isolation slice is rejected by the CLI option parser.
  const isolationDry = runCli(
    root,
    ["init", "--answers", answersPath, "--reconfigure", "isolation", "--dry-run"],
    1,
  );
  expect(isolationDry.stderr).toContain("--reconfigure <slice>");

  await writeFile(
    answersPath,
    `${[
      "schema_version: 1",
      "locale: id",
      "work_style: thorough",
      "platforms: [cursor]",
      "persona_seed: all",
      "stack: [node]",
      "commands:",
      "  test_scoped: [go, test, ./cmd/...]",
      "folder_map:",
      "  - glob: cmd/**",
      "    persona: be",
      "conventions:",
      "  commit: free",
      "docs_index: []",
      "isolation:",
      "  mode: task",
      "  max_worktrees: 2",
      "confirmed: true",
    ].join("\n")}\n`,
  );

  const platRes = JSON.parse(
    runCli(root, [
      "init",
      "--answers",
      answersPath,
      "--reconfigure",
      "platforms",
      "--yes",
      "--json",
    ]).stdout,
  );
  expect(platRes.removed_platform_selections).toEqual(["codex"]);
  expect((await readConfig(root)).platforms).toEqual(["cursor"]);
  expect(await readFile(join(root, ".codex/config.toml"), "utf8")).toContain("catenext");

  const agentsBeforeLocale = await readFile(join(root, "AGENTS.md"), "utf8");
  runCli(root, ["init", "--answers", answersPath, "--reconfigure", "locale", "--yes", "--json"]);
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(agentsBeforeLocale);
  expect(JSON.parse(runCli(root, ["brief", "--json"]).stdout)).toMatchObject({ locale: "id" });

  expect((await readConfig(root)).isolation).toBeUndefined();

  const curated = "# curated\nschema_version: 1\n";
  await write(INIT_ANSWERS_PATH, curated);
  const reinit = await ttyInit(
    root,
    ["en", "lean", "cursor", "minimal", "use", "y"],
    async () => undefined,
  );
  expect(reinit.status, reinit.stderr).toBe(0);
  expect(reinit.stdout).toContain(
    `${INIT_ANSWERS_PATH} yang ada dipertahankan; tidak akan ditimpa.`,
  );
  expect(await readFile(join(root, INIT_ANSWERS_PATH), "utf8")).toBe(curated);
});

it("init, reconfigure folder_map, doctor and sync reject folder_map owners that are not personas", async () => {
  const answersPath = join(root, "answers.yaml");
  const answers = (seed: string, owners: [string, string][]) =>
    `${[
      "schema_version: 1",
      "locale: en",
      "work_style: balanced",
      "platforms: [cursor]",
      `persona_seed: ${seed}`,
      "stack: [node]",
      "commands: {}",
      owners.length ? "folder_map:" : "folder_map: []",
      ...owners.flatMap(([glob, persona]) => [`  - glob: ${glob}`, `    persona: ${persona}`]),
      "conventions:",
      "  commit: conventional",
      "docs_index: []",
      "confirmed: true",
    ].join("\n")}\n`;
  const fleetOwners: [string, string][] = [
    ["api/**", "be"],
    ["db/**", "db"],
    ["docs/**", "scribe"],
    ["e2e/**", "tester"],
  ];

  // Fresh init: the seed (`minimal` = be, fe, reviewer, scribe) is what will exist; `db` is not.
  await writeFile(
    answersPath,
    answers("minimal", [
      ["api/**", "be"],
      ["db/**", "db"],
    ]),
  );
  const fresh = runCli(root, ["init", "--answers", answersPath, "--yes"], 1);
  expect(fresh.stderr).toContain("folder_map merujuk persona tak dikenal: db (db/**)");
  expect(fresh.stderr).toContain(
    "Persona terdaftar: be [backend], fe [frontend], reviewer [reviewer], scribe [docs]",
  );
  expect(fresh.stderr).toContain("catenext persona set <alias> --role <role>");
  expect(existsSync(join(root, CONFIG_PATH))).toBe(false);

  // Fleet project: custom personas only (backend-dev, frontend-dev, qa).
  await writeFile(answersPath, answers("minimal", [["api/**", "be"]]));
  runCli(root, ["init", "--answers", answersPath, "--yes", "--json"]);
  const fleet: [string, string][] = [
    ["backend-dev", "backend"],
    ["frontend-dev", "frontend"],
    ["qa", "qa"],
  ];
  for (const [alias, role] of fleet)
    runCli(root, ["persona", "set", alias, "--role", role, "--no-sync", "--json"]);
  for (const alias of ["fe", "reviewer", "scribe"])
    runCli(root, ["persona", "remove", alias, "--no-sync", "--json"]);

  await writeFile(answersPath, answers("matched", fleetOwners));
  const configBefore = await readFile(join(root, CONFIG_PATH), "utf8");
  const reconfigure = runCli(
    root,
    ["init", "--answers", answersPath, "--reconfigure", "folder_map", "--yes"],
    1,
  );
  expect(reconfigure.stderr).toContain(
    "folder_map merujuk persona tak dikenal: db (db/**); scribe (docs/**); tester (e2e/**).",
  );
  expect(reconfigure.stderr).toContain("tester -> qa");
  expect(await readFile(join(root, CONFIG_PATH), "utf8")).toBe(configBefore);

  // Stored folder_map still names `be`; once it is removed, doctor and sync fail clearly.
  runCli(root, ["persona", "remove", "be", "--no-sync", "--json"]);
  const doctor = JSON.parse(runCli(root, ["doctor", "--json"], 1).stdout);
  expect(doctor.checks.find((c: { id: string }) => c.id === "config.folder_map")).toMatchObject({
    status: "error",
    message: expect.stringContaining("be (api/**)"),
  });
  const sync = runCli(root, ["sync", "--yes"], 1);
  expect(sync.stderr).toContain(".catenext/config.yaml folder_map merujuk persona tak dikenal");
  expect(sync.stderr).toContain("be -> backend-dev");
  expect(sync.stderr).toContain("Persona terdaftar: backend-dev [backend], frontend-dev");
});

/** English function words that never belong in Indonesian init/sync prose. */
const ENGLISH_WORDS =
  /\b(?:the|to|and|is|are|not|with|for|your|will|this|of|already|nothing|written|skipped|restart|existing|run|must|should|when|then|into|from|only|requires|unable|invalid)\b/i;

/** Drop tool/flag names, code spans and paths, then return lines that still read as English. */
function englishLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/`[^`]*`/g, " ")
        .replace(/"[^"]*"/g, " ")
        .replace(/(?:^|\s)--?[a-z][\w-]*/gi, " ")
        .replace(/\b[a-z]+(?:-[a-z]+)+\b/gi, " ")
        .replace(/\S*[/\\.]\S*/g, " "),
    )
    .filter((line) => ENGLISH_WORDS.test(line));
}

it("init and sync human output for locale id contains no English sentences", async () => {
  const answersPath = join(root, ".catenext", "init-answers.yaml");
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(
    answersPath,
    [
      "schema_version: 1",
      "locale: id",
      "work_style: balanced",
      "platforms: [claude-code, cursor]",
      "persona_seed: matched",
      "stack: [node]",
      "commands:",
      "  test: [pnpm, test]",
      "folder_map: []",
      "conventions:",
      "  commit: conventional",
      "docs_index: []",
      "confirmed: true",
      "",
    ].join("\n"),
  );
  // Same skill name in repo and native sources: collision summary must be one Indonesian line.
  for (const dir of [".claude/skills/dup-skill", ".agents/skills/dup-skill"]) {
    await write(
      `${dir}/SKILL.md`,
      "---\ndescription: Duplicate skill for collisions\n---\nBody.\n",
    );
  }
  const raw = (args: string[]) => {
    const r = spawnSync(process.execPath, [getTestBundlePath(), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--disable-warning=ExperimentalWarning"]
          .filter(Boolean)
          .join(" "),
      },
    });
    return { status: r.status, text: `${r.stdout}\n${r.stderr}` };
  };
  const dry = raw(["init", "--answers", answersPath, "--dry-run"]);
  const applied = raw(["init", "--answers", answersPath, "--yes"]);
  expect(applied.status, applied.text).toBe(0);
  expect(applied.text).toContain("Langkah Berikut");
  await rm(join(root, ".cursor/agents/be.md"));
  const needsYes = raw(["sync"]);
  expect(needsYes.status).toBe(1);
  expect(needsYes.text).toContain("! Tidak ada yang ditulis: 1 file akan berubah");
  const synced = raw(["sync", "--yes"]);
  const verbose = raw(["sync", "--dry-run", "--verbose"]);
  const all = [dry, applied, needsYes, synced, verbose].map((r) => r.text).join("\n");
  expect(all).toContain("1 kolisi nama skill lintas sumber (dup-skill)");
  expect(verbose.text).toContain('Kolisi nama skill "dup-skill" lintas sumber');
  expect(englishLines(all)).toEqual([]);
});

it("inspectContextInputs hashes only context-relevant package.json fields so version bumps do not cause context_drift", async () => {
  await write(
    "package.json",
    JSON.stringify(
      {
        name: "fixture",
        version: "1.0.0",
        description: "initial",
        scripts: { test: "vitest run" },
        engines: { node: ">=22" },
      },
      null,
      2,
    ),
  );
  const before = (await inspectContextInputs(root)).fingerprint;

  await write(
    "package.json",
    JSON.stringify(
      {
        name: "fixture",
        version: "1.0.1",
        description: "updated description",
        scripts: { test: "vitest run" },
        engines: { node: ">=22" },
      },
      null,
      2,
    ),
  );
  const afterBump = (await inspectContextInputs(root)).fingerprint;
  expect(afterBump).toBe(before);

  await write(
    "package.json",
    JSON.stringify(
      {
        name: "fixture",
        version: "1.0.1",
        scripts: { test: "vitest run", lint: "biome check ." },
        engines: { node: ">=22" },
      },
      null,
      2,
    ),
  );
  const afterScriptChange = (await inspectContextInputs(root)).fingerprint;
  expect(afterScriptChange).not.toBe(before);
});

it("auto-refreshes managed artifacts on version-upgrade planInit re-run and passes projectContext", async () => {
  await applyInit(
    root,
    await planInit({
      root,
      platforms: ["claude-code", "antigravity"],
      mcpCommand: CMD,
      version: "1.0.0",
    }),
  );
  const cfg = await readFile(join(root, CONFIG_PATH), "utf8");
  await write(
    CONFIG_PATH,
    `${cfg.trimEnd()}\nisolation:\n  mode: task\n# keep note\nproject_context:\n  schema_version: 1\n  work_style: lean\n  platforms: [claude-code, antigravity]\n  persona_seed: minimal\n  stack: [node]\n  commands: {}\n  folder_map: []\n  conventions:\n    commit: conventional\n  docs_index: []\n  detected_at: "2026-01-01T00:00:00.000Z"\n  fingerprint: ${"a".repeat(64)}\n  confirmed: true\n`,
  );
  await write(
    ".mcp.json",
    JSON.stringify({
      mcpServers: {
        catenext: { command: "node", args: ["cli.js", "mcp", "--root", root] },
      },
    }),
  );
  await write("AGENTS.md", `# Keep me\n\n${await readFile(join(root, "AGENTS.md"), "utf8")}`);
  await write("CATENEXT.md", "Custom unmanaged CATENEXT\n");

  const changes = await planInit({
    root,
    platforms: ["claude-code", "antigravity"],
    mcpCommand: { command: "other", args: [] },
    version: "2.0.0",
  });
  await applyInit(root, changes);

  const cfgAfter = await readFile(join(root, CONFIG_PATH), "utf8");
  expect(cfgAfter).not.toContain("isolation:");
  expect(cfgAfter).toContain("# keep note");

  const mcpAfter = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")).mcpServers;
  expect(mcpAfter.catenext.command).toBe("node");
  expect(mcpAfter.catenext.args).toContain("--platform");
  expect(mcpAfter.catenext.args).toContain("claude-code");

  const agentsAfter = await readFile(join(root, "AGENTS.md"), "utf8");
  expect(agentsAfter).toContain("# Keep me");
  expect(agentsAfter).toContain("<!-- catenext:version 2.0.0 -->");

  // Unmanaged CATENEXT.md stays untouched; Antigravity entry pointer uses lean profile.
  expect(await readFile(join(root, "CATENEXT.md"), "utf8")).toBe("Custom unmanaged CATENEXT\n");
  const agEntry = await readFile(join(root, ".agents/CATENEXT.md"), "utf8");
  expect(agEntry).toContain("`AGENTS.md` is auto-loaded; start with `session_brief`.");

  expect(
    await planInit({
      root,
      platforms: ["claude-code", "antigravity"],
      mcpCommand: CMD,
      version: "2.0.0",
    }),
  ).toEqual([]);
});

it("catenext sync CLI auto-refreshes project and existing managed global Antigravity stubs on version upgrade", async () => {
  const answersPath = join(root, ".catenext", "init-answers.yaml");
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(
    answersPath,
    [
      "schema_version: 1",
      "locale: id",
      "work_style: lean",
      "platforms: [antigravity]",
      "persona_seed: minimal",
      "stack: [node]",
      "commands:",
      "  test: [pnpm, test]",
      "folder_map: []",
      "conventions:",
      "  commit: conventional",
      "docs_index: []",
      "confirmed: true",
      "",
    ].join("\n"),
  );
  const runWithHome = (args: string[]) =>
    spawnSync(process.execPath, [getTestBundlePath(), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--disable-warning=ExperimentalWarning"]
          .filter(Boolean)
          .join(" "),
      },
    });

  const initRes = runWithHome(["init", "--answers", answersPath, "--yes"]);
  expect(initRes.status, initRes.stderr).toBe(0);

  // Simulate older version in AGENTS.md + stale managed global Antigravity stub + unmanaged user file.
  const agentsBefore = await readFile(join(root, "AGENTS.md"), "utf8");
  await write(
    "AGENTS.md",
    agentsBefore.replace(/catenext:version [^\s]+/, "catenext:version 0.1.0"),
  );
  const cfgBefore = await readFile(join(root, CONFIG_PATH), "utf8");
  await write(CONFIG_PATH, `${cfgBefore.trimEnd()}\nisolation:\n  mode: inplace\n`);
  const globalAgentsDir = join(home, ".gemini", "config", "agents");
  await mkdir(globalAgentsDir, { recursive: true });
  const staleGlobalBe =
    "---\nname: be\ninheritMcp: false\n---\n<!-- catenext:global -->\n<!-- catenext:persona -->\nold\n";
  await writeFile(join(globalAgentsDir, "be.md"), staleGlobalBe);
  await writeFile(join(globalAgentsDir, "custom.md"), "---\nname: custom\n---\nuser\n");

  const dry = runWithHome(["sync", "--dry-run"]);
  expect(dry.status, dry.stderr).toBe(0);
  expect(dry.stdout).toContain("Pembaruan versi Catenext terdeteksi (0.1.0 →");
  expect(dry.stdout).toContain("~/.gemini/config/agents/be.md");
  expect(englishLines(dry.stdout)).toEqual([]);
  expect(await readFile(join(globalAgentsDir, "be.md"), "utf8")).toBe(staleGlobalBe);
  expect(await readFile(join(root, CONFIG_PATH), "utf8")).toContain("isolation:");

  const noYes = runWithHome(["sync"]);
  expect(noYes.status).toBe(1);
  expect(await readFile(join(globalAgentsDir, "be.md"), "utf8")).toBe(staleGlobalBe);

  const applied = runWithHome(["sync", "--yes"]);
  expect(applied.status, applied.stderr).toBe(0);
  expect(await readFile(join(root, CONFIG_PATH), "utf8")).not.toContain("isolation:");
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).not.toContain("0.1.0");
  const refreshedGlobalBe = await readFile(join(globalAgentsDir, "be.md"), "utf8");
  expect(refreshedGlobalBe).not.toContain("inheritMcp");
  expect(refreshedGlobalBe).toContain("<!-- catenext:global -->");
  expect(await readFile(join(globalAgentsDir, "custom.md"), "utf8")).toBe(
    "---\nname: custom\n---\nuser\n",
  );
  // existingOnly: does not create orchestrator.md or skills when they were not previously installed.
  expect(existsSync(join(globalAgentsDir, "orchestrator.md"))).toBe(false);
  expect(existsSync(join(home, ".gemini", "config", "skills"))).toBe(false);
});

it("catenext init CLI auto-refreshes existing managed global Antigravity stubs on version upgrade, ensures scribe, and hints @scribe in Indonesian", async () => {
  const answersPath = join(root, ".catenext", "init-answers.yaml");
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(
    answersPath,
    [
      "schema_version: 1",
      "locale: id",
      "work_style: lean",
      "platforms: [antigravity]",
      "persona_seed: minimal",
      "stack: [node]",
      "commands:",
      "  test: [pnpm, test]",
      "folder_map: []",
      "conventions:",
      "  commit: conventional",
      "docs_index: []",
      "confirmed: true",
      "",
    ].join("\n"),
  );
  const runWithHome = (args: string[]) =>
    spawnSync(process.execPath, [getTestBundlePath(), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--disable-warning=ExperimentalWarning"]
          .filter(Boolean)
          .join(" "),
      },
    });

  // Dry-run does not create CHANGELOG.md.
  const dryInit = runWithHome(["init", "--answers", answersPath, "--dry-run"]);
  expect(dryInit.status, dryInit.stderr).toBe(0);
  expect(dryInit.stdout).toContain("CHANGELOG.md");
  expect(existsSync(join(root, "CHANGELOG.md"))).toBe(false);

  const initRes = runWithHome(["init", "--answers", answersPath, "--yes"]);
  expect(initRes.status, initRes.stderr).toBe(0);
  expect(initRes.stdout).toContain("@scribe");
  expect(englishLines(initRes.stdout)).toEqual([]);
  expect(existsSync(join(root, "CHANGELOG.md"))).toBe(true);
  expect(existsSync(join(root, ".agents", "agents", "scribe.md"))).toBe(true);

  // Remove scribe and CHANGELOG.md, then verify sync --dry-run previews and sync --yes restores both.
  runWithHome(["persona", "remove", "scribe", "--no-sync", "--json"]);
  await rm(join(root, ".agents", "agents", "scribe.md"));
  await rm(join(root, "CHANGELOG.md"));
  const syncDry = runWithHome(["sync", "--dry-run"]);
  expect(syncDry.status, syncDry.stderr).toBe(0);
  expect(syncDry.stdout).toContain("scribe");
  expect(syncDry.stdout).toContain("CHANGELOG.md");
  expect(existsSync(join(root, "CHANGELOG.md"))).toBe(false);
  expect(existsSync(join(root, ".agents", "agents", "scribe.md"))).toBe(false);

  const syncApplied = runWithHome(["sync", "--yes"]);
  expect(syncApplied.status, syncApplied.stderr).toBe(0);
  expect(syncApplied.stdout).toContain("@scribe");
  expect(englishLines(syncApplied.stdout)).toEqual([]);
  expect(existsSync(join(root, "CHANGELOG.md"))).toBe(true);
  expect(existsSync(join(root, ".agents", "agents", "scribe.md"))).toBe(true);

  // Simulate older version + stale managed global Antigravity stub + unmanaged user file.
  const agentsBefore = await readFile(join(root, "AGENTS.md"), "utf8");
  await write(
    "AGENTS.md",
    agentsBefore.replace(/catenext:version [^\s]+/, "catenext:version 0.1.0"),
  );
  const globalAgentsDir = join(home, ".gemini", "config", "agents");
  await mkdir(globalAgentsDir, { recursive: true });
  const staleGlobalBe =
    "---\nname: be\ninheritMcp: false\n---\n<!-- catenext:global -->\n<!-- catenext:persona -->\nold\n";
  await writeFile(join(globalAgentsDir, "be.md"), staleGlobalBe);
  await writeFile(join(globalAgentsDir, "custom.md"), "---\nname: custom\n---\nuser\n");

  const reinitDry = runWithHome(["init", "--answers", answersPath, "--dry-run"]);
  expect(reinitDry.status, reinitDry.stderr).toBe(0);
  expect(reinitDry.stdout).toContain("Pembaruan versi Catenext terdeteksi (0.1.0 →");
  expect(reinitDry.stdout).toContain("~/.gemini/config/agents/be.md");
  expect(englishLines(reinitDry.stdout)).toEqual([]);
  expect(await readFile(join(globalAgentsDir, "be.md"), "utf8")).toBe(staleGlobalBe);

  const reinitApplied = runWithHome(["init", "--answers", answersPath, "--yes"]);
  expect(reinitApplied.status, reinitApplied.stderr).toBe(0);
  const refreshedGlobalBe = await readFile(join(globalAgentsDir, "be.md"), "utf8");
  expect(refreshedGlobalBe).not.toContain("inheritMcp");
  expect(refreshedGlobalBe).toContain("<!-- catenext:global -->");
  expect(await readFile(join(globalAgentsDir, "custom.md"), "utf8")).toBe(
    "---\nname: custom\n---\nuser\n",
  );
  expect(existsSync(join(globalAgentsDir, "orchestrator.md"))).toBe(false);
  expect(existsSync(join(home, ".gemini", "config", "skills"))).toBe(false);
});
