import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DEFAULT_PLATFORMS, InitAnswersSchema, SUPPORTED_PLATFORMS } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeAdrDocument } from "../service/docs.js";
import type { WorkflowContext } from "../service/types.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { createStyler } from "../ui/index.js";
import {
  DEFAULT_PROJECT_REQUIREMENTS,
  PROJECT_REQUIREMENTS_PATH,
  ProjectRequirementsSchema,
  readProjectRequirements,
} from "./answers.js";
import {
  buildInterviewSetup,
  buildProjectRequirementsSetup,
  parsePersonaSeed,
  parsePlatformChoices,
  parseProjectNeeds,
  parseProjectTargets,
  readBootstrapAnswers,
  runBootstrapInterview,
  runInitInterview,
  runProjectRequirementsInterview,
} from "./interview.js";
import {
  buildClaudeGlobalSetup,
  buildOpenCodeGlobalSetup,
  buildStackSuggestions,
  parseGlobalAgentStrategyChoice,
  recordStackChoiceAdr,
  resolveStackChoices,
} from "./interview-setup.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-interview-"));
});

afterEach(async () => {
  await rmTemp(root);
});

describe("buildInterviewSetup", () => {
  it("defaults to DEFAULT_PLATFORMS and excludes windsurf when no platform hints exist", () => {
    const res = buildInterviewSetup(root);
    expect(res.step).toBe("platform");
    expect(res.locale_hint).toBe("follow_user");
    expect(res.recommended_ids).toEqual([...DEFAULT_PLATFORMS]);
    expect(res.options.map((o) => o.id)).not.toContain("windsurf");
    expect(res.options.map((o) => o.id)).toEqual(
      SUPPORTED_PLATFORMS.filter((id) => id !== "windsurf"),
    );

    const claude = res.options.find((o) => o.id === "claude-code");
    const vscode = res.options.find((o) => o.id === "vscode");
    expect(claude).toMatchObject({ recommended: true, why: "Common default for this CLI." });
    expect(vscode).toMatchObject({ recommended: false, why: "Optional platform." });
  });

  it("recommends detected platforms from project files and annotates why", async () => {
    await mkdir(join(root, ".cursor"), { recursive: true });
    await writeFile(join(root, ".mcp.json"), "{}");
    await mkdir(join(root, ".codex"), { recursive: true });
    await mkdir(join(root, ".agents"), { recursive: true });
    await mkdir(join(root, ".opencode"), { recursive: true });
    await mkdir(join(root, ".vscode"), { recursive: true });

    const res = buildInterviewSetup(root, "platform");
    expect(res.recommended_ids).toEqual([
      "cursor",
      "claude-code",
      "codex",
      "antigravity",
      "opencode",
      "vscode",
    ]);
    for (const opt of res.options) {
      expect(opt.recommended).toBe(true);
      expect(opt.why).toMatch(/^Detected /);
    }
  });

  it("builds personas setup cards formatted with detected stack or unknown", () => {
    const unknown = buildInterviewSetup(root, "personas", []);
    expect(unknown.step).toBe("personas");
    expect(unknown.recommended_ids).toEqual(["matched"]);
    expect(unknown.options.map((o) => o.id)).toEqual(["matched", "minimal", "all", "none"]);
    expect(unknown.options[0]?.why).toContain("Matched to stack [unknown].");
    expect(unknown.options[0]?.label).toContain("be, fe, reviewer");

    const stacked = buildInterviewSetup(root, "personas", ["react", "hono", "android"]);
    expect(stacked.options[0]?.why).toContain("Matched to stack [react, hono, android].");
    expect(stacked.options[0]?.label).toBe("Seed for this repo: be, fe, android, reviewer");

    const backendOnly = buildInterviewSetup(root, "personas", ["node", "typescript"]);
    expect(backendOnly.options[0]?.label).toBe("Seed for this repo: be, reviewer");
  });

  it("builds locale setup cards with follow_user recommended", () => {
    const res = buildInterviewSetup(root, "locale");
    expect(res.step).toBe("locale");
    expect(res.locale_hint).toBe("follow_user");
    expect(res.recommended_ids).toEqual(["follow_user"]);
    expect(res.options.map((o) => ({ id: o.id, recommended: o.recommended }))).toEqual([
      { id: "follow_user", recommended: true },
      { id: "en", recommended: false },
      { id: "id", recommended: false },
    ]);
  });

  it("builds work_style and isolation setup cards with recommended defaults", () => {
    const style = buildInterviewSetup(root, "work_style");
    expect(style.step).toBe("work_style");
    expect(style.recommended_ids).toEqual(["balanced"]);
    expect(style.options.map((o) => o.id)).toEqual(["lean", "balanced", "thorough"]);

    const isolation = buildInterviewSetup(root, "isolation");
    expect(isolation.step).toBe("isolation");
    expect(isolation.recommended_ids).toEqual(["inplace"]);
    expect(isolation.options.map((o) => o.id)).toEqual(["epic", "task"]);
  });

  it("recommends use_existing vs create_new for Claude Code & OpenCode global agents without reading real $HOME", async () => {
    const emptyHome = await mkdtemp(join(tmpdir(), "catenext-empty-home-"));
    const populatedHome = await mkdtemp(join(tmpdir(), "catenext-populated-home-"));
    try {
      // Without options: deterministic default create_new (never reads real $HOME)
      const defaultClaude = buildClaudeGlobalSetup();
      expect(defaultClaude.step).toBe("claude_global");
      expect(defaultClaude.recommended_ids).toEqual(["create_new"]);
      expect(defaultClaude.options.find((o) => o.id === "create_new")?.recommended).toBe(true);
      expect(defaultClaude.options.find((o) => o.id === "use_existing")?.recommended).toBe(false);

      const defaultOpenCode = buildOpenCodeGlobalSetup();
      expect(defaultOpenCode.step).toBe("opencode_global");
      expect(defaultOpenCode.recommended_ids).toEqual(["create_new"]);
      expect(defaultOpenCode.options.find((o) => o.id === "create_new")?.recommended).toBe(true);
      expect(defaultOpenCode.options.find((o) => o.id === "use_existing")?.recommended).toBe(false);

      // Empty injectable homeDir -> create_new recommended
      const emptyClaude = buildInterviewSetup(root, "claude_global", [], {
        claudeHomeDir: emptyHome,
      });
      expect(emptyClaude.recommended_ids).toEqual(["create_new"]);
      expect(emptyClaude.options.map((o) => o.id)).toEqual(["use_existing", "create_new"]);

      const emptyOpenCode = buildInterviewSetup(root, "opencode_global", [], {
        opencodeHomeDir: emptyHome,
      });
      expect(emptyOpenCode.recommended_ids).toEqual(["create_new"]);
      expect(emptyOpenCode.options.map((o) => o.id)).toEqual(["use_existing", "create_new"]);

      // Populated injectable homeDir -> use_existing recommended & lists discovered agents
      await mkdir(join(populatedHome, ".claude", "agents"), { recursive: true });
      await writeFile(
        join(populatedHome, ".claude", "settings.json"),
        JSON.stringify({ model: "sonnet" }),
        "utf8",
      );
      await writeFile(
        join(populatedHome, ".claude", "agents", "be.md"),
        "---\nname: be\nmodel: opus\n---\n",
        "utf8",
      );
      await mkdir(join(populatedHome, ".config", "opencode", "agents"), { recursive: true });
      await writeFile(
        join(populatedHome, ".config", "opencode", "opencode.jsonc"),
        JSON.stringify({ model: "anthropic/claude-sonnet-4" }),
        "utf8",
      );
      await writeFile(
        join(populatedHome, ".config", "opencode", "agents", "reviewer.md"),
        "---\nname: reviewer\nmodel: openai/gpt-5\n---\n",
        "utf8",
      );

      const claudeCard = buildInterviewSetup(root, "claude_global", [], {
        claudeHomeDir: populatedHome,
      });
      expect(claudeCard.recommended_ids).toEqual(["use_existing"]);
      expect(claudeCard.ask).toContain("be");
      expect(claudeCard.options.find((o) => o.id === "use_existing")?.recommended).toBe(true);
      expect(claudeCard.options.find((o) => o.id === "create_new")?.recommended).toBe(false);

      const opencodeCard = buildInterviewSetup(root, "opencode_global", [], {
        opencodeHomeDir: populatedHome,
      });
      expect(opencodeCard.recommended_ids).toEqual(["use_existing"]);
      expect(opencodeCard.ask).toContain("reviewer");
      expect(opencodeCard.options.find((o) => o.id === "use_existing")?.recommended).toBe(true);
      expect(opencodeCard.options.find((o) => o.id === "create_new")?.recommended).toBe(false);

      // Platform & personas cards surface discovered global agents & use_existing recommendation
      const platformCard = buildInterviewSetup(root, "platform", [], { homeDir: populatedHome });
      expect(platformCard.recommended_ids).toContain("claude-code");
      expect(platformCard.recommended_ids).toContain("opencode");
      expect(platformCard.options.find((o) => o.id === "claude-code")?.why).toContain(
        "use_existing",
      );
      expect(platformCard.options.find((o) => o.id === "opencode")?.why).toContain("use_existing");
      expect(platformCard.hint).toContain("be");
      expect(platformCard.hint).toContain("reviewer");

      const personasCard = buildInterviewSetup(root, "personas", ["node"], {
        homeDir: populatedHome,
      });
      expect(personasCard.hint).toContain("Claude Code global agents detected (be)");
      expect(personasCard.hint).toContain("OpenCode global agents detected (reviewer)");

      // Choice parser
      expect(parseGlobalAgentStrategyChoice("use_existing")).toBe("use_existing");
      expect(parseGlobalAgentStrategyChoice("gunakan")).toBe("use_existing");
      expect(parseGlobalAgentStrategyChoice("create_new")).toBe("create_new");
      expect(parseGlobalAgentStrategyChoice("baru")).toBe("create_new");
      expect(parseGlobalAgentStrategyChoice("invalid")).toBeUndefined();
    } finally {
      await rmTemp(emptyHome);
      await rmTemp(populatedHome);
    }
  });
});

