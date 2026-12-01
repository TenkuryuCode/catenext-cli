import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DEFAULT_PLATFORMS, InitAnswersSchema, SUPPORTED_PLATFORMS } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { createStyler } from "../ui/index.js";
import {
  buildInterviewSetup,
  parsePersonaSeed,
  parsePlatformChoices,
  runInitInterview,
} from "./interview.js";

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
    expect(isolation.recommended_ids).toEqual(["epic"]);
    expect(isolation.options.map((o) => o.id)).toEqual(["epic", "task"]);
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
  it("defaults to epic without a TTY and leaves existing config isolation alone", async () => {
    expect(await runInitInterview(root, { isTTY: false })).toMatchObject({
      kind: "legacy",
      isolationMode: "epic",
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
      isolationMode: "epic",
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
        schema_version: 1,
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
    expect(output).toContain("[default: follow_user]");
    expect(output).toContain("Package manager detected: none or ambiguous");
    expect(output).toContain("Enter use, skip, or valid JSON");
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
    expect(output).toContain("Existing isolation unchanged (legacy task)");
    expect(output).not.toContain("Isolation mode [default:");
  });

  it("cancels on EOF instead of silently accepting defaults", async () => {
    await expect(interview([null])).rejects.toThrow("Setup interview cancelled. Nothing written.");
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
    expect(output).toContain("[default: thorough]");
    expect(output).toContain("Source: existing repo context");

    await expect(interview(["bad1", "bad2", "bad3", "bad4", "bad5"])).rejects.toThrow(
      "Too many invalid setup answers. Nothing written.",
    );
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
