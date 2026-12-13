import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type InitAnswers,
  measurePromptBudget,
  renderRepoContext,
  sliceForPersona,
} from "@catenext/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stringify } from "yaml";
import { CONFIG_PATH, readConfig, stateFilePath } from "../core/config.js";
import { LocalService } from "../service/index.js";
import { formatSkillCatalogSummary, type SkillCatalogResult } from "../skills/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { getTestBundlePath } from "../test-helpers/stdio-helpers.js";
import { planInit } from "./index.js";
import {
  formatInitDryRunPreview,
  NON_TTY_APPLY_HELP,
  nonTtyApplyWarning,
  planInitDryRunPreview,
} from "./preview.js";

const CMD = { command: "node", args: ["cli.js"] };
let workspace: string;
let root: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "catenext-init-preview-"));
  root = join(workspace, "repo");
  await mkdir(root);
  await writeFile(join(root, "package.json"), '{"dependencies":{"hono":"4"}}');
});
afterEach(() => rmTemp(workspace));

it("previews matched seed personas and agent stubs without IO beyond planning", async () => {
  const changes = await planInit({ root, platforms: ["claude-code", "cursor"], mcpCommand: CMD });
  const preview = await planInitDryRunPreview({
    root,
    changes,
    platforms: ["claude-code", "cursor"],
    personaSeed: "matched",
    stack: ["hono"],
  });
  expect(preview.personaAliases).toEqual(expect.arrayContaining(["be", "reviewer"]));
  expect(preview.stubEdits.map((e) => e.path)).toEqual(
    expect.arrayContaining([
      join(".claude", "agents", "orchestrator.md"),
      join(".cursor", "agents", "orchestrator.md"),
      join(".claude", "agents", "be.md"),
    ]),
  );
  const lines = formatInitDryRunPreview(preview);
  expect(lines.join("\n")).toContain("(dry-run) SQLite seed");
  expect(lines.join("\n")).toContain("personas: be");
});

it("honors persona seed none in preview output", async () => {
  const changes = await planInit({ root, platforms: ["claude-code"], mcpCommand: CMD });
  const preview = await planInitDryRunPreview({
    root,
    changes,
    platforms: ["claude-code"],
    personaSeed: "none",
    stack: [],
  });
  expect(preview.personaAliases).toEqual([]);
  expect(formatInitDryRunPreview(preview).join("\n")).toContain("personas: (lewati)");
});

it("discovers pre-existing native skills during init dry-run preview without modifying them", async () => {
  const claudeSkillDir = join(root, ".claude", "skills", "existing-audit");
  await mkdir(claudeSkillDir, { recursive: true });
  await writeFile(
    join(claudeSkillDir, "SKILL.md"),
    "---\ndescription: Existing audit skill before init\n---\nAudit instructions.\n",
  );
  const changes = await planInit({ root, platforms: ["claude-code"], mcpCommand: CMD });
  const preview = await planInitDryRunPreview({
    root,
    changes,
    platforms: ["claude-code"],
    personaSeed: "matched",
    stack: ["hono"],
  });
  expect(preview.skillCatalog.entries.map((e) => [e.name, e.source_id])).toEqual([
    ["existing-audit", "claude-code:project:.claude/skills"],
  ]);
  expect(formatInitDryRunPreview(preview).join("\n")).toContain(
    "1 skill terdeteksi (0 repo, 1 native: .claude/skills (1))",
  );
  const rendered = formatInitDryRunPreview(preview).join("\n");
  expect(rendered).toContain("✓ personas: be");
  expect(rendered).toContain("✓ dokumen starter:");
  expect(rendered).toContain("(dry-run) Stub agen");
  expect(rendered).toContain("(dry-run) Skill:");
});

const answersFixture: InitAnswers = {
  schema_version: 1,
  locale: "en",
  work_style: "lean",
  platforms: ["claude-code"],
  persona_seed: "minimal",
  stack: ["python", "go"],
  isolation: { mode: "task", max_worktrees: 2, max_parallel: 2, epic_branch: true },
  commands: { test: ["uv", "run", "pytest"], test_scoped: ["go", "test", "./api/..."] },
  folder_map: [{ glob: "api/**", persona: "be" }],
  conventions: { commit: "free" },
  docs_index: [],
  confirmed: true,
};