describe("parsePlatformChoices", () => {
  it("supports recommended/default keywords, deduplicates, and filters windsurf", () => {
    expect(parsePlatformChoices("recommended")).toEqual([...DEFAULT_PLATFORMS]);
    expect(parsePlatformChoices("default")).toEqual([...DEFAULT_PLATFORMS]);
    const detected = ["cursor", "vscode"] as const;
    expect(parsePlatformChoices("recommended", detected)).toEqual([...detected]);
    expect(parsePlatformChoices("default", detected)).toEqual([...detected]);
    expect(parsePlatformChoices("cursor, claude-code  cursor windsurf codex")).toEqual([
      "cursor",
      "claude-code",
      "codex",
    ]);
  });

  it("throws on unsupported platform identifiers", () => {
    expect(() => parsePlatformChoices("cursor, notepad")).toThrow(/Unsupported platform: notepad/);
  });
});

describe("parsePersonaSeed", () => {
  it("maps legacy default keyword to matched like ensureSeed", () => {
    expect(parsePersonaSeed("default")).toBe("matched");
    expect(parsePersonaSeed("matched")).toBe("matched");
    expect(parsePersonaSeed("all")).toBe("all");
    expect(parsePersonaSeed("bogus")).toBe("matched");
  });
});

describe("runInitInterview", () => {
  it("defaults to inplace without a TTY and leaves existing config isolation alone", async () => {
    expect(await runInitInterview(root, { isTTY: false })).toMatchObject({
      kind: "legacy",
      isolationMode: "inplace",
    });
    await mkdir(join(root, ".catenext"));
    await writeFile(join(root, ".catenext/config.yaml"), "schema_version: 1\n");
    expect(await runInitInterview(root, { isTTY: false })).toMatchObject({
      kind: "legacy",
      isolationMode: undefined,
    });
  });

  it("returns detected stack, recommended or overridden platforms, and defaults in --yes mode", async () => {
    await mkdir(join(root, ".opencode"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { hono: "4.0.0", react: "19.0.0" } }),
    );

    const detected = await runInitInterview(root, { yes: true });
    expect(detected).toEqual({
      kind: "legacy",
      platforms: ["opencode"],
      personaSeed: "matched",
      locale: "follow_user",
      isolationMode: "inplace",
      stack: ["node", "react", "hono"],
    });

    const overridden = await runInitInterview(root, {
      yes: true,
      platforms: ["claude-code", "codex"],
    });
    expect(overridden).toMatchObject({
      kind: "legacy",
      platforms: ["claude-code", "codex"],
      stack: ["node", "react", "hono"],
    });
  });

  it("produces strict v1 answers with validated choices and no writes", async () => {
    const canary = `ctnx_${"x".repeat(20)}`;
    const { result, output } = await interview([
      "invalid language",
      "pt-BR",
      "invalid style",
      "lean",
      "notepad",
      "cursor",
      "invalid seed",
      "minimal",
      "",
      JSON.stringify({ commands: { test: [canary] } }),
      JSON.stringify({ stack: ["go"], commands: { test: ["go", "test", "./..."] } }),
      "invalid isolation",
      "task",
    ]);
    expect(result).toEqual({
      kind: "versioned",
      answers: InitAnswersSchema.parse({
        schema_version: 2,
        locale: "pt-BR",
        work_style: "lean",
        platforms: ["cursor"],
        persona_seed: "minimal",
        commands: { test: ["go", "test", "./..."] },
        stack: ["go"],
        folder_map: [],
        docs_index: [],
        conventions: { commit: "free" },
        isolation: { mode: "task", max_worktrees: 2 },
        confirmed: true,
      }),
    });
    for (let step = 1; step <= 6; step++) expect(output).toContain(`[${step}/6]`);
    expect(output).toContain("extra disk space for dependencies");
    expect(output).toContain("[bawaan: follow_user]");
    expect(output).toContain("Package manager detected: none or ambiguous");
    expect(output).toContain("Isi use, skip, atau JSON valid");
    expect(output).not.toContain(canary);
    expect(await readdir(root)).toEqual([]);
  });

  it("lets a user accept detected test commands or skip them without guessing a manager", async () => {
    await writeFile(join(root, "pyproject.toml"), "[tool.pytest.ini_options]\n");
    await writeFile(join(root, "uv.lock"), "version = 1\n");
    await mkdir(join(root, "tests"));
    const { result, output } = await interview(["", "", "", "", "use", ""]);
    expect(result).toMatchObject({
      kind: "versioned",
      answers: {
        stack: ["python"],
        locale: "follow_user",
        work_style: "balanced",
        commands: { test: ["uv", "run", "pytest"] },
        folder_map: [{ glob: "tests/**", persona: "tester" }],
      },
    });
    expect(output).toContain("Package manager detected: uv");
    const skipped = await interview(["", "", "", "", "skip", ""]);
    expect(skipped.result).toMatchObject({ answers: { stack: [], folder_map: [], commands: {} } });
  });

  it("keeps legacy isolation absent on a TTY re-init", async () => {
    await mkdir(join(root, ".catenext"));
    await writeFile(
      join(root, ".catenext/config.yaml"),
      "schema_version: 1\nproject_id: 6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f\nrepo_name: repo\n",
    );
    const { result, output } = await interview(["", "", "", "", "use"]);
    expect(result.kind === "versioned" && result.answers.isolation).toBeUndefined();
    expect(output).toContain("Isolasi yang ada tidak diubah (legacy task)");
    expect(output).not.toContain("Mode isolasi [bawaan:");
  });

  it("cancels on EOF instead of silently accepting defaults", async () => {
    await expect(interview([null])).rejects.toThrow(
      "Interview setup dibatalkan. Tidak ada yang ditulis.",
    );
    expect(await readdir(root)).toEqual([]);
  });

  it("normalizes default persona seed, pre-populates existing project_context, and rejects bad repo patches", async () => {
    await mkdir(join(root, ".catenext"));
    await writeFile(
      join(root, ".catenext/config.yaml"),
      [
        "schema_version: 1",
        "project_id: 6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
        "repo_name: repo",
        "project_context:",
        "  schema_version: 1",
        "  platforms: [cursor]",
        "  work_style: thorough",
        "  persona_seed: minimal",
        "  stack: [go]",
        "  commands:",
        "    test: [go, test, ./...]",
        "  folder_map:",
        "    - glob: api/**",
        "      persona: be",
        "  conventions:",
        "    commit: conventional",
        "    branch_prefix: feat/",
        "  docs_index: []",
        "  confirmed: true",
        '  detected_at: "2026-12-01T00:00:00.000Z"',
        `  fingerprint: ${"a".repeat(64)}`,
        "",
      ].join("\n"),
    );
    const { result, output } = await interview([
      "",
      "",
      "",
      "default",
      "not-json",
      "[]",
      '{"unknown":1}',
      "use",
    ]);
    expect(result).toMatchObject({
      kind: "versioned",
      answers: {
        work_style: "thorough",
        persona_seed: "matched",
        stack: ["go"],
        commands: { test: ["go", "test", "./..."] },
        conventions: { commit: "conventional", branch_prefix: "feat/" },
      },
    });
    expect(output).toContain("[bawaan: thorough]");
    expect(output).toContain("Source: existing repo context");

    await expect(interview(["bad1", "bad2", "bad3", "bad4", "bad5"])).rejects.toThrow(
      "Terlalu banyak jawaban setup tidak valid. Tidak ada yang ditulis.",
    );
  });

  it("accepts inplace isolation answer in TTY interview and documents it on invalid input", async () => {
    const { result, output } = await interview([
      "",
      "",
      "cursor",
      "",
      "use",
      "unknown-mode",
      "INPLACE",
    ]);
    expect(output).toContain("Pilih epic, task, atau inplace.");
    expect(result).toMatchObject({
      kind: "versioned",
      answers: {
        isolation: { mode: "inplace", max_worktrees: 2 },
      },
    });
  });
});

