import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DEFAULT_PLATFORMS, SUPPORTED_PLATFORMS } from "@catenext/shared";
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
  it("returns detected stack, recommended or overridden platforms, and defaults in --yes mode", async () => {
    await mkdir(join(root, ".opencode"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { hono: "4.0.0", react: "19.0.0" } }),
    );

    const detected = await runInitInterview(root, { yes: true });
    expect(detected).toEqual({
      platforms: ["opencode"],
      personaSeed: "matched",
      locale: "follow_user",
      stack: ["node", "react", "hono"],
    });

    const overridden = await runInitInterview(root, {
      yes: true,
      platforms: ["claude-code", "codex"],
    });
    expect(overridden.platforms).toEqual(["claude-code", "codex"]);
    expect(overridden.stack).toEqual(["node", "react", "hono"]);
  });

  it("renders numbered steps, visible defaults, and re-prompts on invalid input in interactive mode", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    const answers = ["notepad\n", "cursor\n", "invalid-seed\n", "minimal\n", "fr\n", "id\n"];
    let idx = 0;
    output.on("data", (chunk: Buffer) => {
      captured += chunk.toString("utf8");
      if (captured.endsWith(": ") && idx < answers.length) {
        input.write(answers[idx++]);
      }
    });

    const result = await runInitInterview(root, {
      isTTY: true,
      styler: createStyler({ color: false }),
      input,
      output,
    });
    input.end();

    expect(result.platforms).toEqual(["cursor"]);
    expect(result.personaSeed).toBe("minimal");
    expect(result.locale).toBe("id");

    expect(captured).toContain("[1/3]");
    expect(captured).toContain("[2/3]");
    expect(captured).toContain("[3/3]");
    expect(captured).toContain("[default:");
    expect(captured).toContain("Unsupported platform: notepad");
    expect(captured).toContain('Unsupported persona seed "invalid-seed"');
    expect(captured).toContain('Unsupported locale "fr"');
  });
});