async function fixtureAnswers(patch: Partial<InitAnswers> = {}) {
  const path = join(workspace, "answers.yaml");
  await writeFile(path, stringify({ ...answersFixture, ...patch }));
  return path;
}

function cli(args: string[], expectedStatus = 0) {
  const result = spawnSync(process.execPath, [getTestBundlePath(), ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(expectedStatus);
  return result;
}

it("validates untrusted answers without echoing their contents or running commands", async () => {
  const path = await fixtureAnswers({ confirmed: false });
  expect(cli(["init", "--answers", path, "--yes"], 1).stderr).toContain("confirmed: true");
  const preview = cli(["init", "--answers", path, "--dry-run", "--json"]);
  expect(JSON.parse(preview.stdout)).toMatchObject({
    schema_version: 1,
    applied: false,
    dry_run: true,
  });
  await fixtureAnswers({ commands: { test: ["echo", "password=synthetic-fixture-credential"] } });
  const invalid = cli(["init", "--answers", path, "--dry-run", "--json"], 1);
  expect(invalid.stderr).toContain("project_context_secret");
  expect(invalid.stdout + invalid.stderr).not.toContain("synthetic-fixture-credential");
  await writeFile(path, "template: &base [one]\nstack: *base\n");
  expect(cli(["init", "--answers", path, "--dry-run"], 1).stderr).toContain("tanpa alias");
  expect(await readdir(root)).toEqual(["package.json"]);
});

it("persists confirmed context, preserves user prompt edits and renders compact persona stubs", async () => {
  const path = await fixtureAnswers({
    commands: {
      ...answersFixture.commands,
      build: [
        process.execPath,
        "-e",
        "require('node:fs').writeFileSync('ran-command','unexpected')",
      ],
    },
  });
  await mkdir(join(root, "api"));
  const personal = "# Existing repo rules\r\nKeep this exactly.\r\n";
  await writeFile(join(root, "AGENTS.md"), personal);
  const result = cli(["init", "--answers", path, "--yes", "--json"]);
  expect(JSON.parse(result.stdout)).toMatchObject({ applied: true });
  const config = await readConfig(root);
  expect(config).toMatchObject({
    stack: ["python", "go"],
    verify: { task: answersFixture.commands.test_scoped },
    project_context: {
      confirmed: true,
      commands: expect.objectContaining(answersFixture.commands),
    },
  });
  // A legacy `isolation` block in answers is accepted but ignored (host-managed isolation).
  expect(config.isolation).toBeUndefined();
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toMatch(
    /^# Existing repo rules\r\nKeep this exactly\.\r\n/,
  );
  const rules = renderRepoContext(config.project_context, config.stack);
  expect(measurePromptBudget("repo_context", rules).withinBudget).toBe(true);
  expect(JSON.parse(cli(["context", "show", "--json"]).stdout)).toEqual({
    configured: true,
    content: rules,
  });
  const stub = await readFile(join(root, ".claude/agents/be.md"), "utf8");
  expect(stub).toMatch(/(?:No|Do not run) `catenext`/);
  expect(stub).not.toContain("./api/...");
  expect(sliceForPersona(config.project_context, "be")).toContain("Scoped test");
  expect(sliceForPersona(config.project_context, "fe")).not.toContain("Scoped test");
  expect(await readdir(root)).not.toContain("ran-command");
  expect(JSON.parse(cli(["context", "verify", "--json"]).stdout)).toMatchObject({
    ok: true,
    configured: true,
    issues: [],
  });
  const configBefore = await readFile(join(root, CONFIG_PATH), "utf8");
  cli(["init", "--answers", path, "--yes", "--json"]);
  expect(await readFile(join(root, CONFIG_PATH), "utf8")).toBe(configBefore);
});

it("reconfigures only the confirmed slice and reports drift without exposing raw file changes", async () => {
  const path = await fixtureAnswers();
  await mkdir(join(root, "api"));
  cli(["init", "--answers", path, "--yes", "--json"]);
  const original = await readConfig(root);
  await writeFile(join(root, "go.mod"), "module example.com/fixture\n");
  await rename(join(root, "api"), join(root, "backend"));
  expect(JSON.parse(cli(["context", "verify", "--json"], 1).stdout)).toMatchObject({
    issues: ["commands", "folder_map"],
  });
  const service = new LocalService(root, original);
  const brief = await service.callTool("session_brief", {});
  expect(brief.hints?.filter((line) => line.startsWith("context_drift:"))).toHaveLength(1);
  const agents = join(root, "AGENTS.md");
  const current = await readFile(agents, "utf8");
  const userText = "# Team-only text: synthetic value not for preview\n";
  await writeFile(
    agents,
    userText + current.replace(/catenext:version [^ ]+/, "catenext:version 0.0.1"),
  );
  expect(JSON.parse(cli(["context", "verify", "--json"], 1).stdout)).toMatchObject({
    issues: ["commands", "folder_map", "prompts"],
  });
  await fixtureAnswers({
    stack: ["unrelated"],
    commands: { test_scoped: ["go", "test", "./backend/..."] },
    folder_map: [{ glob: "backend/**", persona: "be" }],
    work_style: "thorough",
  });
  const args = ["init", "--reconfigure", "commands", "--answers", path, "--json"];
  const dry = cli([...args, "--dry-run"]);
  expect(dry.stdout).not.toContain("synthetic value");
  expect((await readConfig(root)).project_context).toEqual(original.project_context);
  cli([...args, "--yes"]);
  const next = await readConfig(root);
  expect(next).toMatchObject({
    stack: original.stack,
    project_context: {
      work_style: "lean",
      folder_map: answersFixture.folder_map,
      commands: { test_scoped: ["go", "test", "./backend/..."] },
    },
  });
  expect((await readFile(agents, "utf8")).startsWith(userText)).toBe(true);
  expect(JSON.parse(cli(["context", "verify", "--json"], 1).stdout)).toMatchObject({
    issues: ["folder_map"],
  });
  cli(["init", "--reconfigure", "folder_map", "--answers", path, "--yes", "--json"]);
  expect(JSON.parse(cli(["context", "verify", "--json"]).stdout)).toMatchObject({ ok: true });
});

it("skips the shutdown checkpoint for read-only setup commands with an active WAL", async () => {
  const path = await fixtureAnswers();
  await mkdir(join(root, "api"));
  cli(["init", "--answers", path, "--yes", "--json"]);
  const file = stateFilePath(root, await readConfig(root));
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE wal_fixture (id INTEGER); INSERT INTO wal_fixture VALUES (1)",
    );
    const paths = [
      file,
      `${file}-wal`,
      `${file}-shm`,
      join(root, CONFIG_PATH),
      join(root, "AGENTS.md"),
    ];
    const before = await Promise.all(paths.map((path) => readFile(path)));
    expect(before[1]?.length).toBeGreaterThan(0);
    for (const args of [
      ["init", "--answers", path, "--dry-run", "--json"],
      ["context", "show", "--json"],
      ["context", "verify", "--json"],
    ]) {
      cli(args);
      const after = await Promise.all(paths.map((path) => readFile(path)));
      expect(
        after.every((bytes, index) => bytes.equals(before[index] ?? Buffer.alloc(0))),
        args.join(" "),
      ).toBe(true);
    }
    // A normal action still uses the existing checkpoint path.
    cli(["init", "--reconfigure", "locale", "--answers", path, "--yes", "--json"]);
    const remaining = await readFile(`${file}-wal`).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return Buffer.alloc(0);
    });
    expect(remaining.length).toBe(0);
    expect((await readFile(file)).equals(before[0] ?? Buffer.alloc(0))).toBe(false);
  } finally {
    writer.close();
  }
});