async function interview(responses: Array<string | null>) {
  const input = new PassThrough();
  const output = new PassThrough();
  let captured = "";
  let index = 0;
  output.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    captured += text;
    if (!text.endsWith(": ")) return;
    const response = responses[index++];
    if (response == null) input.end();
    else input.write(`${response}\n`);
  });
  try {
    const result = await runInitInterview(root, {
      isTTY: true,
      styler: createStyler({ color: false }),
      input,
      output,
    });
    expect(index).toBe(responses.length);
    return { result, output: captured };
  } finally {
    input.end();
  }
}

describe("buildProjectRequirementsSetup & parsers", () => {
  it("builds all 5 requirement steps with safe recommended defaults", () => {
    const target = buildProjectRequirementsSetup("target");
    expect(target.recommended_ids).toEqual(["web"]);
    expect(target.options.map((o) => o.id)).toEqual(["web", "api", "extension", "apk"]);

    const experience = buildProjectRequirementsSetup("experience");
    expect(experience.recommended_ids).toEqual(["intermediate"]);
    expect(experience.options.map((o) => o.id)).toEqual([
      "beginner",
      "intermediate",
      "experienced",
    ]);

    const team = buildProjectRequirementsSetup("team_size");
    expect(team.recommended_ids).toEqual(["solo"]);
    expect(team.options.map((o) => o.id)).toEqual(["solo", "small", "medium", "large"]);

    const needs = buildProjectRequirementsSetup("needs");
    expect(needs.recommended_ids).toEqual(["none"]);
    expect(needs.options.map((o) => o.id)).toEqual(["none", "seo", "offline", "both"]);

    const deploy = buildProjectRequirementsSetup("deploy");
    expect(deploy.recommended_ids).toEqual(["undecided"]);
    expect(deploy.options.map((o) => o.id)).toEqual([
      "undecided",
      "vercel",
      "cloudflare",
      "docker",
      "vps",
      "store",
    ]);
  });

  it("parses project targets and SEO/offline needs", () => {
    expect(parseProjectTargets("recommended")).toEqual(["web"]);
    expect(parseProjectTargets("default")).toEqual(["web"]);
    expect(parseProjectTargets("web, api web extension apk")).toEqual([
      "web",
      "api",
      "extension",
      "apk",
    ]);
    expect(() => parseProjectTargets("desktop")).toThrow(/Unsupported target: desktop/);

    expect(parseProjectNeeds("none")).toEqual({ seo: false, offline: false });
    expect(parseProjectNeeds("seo")).toEqual({ seo: true, offline: false });
    expect(parseProjectNeeds("offline")).toEqual({ seo: false, offline: true });
    expect(parseProjectNeeds("both")).toEqual({ seo: true, offline: true });
    expect(parseProjectNeeds("seo, offline")).toEqual({ seo: true, offline: true });
    expect(parseProjectNeeds("invalid")).toBeUndefined();
  });
});