it("adds platform integrations without removing deselected files, and only adds missing personas", async () => {
  const path = await fixtureAnswers();
  cli(["init", "--answers", path, "--yes", "--json"]);
  const initial = await readConfig(root);
  const service = new LocalService(root, initial);
  await service.callTool("upsert_persona", {
    alias: "be",
    role: "backend",
    rules: ["Custom rule"],
  });
  const originalMcp = await readFile(join(root, ".mcp.json"), "utf8");
  const customStub = join(root, ".claude/agents/be.md");
  const stub = await readFile(customStub, "utf8");
  await writeFile(customStub, `${stub}\nUser addition\n`);
  await fixtureAnswers({ persona_seed: "all", platforms: ["cursor"] });
  cli(["init", "--answers", path, "--reconfigure", "personas", "--json", "--yes"]);
  const { personas } = await service.callTool("list_personas", {});
  expect(personas).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ alias: "be", rules: ["Custom rule"] }),
      expect.objectContaining({ alias: "android" }),
    ]),
  );
  expect(await readFile(customStub, "utf8")).toBe(`${stub}\nUser addition\n`);
  expect((await readConfig(root)).platforms).toEqual(["claude-code"]);
  const result = cli(["init", "--answers", path, "--reconfigure", "platforms", "--json", "--yes"]);
  expect(JSON.parse(result.stdout)).toMatchObject({
    removed_platform_selections: ["claude-code"],
    applied: true,
  });
  expect((await readConfig(root)).platforms).toEqual(["cursor"]);
  expect(await readFile(join(root, ".mcp.json"), "utf8")).toBe(originalMcp);
  expect(await readFile(customStub, "utf8")).toBe(`${stub}\nUser addition\n`);
  expect(await readFile(join(root, ".cursor/mcp.json"), "utf8")).toContain("catenext");
});