describe("runProjectRequirementsInterview", () => {
  it("uses safe defaults in --yes and non-TTY modes", async () => {
    expect(await runProjectRequirementsInterview(root, { isTTY: false })).toEqual({
      kind: "requirements",
      answers: DEFAULT_PROJECT_REQUIREMENTS,
      replayed: false,
      savedPath: undefined,
    });
    expect(await runProjectRequirementsInterview(root, { yes: true })).toEqual({
      kind: "requirements",
      answers: DEFAULT_PROJECT_REQUIREMENTS,
      replayed: false,
      savedPath: undefined,
    });
    expect(await readdir(root)).toEqual([]);
  });

  it("completes happy path in <=5 questions, persists YAML, and replays non-interactively", async () => {
    const { result, output } = await requirementsInterview(
      ["web, api", "experienced", "small", "both", "cloudflare", "y"],
      { save: true },
    );
    expect(result).toMatchObject({
      kind: "requirements",
      replayed: false,
      answers: {
        schema_version: 1,
        targets: ["web", "api"],
        experience: "experienced",
        team_size: "small",
        needs: { seo: true, offline: true },
        deploy: "cloudflare",
        confirmed: true,
      },
    });
    for (let step = 1; step <= 5; step++) expect(output).toContain(`[${step}/5]`);
    expect(output).toContain("Ringkasan kebutuhan proyek:");

    const yamlPath = join(root, PROJECT_REQUIREMENTS_PATH);
    expect(result.savedPath).toBeTruthy();
    const persisted = await readProjectRequirements(yamlPath);
    expect(persisted).toEqual(result.answers);

    const replayRoot = await mkdtemp(join(tmpdir(), "catenext-req-replay-"));
    try {
      const replayed = await runProjectRequirementsInterview(replayRoot, {
        isTTY: false,
        answersFile: yamlPath,
        save: true,
      });
      expect(replayed.replayed).toBe(true);
      expect(replayed.answers).toEqual(persisted);
      expect(await readProjectRequirements(join(replayRoot, PROJECT_REQUIREMENTS_PATH))).toEqual(
        persisted,
      );
    } finally {
      await rmTemp(replayRoot);
    }
  });

  it("applies safe defaults when pressing enter for all prompts", async () => {
    const { result } = await requirementsInterview(["", "", "", "", "", ""]);
    expect(result.answers).toEqual(ProjectRequirementsSchema.parse(DEFAULT_PROJECT_REQUIREMENTS));
    expect(await readdir(root)).toEqual([]);
  });

  it("supports retry (ulangi) mid-interview and at confirmation", async () => {
    const { result, output } = await requirementsInterview([
      "apk",
      "beginner",
      "ulangi",
      "extension",
      "intermediate",
      "medium",
      "offline",
      "store",
      "ulangi",
      "api",
      "experienced",
      "large",
      "none",
      "docker",
      "y",
    ]);
    expect(output).toContain("Mengulang interview dari awal...");
    expect(result.answers).toEqual({
      schema_version: 1,
      targets: ["api"],
      experience: "experienced",
      team_size: "large",
      needs: { seo: false, offline: false },
      deploy: "docker",
      confirmed: true,
    });
  });

  it("cancels cleanly on batal, confirmation decline, EOF, and excessive invalid inputs", async () => {
    await expect(requirementsInterview(["web", "batal"])).rejects.toThrow(
      "Interview kebutuhan proyek dibatalkan. Tidak ada yang ditulis.",
    );
    await expect(
      requirementsInterview(["web", "intermediate", "solo", "none", "undecided", "n"]),
    ).rejects.toThrow("Interview kebutuhan proyek dibatalkan. Tidak ada yang ditulis.");
    await expect(requirementsInterview([null])).rejects.toThrow(
      "Interview kebutuhan proyek dibatalkan. Tidak ada yang ditulis.",
    );
    await expect(requirementsInterview(["bad1", "bad2", "bad3", "bad4", "bad5"])).rejects.toThrow(
      "Terlalu banyak jawaban kebutuhan proyek tidak valid. Tidak ada yang ditulis.",
    );
    expect(await readdir(root)).toEqual([]);
  });

  it("rejects unconfirmed, invalid, or symlinked answers YAML on replay", async () => {
    const unconfirmed = join(root, "unconfirmed.yaml");
    await writeFile(
      unconfirmed,
      [
        "schema_version: 1",
        "targets: [web]",
        "experience: intermediate",
        "team_size: solo",
        "needs:",
        "  seo: false",
        "  offline: false",
        "deploy: undecided",
        "confirmed: false",
        "",
      ].join("\n"),
    );
    await expect(
      runProjectRequirementsInterview(root, { isTTY: false, answersFile: unconfirmed }),
    ).rejects.toThrow("Menerapkan jawaban kebutuhan proyek butuh confirmed: true.");

    const link = join(root, "link.yaml");
    await symlink(unconfirmed, link);
    await expect(readProjectRequirements(link)).rejects.toThrow(
      "Jawaban kebutuhan proyek tidak valid",
    );
  });
});