it("reconfigure personas adds no catalog defaults to a project with custom personas", async () => {
  // No personas yet, so no folder_map owners either (owners must be registered personas).
  const path = await fixtureAnswers({ persona_seed: "none", folder_map: [] });
  cli(["init", "--answers", path, "--yes", "--json"]);
  const service = new LocalService(root, await readConfig(root));
  for (const alias of ["backend-dev", "frontend-dev", "qa"]) {
    await service.callTool("upsert_persona", { alias, role: alias });
  }
  await fixtureAnswers({ persona_seed: "matched" });
  const args = ["init", "--answers", path, "--reconfigure", "personas"];
  const dry = cli([...args, "--dry-run"]);
  expect(dry.stdout).toContain("personas: (tidak ada persona baru)");
  expect(dry.stdout).not.toMatch(/\.claude\/agents\/(be|reviewer)\.md/);
  cli([...args, "--yes", "--json"]);
  const { personas } = await service.callTool("list_personas", {});
  expect(personas.map((p) => p.alias).sort()).toEqual(["backend-dev", "frontend-dev", "qa"]);
});

it("non-TTY apply warning names the change count, --yes and --dry-run; help documents exit code and JSON", () => {
  const warning = nonTtyApplyWarning(3);
  expect(warning).toMatch(/^! Tidak ada yang ditulis/);
  expect(warning).toContain("3 file");
  expect(warning).toContain("--yes");
  expect(warning).toContain("--dry-run");
  expect(NON_TTY_APPLY_HELP).toContain("exit code bernilai 1");
  expect(NON_TTY_APPLY_HELP).toContain("needs_yes: true");
  expect(NON_TTY_APPLY_HELP).toContain("--dry-run");
});

it("summarizes skill-name collisions in one line; --verbose lists each", () => {
  const sources = [
    "repo",
    "claude-code:project:.claude/skills",
  ] as SkillCatalogResult["collisions"][number]["sources"];
  const catalog = {
    entries: [],
    sources: [],
    skipped: [],
    truncated: false,
    collisions: ["alpha", "beta", "gamma", "delta", "epsilon"].map((name) => ({ name, sources })),
  } as unknown as SkillCatalogResult;
  const brief = formatSkillCatalogSummary(catalog).filter((line) => line.startsWith("!"));
  expect(brief).toEqual([
    "! 5 kolisi nama skill lintas sumber (alpha, beta, gamma +2 lainnya); identitas sumber tetap dipisah. Detail: --verbose.",
  ]);
  const verbose = formatSkillCatalogSummary(catalog, { verbose: true }).filter((line) =>
    line.startsWith("!"),
  );
  expect(verbose).toHaveLength(5);
  expect(verbose[0]).toBe(
    '! Kolisi nama skill "alpha" lintas sumber (repo vs claude-code:project:.claude/skills); identitas sumber tetap dipisah.',
  );
  const none = formatSkillCatalogSummary({ ...catalog, collisions: [] });
  expect(none.some((line) => line.includes("kolisi"))).toBe(false);
});