async function requirementsInterview(
  responses: Array<string | null>,
  opts: { save?: boolean } = {},
) {
  const input = new PassThrough();
  const output = new PassThrough();
  let captured = "";
  let index = 0;
  output.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    captured += text;
    if (!text.endsWith(": ")) return;
    const response = responses[index++];
    if (response == null) input.end();
    else input.write(`${response}\n`);
  });
  try {
    const result = await runProjectRequirementsInterview(root, {
      isTTY: true,
      save: opts.save,
      styler: createStyler({ color: false }),
      input,
      output,
    });
    expect(index).toBe(responses.length);
    return { result, output: captured };
  } finally {
    input.end();
  }
}

describe("stack suggestions, choice resolution, and ADR persistence", () => {
  it("generates 2-3 options per target with rationale & trade-offs without writing scaffold files", async () => {
    const spaSuggestions = buildStackSuggestions({
      ...DEFAULT_PROJECT_REQUIREMENTS,
      targets: ["web", "api", "extension", "apk"],
      needs: { seo: false, offline: false },
    });

    expect(spaSuggestions.allow_custom).toBe(true);
    expect(spaSuggestions.targets).toHaveLength(4);

    for (const block of spaSuggestions.targets) {
      expect(block.options.length).toBeGreaterThanOrEqual(2);
      expect(block.options.length).toBeLessThanOrEqual(3);
      expect(block.options.filter((o) => o.recommended)).toHaveLength(1);
      for (const opt of block.options) {
        expect(opt.why.trim().length).toBeGreaterThan(10);
        expect(opt.tradeoff.trim().length).toBeGreaterThan(10);
      }
    }

    const webSpa = spaSuggestions.targets.find((t) => t.target === "web");
    expect(webSpa?.mode).toBe("spa");
    expect(webSpa?.options.map((o) => o.id)).toEqual(["vite-react", "vite-vue", "sveltekit"]);

    const seoSuggestions = buildStackSuggestions({
      ...DEFAULT_PROJECT_REQUIREMENTS,
      targets: ["web"],
      needs: { seo: true, offline: false },
    });
    const webSeo = seoSuggestions.targets[0];
    expect(webSeo?.mode).toBe("seo");
    expect(webSeo?.options.map((o) => o.id)).toEqual(["nextjs", "nuxt", "astro"]);

    // Suggestions must not create any files in the project directory
    expect(await readdir(root)).toEqual([]);
  });

  it("resolves both suggested option selections and custom user-entered stacks", () => {
    const req = {
      ...DEFAULT_PROJECT_REQUIREMENTS,
      targets: ["web", "api", "extension", "apk"] as const,
      needs: { seo: true, offline: false },
    };
    const decision = resolveStackChoices(
      { ...req, targets: [...req.targets] },
      {
        web: "recommended",
        api: { optionId: "laravel", rationale: "Tim sudah terbiasa dengan Laravel." },
        extension: "custom:Vanilla TS + WebExtension Polyfill",
        apk: { custom: "Kotlin Multiplatform", rationale: "Butuh native performance penuh." },
      },
    );

    expect(decision.decidedBy).toBe("user");
    expect(decision.choices).toEqual([
      expect.objectContaining({
        target: "web",
        source: "suggested",
        optionId: "nextjs",
        stack: "Next.js (React)",
      }),
      expect.objectContaining({
        target: "api",
        source: "suggested",
        optionId: "laravel",
        stack: "Laravel (PHP)",
        rationale: "Tim sudah terbiasa dengan Laravel.",
      }),
      expect.objectContaining({
        target: "extension",
        source: "custom",
        stack: "Vanilla TS + WebExtension Polyfill",
      }),
      expect.objectContaining({
        target: "apk",
        source: "custom",
        stack: "Kotlin Multiplatform",
        rationale: "Butuh native performance penuh.",
      }),
    ]);

    // Bare string outside suggested list also resolves as custom stack
    const bareCustom = resolveStackChoices(
      { ...DEFAULT_PROJECT_REQUIREMENTS, targets: ["api"] },
      { api: "Go + Gin" },
    );
    expect(bareCustom.choices[0]).toMatchObject({
      target: "api",
      source: "custom",
      stack: "Go + Gin",
    });
  });

  it("rejects missing targets, ambiguous selections, or secrets in custom stack", () => {
    const req = { ...DEFAULT_PROJECT_REQUIREMENTS, targets: ["web", "api"] as const };
    const mutableReq = { ...req, targets: [...req.targets] };

    expect(() => resolveStackChoices(mutableReq, { web: "vite-react" })).toThrow(/belum diisi/i);
    expect(() =>
      resolveStackChoices(mutableReq, {
        web: { optionId: "vite-react", custom: "SolidJS" },
        api: "nestjs",
      }),
    ).toThrow(/ambigu/i);
    expect(() =>
      resolveStackChoices(mutableReq, {
        web: "vite-react",
        api: { custom: "Custom https://user:secretpass@example.com/repo" },
      }),
    ).toThrow(/tidak valid/i);
  });

  it("writes ADR to docs/ (and optional WorkflowContext) without creating any scaffold files", async () => {
    const req = {
      ...DEFAULT_PROJECT_REQUIREMENTS,
      targets: ["web", "api"] as const,
      needs: { seo: false, offline: false },
    };
    const mutableReq = { ...req, targets: [...req.targets] };
    const decision = resolveStackChoices(mutableReq, {
      web: "vite-vue",
      api: { custom: "Rust + Axum", rationale: "Latensi rendah dan aman memori." },
    });

    const wfStub = {
      project: { documents: [] },
      iso: "2026-12-02T00:00:00.000Z",
      repo: "demo-app",
      dirty: () => {},
    } as unknown as WorkflowContext;

    const saved = await recordStackChoiceAdr(root, decision, {
      date: "2026-12-02",
      wf: wfStub,
    });

    expect(saved.slug).toBe("adr-stack-choice");
    expect(saved.path).toBe("docs/adr-stack-choice.md");
    expect(saved.document).toMatchObject({
      slug: "adr-stack-choice",
      kind: "decision",
      version: 1,
    });

    const adrBody = await readFile(join(root, "docs", "adr-stack-choice.md"), "utf8");
    expect(adrBody).toContain("# ADR: Pemilihan Stack Proyek");
    expect(adrBody).toContain("Vite + Vue");
    expect(adrBody).toContain("Rust + Axum");
    expect(adrBody).toContain("custom (di luar daftar saran)");
    expect(adrBody).toContain("Tidak ada scaffold proyek yang dibuat otomatis");

    // Only docs/ should exist at project root — no package.json, src/, etc.
    expect(await readdir(root)).toEqual(["docs"]);
    expect(await readdir(join(root, "docs"))).toEqual(["adr-stack-choice.md"]);
  });

  it("rejects path traversal and symlinks when writing ADR documents", async () => {
    await expect(
      writeAdrDocument({
        root,
        slug: "../escape",
        title: "Invalid",
        content: "# Invalid",
      }),
    ).rejects.toThrow(/Slug ADR tidak valid/);

    const outside = await mkdtemp(join(tmpdir(), "catenext-adr-outside-"));
    try {
      await symlink(outside, join(root, "docs"));
      await expect(
        writeAdrDocument({
          root,
          slug: "adr-stack-choice",
          title: "Symlink",
          content: "# Symlink",
        }),
      ).rejects.toThrow(/symlink/i);
    } finally {
      await rmTemp(outside);
    }
  });
});

describe("runBootstrapInterview", () => {
  it("returns deterministic in-memory defaults in non-TTY without writing files", async () => {
    const result = await runBootstrapInterview(root, { isTTY: false });
    expect(result.replayed).toBe(false);
    expect(result.interactive).toBe(false);
    expect(result.requirements).toEqual(DEFAULT_PROJECT_REQUIREMENTS);
    expect(result.stackDecision.choices).toHaveLength(1);
    expect(result.stackDecision.choices[0]?.target).toBe("web");
    expect(result.layout).toBe("polyrepo");
    expect(result.repoPaths).toEqual({ web: "." });
    expect(await readdir(root)).toEqual([]);
  });

  it("replays full BootstrapAnswers YAML including custom stack, monorepo, and feature_idea", async () => {
    const answersPath = join(root, "bootstrap-answers.yaml");
    await writeFile(
      answersPath,
      [
        "schema_version: 1",
        "requirements:",
        "  schema_version: 1",
        "  targets: [web, api]",
        "  experience: experienced",
        "  team_size: small",
        "  needs:",
        "    seo: false",
        "    offline: false",
        "  deploy: docker",
        "  confirmed: true",
        "stacks:",
        "  web: vite-react",
        "  api:",
        "    custom: Rust + Axum",
        "    rationale: Performa tinggi untuk API",
        "layout: monorepo",
        "workspace_tool: turbo",
        "platforms: [claude-code]",
        "feature_idea: User authentication and workspace dashboard",
        "confirmed: true",
      ].join("\n"),
      "utf8",
    );

    const parsed = await readBootstrapAnswers(answersPath);
    expect(parsed.kind).toBe("bootstrap");

    const result = await runBootstrapInterview(root, {
      isTTY: false,
      answersFile: answersPath,
    });
    expect(result.replayed).toBe(true);
    expect(result.layout).toBe("monorepo");
    expect(result.workspaceTool).toBe("turbo");
    expect(result.platforms).toEqual(["claude-code"]);
    expect(result.featureIdea).toBe("User authentication and workspace dashboard");
    expect(result.stackDecision.choices).toMatchObject([
      { target: "web", source: "suggested", optionId: "vite-react" },
      { target: "api", source: "custom", stack: "Rust + Axum" },
    ]);
  });

  it("replays ProjectRequirements-only YAML and rejects unconfirmed or secret answers", async () => {
    const reqPath = join(root, "reqs.yaml");
    await writeFile(
      reqPath,
      [
        "schema_version: 1",
        "targets: [web, api]",
        "experience: intermediate",
        "team_size: small",
        "needs:",
        "  seo: true",
        "  offline: false",
        "deploy: vercel",
        "confirmed: true",
      ].join("\n"),
      "utf8",
    );
    const result = await runBootstrapInterview(root, { isTTY: false, answersFile: reqPath });
    expect(result.replayed).toBe(true);
    expect(result.layout).toBe("monorepo");
    expect(result.stackDecision.choices.map((c) => c.optionId)).toEqual(["nextjs", "nestjs"]);

    const unconfirmed = join(root, "unconfirmed.yaml");
    await writeFile(
      unconfirmed,
      [
        "schema_version: 1",
        "targets: [web]",
        "experience: intermediate",
        "team_size: solo",
        "needs: { seo: false, offline: false }",
        "deploy: undecided",
        "confirmed: false",
      ].join("\n"),
      "utf8",
    );
    await expect(
      runBootstrapInterview(root, { isTTY: false, answersFile: unconfirmed }),
    ).rejects.toThrow(/confirmed: true/);
  });

  it("runs interactive TTY bootstrap interview end-to-end in memory", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let stdoutText = "";
    const answers = [
      "web,api", // 1/5 targets
      "intermediate", // 2/5 experience
      "small", // 3/5 team_size
      "none", // 4/5 needs
      "docker", // 5/5 deploy
      "y", // confirm requirements
      "vite-react", // stack web
      "custom: Go + Gin", // stack api
      "monorepo", // layout
      "pnpm", // workspace tool
      "claude-code", // platforms
      "Task management board", // optional feature idea
    ];
    let index = 0;
    output.setEncoding("utf8").on("data", (chunk: string) => {
      stdoutText += chunk;
      if (!chunk.endsWith(": ")) return;
      const next = answers[index++];
      if (next !== undefined) input.write(`${next}\n`);
    });

    const result = await runBootstrapInterview(root, {
      isTTY: true,
      input,
      output,
      styler: createStyler({ color: false }),
    });
    input.end();
    expect(index).toBe(answers.length);
    expect(result.interactive).toBe(true);
    expect(result.replayed).toBe(false);
    expect(result.requirements.targets).toEqual(["web", "api"]);
    expect(result.stackDecision.choices).toMatchObject([
      { target: "web", source: "suggested", optionId: "vite-react" },
      { target: "api", source: "custom", stack: "Go + Gin" },
    ]);
    expect(result.layout).toBe("monorepo");
    expect(result.workspaceTool).toBe("pnpm");
    expect(result.platforms).toEqual(["claude-code"]);
    expect(result.featureIdea).toBe("Task management board");
    expect(stdoutText).toContain("Trade-off:");
    expect(await readdir(root)).toEqual([]);
  });

  it("replays target x layout matrix (web, api, extension, apk + custom) without writing files", async () => {
    const polyCases = [
      { target: "web", stack: "nextjs", expectedSource: "suggested", expectedOption: "nextjs" },
      { target: "api", stack: "Go + Gin", expectedSource: "custom", expectedOption: undefined },
      { target: "extension", stack: "wxt", expectedSource: "suggested", expectedOption: "wxt" },
      {
        target: "apk",
        stack: "Kotlin Multiplatform",
        expectedSource: "custom",
        expectedOption: undefined,
      },
    ] as const;

    for (const c of polyCases) {
      const answersPath = join(root, `poly-${c.target}.yaml`);
      await writeFile(
        answersPath,
        [
          "schema_version: 1",
          "requirements:",
          "  schema_version: 1",
          `  targets: [${c.target}]`,
          "  experience: intermediate",
          "  team_size: solo",
          "  needs: { seo: true, offline: false }",
          "  deploy: undecided",
          "  confirmed: true",
          "stacks:",
          c.expectedSource === "custom"
            ? `  ${c.target}:\n    custom: ${c.stack}\n    rationale: Custom stack test`
            : `  ${c.target}: ${c.stack}`,
          "layout: polyrepo",
          "repo_paths:",
          `  ${c.target}: .`,
          "platforms: [claude-code]",
          "confirmed: true",
        ].join("\n"),
        "utf8",
      );
      const res = await runBootstrapInterview(root, { isTTY: false, answersFile: answersPath });
      expect(res.replayed).toBe(true);
      expect(res.layout).toBe("polyrepo");
      expect(res.repoPaths).toEqual({ [c.target]: "." });
      expect(res.stackDecision.choices[0]).toMatchObject({
        target: c.target,
        source: c.expectedSource,
        ...(c.expectedOption ? { optionId: c.expectedOption } : { stack: c.stack }),
      });
    }

    const monoPath = join(root, "mono-all.yaml");
    await writeFile(
      monoPath,
      [
        "schema_version: 1",
        "requirements:",
        "  schema_version: 1",
        "  targets: [web, api, extension, apk]",
        "  experience: experienced",
        "  team_size: small",
        "  needs: { seo: false, offline: true }",
        "  deploy: docker",
        "  confirmed: true",
        "stacks:",
        "  web: vite-react",
        "  api:",
        "    custom: Rust + Axum",
        "    rationale: High-throughput API",
        "  extension: wxt",
        "  apk: expo",
        "layout: monorepo",
        "workspace_tool: turbo",
        "platforms: [claude-code]",
        "confirmed: true",
      ].join("\n"),
      "utf8",
    );
    const monoRes = await runBootstrapInterview(root, { isTTY: false, answersFile: monoPath });
    expect(monoRes.replayed).toBe(true);
    expect(monoRes.layout).toBe("monorepo");
    expect(monoRes.workspaceTool).toBe("turbo");
    expect(monoRes.stackDecision.choices.map((c) => [c.target, c.source])).toEqual([
      ["web", "suggested"],
      ["api", "custom"],
      ["extension", "suggested"],
      ["apk", "suggested"],
    ]);
  });
});
