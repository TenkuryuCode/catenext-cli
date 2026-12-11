import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_PATH, readConfig, stateFilePath } from "../core/config.js";
import { loadProject } from "../db/project-codec.js";
import { LocalStore } from "../db/store.js";
import { PROJECT_REQUIREMENTS_PATH } from "../init/answers.js";
import {
  buildFirstTaskPrompt,
  buildInterviewSetup,
  buildWorkflowPresetSetup,
  parseWorkflowPreset,
  resolveWorkflowPreset,
  WORKFLOW_PRESETS,
} from "../init/interview-setup.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { slow } from "../test-helpers/slow.js";
import { getTestBundlePath } from "../test-helpers/stdio-helpers.js";
import { createStyler } from "../ui/index.js";
import {
  applyWorkflowPresetToConfigYaml,
  formatStartSummary,
  planStartSteps,
  registerStartCommand,
  resolveStartMode,
  runStartSteps,
} from "./start.js";

const plain = createStyler({ color: false });

describe("resolveStartMode", () => {
  it("defaults to dry-run without a TTY and asks on a TTY", () => {
    expect(resolveStartMode({ isTTY: false })).toBe("dry-run");
    expect(resolveStartMode({ isTTY: true })).toBe("ask");
    expect(resolveStartMode({ yes: true, isTTY: false })).toBe("apply");
    expect(resolveStartMode({ yes: true, dryRun: true, isTTY: true })).toBe("dry-run");
  });
});

describe("planStartSteps", () => {
  it("runs init, sync, index, doctor, verify in order when applying", () => {
    const steps = planStartSteps({ apply: true, configured: false, platforms: ["claude-code"] });
    expect(steps.map((s) => s.id)).toEqual(["init", "sync", "index", "doctor", "verify"]);
    expect(steps.map((s) => s.args)).toEqual([
      ["init", "--yes", "--platform", "claude-code"],
      ["sync", "--yes", "--platform", "claude-code"],
      ["index"],
      ["doctor"],
      ["verify", "--platform", "claude-code"],
    ]);
  });

  it("dry-run never plans a writing step", () => {
    const fresh = planStartSteps({ apply: false, configured: false });
    expect(fresh.map((s) => s.args)).toEqual([["init", "--dry-run"], null, null, null, null]);
    const existing = planStartSteps({ apply: false, configured: true });
    expect(existing.map((s) => s.args)).toEqual([
      ["init", "--dry-run"],
      ["sync", "--dry-run"],
      null,
      ["doctor"],
      ["verify"],
    ]);
    for (const args of existing.flatMap((s) => (s.args ? [s.args] : []))) {
      expect(args).not.toContain("--yes");
      expect(args).not.toContain("--fix");
    }
  });
});

describe("runStartSteps", () => {
  it("stops after a failing critical step and keeps running checks", async () => {
    const calls: string[] = [];
    const steps = planStartSteps({ apply: true, configured: true });
    const syncFails = await runStartSteps(
      steps,
      async (args) => {
        calls.push(args[0] ?? "");
        return args[0] === "sync" ? 1 : 0;
      },
      () => {},
      plain,
    );
    expect(calls).toEqual(["init", "sync"]);
    expect(syncFails.map((r) => r.status)).toEqual([
      "ok",
      "failed",
      "not-run",
      "not-run",
      "not-run",
    ]);

    calls.length = 0;
    const doctorFails = await runStartSteps(
      steps,
      async (args) => {
        calls.push(args[0] ?? "");
        return args[0] === "doctor" ? 1 : 0;
      },
      () => {},
      plain,
    );
    expect(calls).toEqual(["init", "sync", "index", "doctor", "verify"]);
    const summary = formatStartSummary(doctorFails, "apply", plain).join("\n");
    expect(summary).toContain("✗ doctor: failed (exit code 1)");
    expect(summary).toContain("Fix step doctor");
  });
});

describe("registerStartCommand", () => {
  let prevExit: typeof process.exitCode;
  beforeEach(() => {
    prevExit = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = prevExit;
  });

  it("non-TTY without --yes only previews and never passes --yes", async () => {
    const seen: string[][] = [];
    const program = new Command().exitOverride();
    registerStartCommand(program, {
      isTTY: false,
      runner: async (args) => {
        seen.push(args);
        return 0;
      },
    });
    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => lines.push(String(line ?? ""));
    try {
      await program.parseAsync(["node", "catenext", "start"]);
    } finally {
      console.log = log;
    }
    expect(seen.flat()).not.toContain("--yes");
    expect(seen[0]).toEqual(["init", "--dry-run"]);
    expect(lines.join("\n")).toContain("catenext start --yes");
  });

  it("rejects an unknown --preset value", async () => {
    const program = new Command().exitOverride();
    registerStartCommand(program, { isTTY: false });
    const prevErr = console.error;
    console.error = () => {};
    try {
      await program.parseAsync(["node", "catenext", "start", "--preset", "unknown-preset"]);
    } finally {
      console.error = prevErr;
    }
    expect(process.exitCode).toBe(1);
  });

  it("applies --preset to config.yaml after init and prints First Task Prompt", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-start-preset-")));
    const prevCwd = process.cwd();
    const lines: string[] = [];
    const log = console.log;
    try {
      process.chdir(dir);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(dir, ".catenext"), { recursive: true });
      await writeFile(
        join(dir, CONFIG_PATH),
        [
          "# keep comment",
          "schema_version: 2",
          "project_id: 11111111-1111-4111-8111-111111111111",
          "repo_name: demo",
        ].join("\n"),
        "utf8",
      );

      const program = new Command().exitOverride();
      registerStartCommand(program, {
        isTTY: false,
        runner: async () => 0,
      });
      console.log = (line?: unknown) => lines.push(String(line ?? ""));
      await program.parseAsync(["node", "catenext", "start", "--preset", "solo", "--yes"]);

      const cfg = await readConfig(dir);
      expect(cfg.isolation?.mode).toBe("inplace");
      expect(cfg.isolation?.max_parallel).toBe(1);
      expect(cfg.mcp?.profile).toBe("minimal");
      expect(cfg.approval?.mode).toBe("terminal");

      const rawYaml = await readFile(join(dir, CONFIG_PATH), "utf8");
      expect(rawYaml).toContain("# keep comment");

      const out = lines.join("\n");
      expect(out).toContain("Solo / Beginner");
      expect(out).toContain("First Task Prompt");
      expect(out).toContain("session_brief");
      expect(out).toContain("APPROVAL NEEDED (1/2/3)");
    } finally {
      console.log = log;
      process.chdir(prevCwd);
      await rmTemp(dir);
    }
  });

  it("preserves existing configured platforms when --platform is omitted", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-start-platforms-")));
    const prevCwd = process.cwd();
    const seen: string[][] = [];
    const log = console.log;
    try {
      process.chdir(dir);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(dir, ".catenext"), { recursive: true });
      await writeFile(
        join(dir, CONFIG_PATH),
        [
          "schema_version: 2",
          "project_id: 11111111-1111-4111-8111-111111111111",
          "repo_name: demo",
          "platforms:",
          "  - claude-code",
          "  - cursor",
          "",
        ].join("\n"),
        "utf8",
      );

      const program = new Command().exitOverride();
      registerStartCommand(program, {
        isTTY: false,
        runner: async (args) => {
          seen.push(args);
          return 0;
        },
      });
      console.log = () => {};
      await program.parseAsync(["node", "catenext", "start", "--yes"]);

      expect(seen).toEqual([
        ["init", "--yes", "--platform", "claude-code,cursor"],
        ["sync", "--yes", "--platform", "claude-code,cursor"],
        ["index"],
        ["doctor"],
        ["verify", "--platform", "claude-code,cursor"],
      ]);
    } finally {
      console.log = log;
      process.chdir(prevCwd);
      await rmTemp(dir);
    }
  });
});

describe("workflow presets & First Task Prompt", () => {
  it("maps solo, team, and strict presets cleanly to isolation, mcp.profile, and persona_seed", () => {
    expect(WORKFLOW_PRESETS).toEqual(["solo", "team", "strict"]);

    const solo = resolveWorkflowPreset("solo");
    expect(solo.isolation.mode).toBe("inplace");
    expect(solo.mcp.profile).toBe("minimal");
    expect(solo.persona_seed).toBe("minimal");

    const team = resolveWorkflowPreset("team");
    expect(team.isolation.mode).toBe("epic");
    expect(team.mcp.profile).toBe("standard");
    expect(team.persona_seed).toBe("matched");

    const strict = resolveWorkflowPreset("strict");
    expect(strict.isolation.mode).toBe("task");
    expect(strict.mcp.profile).toBe("full");
    expect(strict.persona_seed).toBe("all");
  });

  it("parses preset aliases and builds preset interview setup cards", () => {
    expect(parseWorkflowPreset("solo")).toBe("solo");
    expect(parseWorkflowPreset("Beginner")).toBe("solo");
    expect(parseWorkflowPreset("1")).toBe("solo");
    expect(parseWorkflowPreset("team")).toBe("team");
    expect(parseWorkflowPreset("balanced")).toBe("team");
    expect(parseWorkflowPreset("2")).toBe("team");
    expect(parseWorkflowPreset("strict")).toBe("strict");
    expect(parseWorkflowPreset("3")).toBe("strict");
    expect(parseWorkflowPreset("invalid")).toBeUndefined();

    const card = buildWorkflowPresetSetup();
    expect(card.step).toBe("preset");
    expect(card.recommended_ids).toEqual(["solo"]);
    expect(card.options.map((o) => o.id)).toEqual(["solo", "team", "strict"]);

    const viaDispatch = buildInterviewSetup(process.cwd(), "preset");
    expect(viaDispatch).toEqual(card);
  });

  it("applies all 3 presets to config YAML validly and renders First Task Prompt", () => {
    const baseYaml = [
      "# human config",
      "schema_version: 2",
      "project_id: 22222222-2222-4222-8222-222222222222",
      "repo_name: app",
    ].join("\n");

    for (const presetId of WORKFLOW_PRESETS) {
      const updated = applyWorkflowPresetToConfigYaml(baseYaml, presetId);
      expect(updated).toContain("# human config");
      const preset = resolveWorkflowPreset(presetId);
      expect(updated).toContain(`mode: ${preset.isolation.mode}`);
      expect(updated).toContain(`profile: ${preset.mcp.profile}`);
      expect(updated).toContain("mode: terminal");
    }

    const prompt = buildFirstTaskPrompt({ repoName: "my-app", preset: "team", idea: "Auth API" });
    expect(prompt).toContain("CATENEXT.md");
    expect(prompt).toContain("AGENTS.md");
    expect(prompt).toContain("session_brief");
    expect(prompt).toContain("my-app");
    expect(prompt).toContain("Auth API");
    expect(prompt).toContain("Team / Balanced");

    const okSummary = formatStartSummary(
      [{ id: "init", label: "init", status: "ok", exitCode: 0 }],
      "apply",
      plain,
      { preset: "strict", repoName: "my-app" },
    ).join("\n");
    expect(okSummary).toContain("Strict");
    expect(okSummary).toContain("First Task Prompt");

    const drySummary = formatStartSummary(
      [{ id: "init", label: "init", status: "ok", exitCode: 0 }],
      "dry-run",
      plain,
      { preset: "solo", repoName: "my-app" },
    ).join("\n");
    expect(drySummary).toContain("--preset solo --yes");
    expect(drySummary).not.toContain("First Task Prompt");
  });
});

/** End-to-end: the real bundled CLI turns an empty git repo into a ready setup. */
describe("catenext start (e2e)", () => {
  let root = "";
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "catenext-start-")));
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  });
  afterEach(async () => {
    await rmTemp(root);
  });

  const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
  const runStart = (args: string[]) =>
    new Promise<{ status: number | null; text: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [getTestBundlePath(), "start", ...args], {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let text = "";
      child.stdout.setEncoding("utf8").on("data", (c: string) => {
        text += c;
      });
      child.stderr.setEncoding("utf8").on("data", (c: string) => {
        text += c;
      });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, text }));
    });

  it(
    "previews by default without a TTY, then sets up an empty repo with --yes",
    async () => {
      const before = await readdir(root);
      const dry = await runStart(["--platform", "claude-code"]);
      expect(dry.status, dry.text).toBe(0);
      expect(dry.text).toContain("dry-run only");
      expect(dry.text).toContain("(dry-run) Nothing written.");
      expect(await readdir(root)).toEqual(before);

      const applied = await runStart(["--yes", "--platform", "claude-code"]);
      expect(applied.status, applied.text).toBe(0);
      for (const id of ["init", "sync", "index", "doctor", "verify"])
        expect(applied.text).toContain(`✓ ${id}: done`);
      expect(existsSync(join(root, CONFIG_PATH))).toBe(true);
      expect(existsSync(join(root, ".mcp.json"))).toBe(true);
      expect(existsSync(join(root, "AGENTS.md"))).toBe(true);
      expect(applied.text).toContain("catenext brief");

      // Safe to repeat: second run is still green.
      const again = await runStart(["--yes", "--platform", "claude-code"]);
      expect(again.status, again.text).toBe(0);
    },
    slow(90_000),
  );
});

describe("catenext start --bootstrap", () => {
  let root = "";
  let prevCwd = "";
  let prevExit: typeof process.exitCode;

  beforeEach(async () => {
    prevCwd = process.cwd();
    prevExit = process.exitCode;
    root = await realpath(await mkdtemp(join(tmpdir(), "catenext-bootstrap-")));
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = prevExit;
    await rmTemp(root);
  });

  it("rejects --answers or --idea when --bootstrap is omitted", async () => {
    const program = new Command().exitOverride();
    registerStartCommand(program, { isTTY: false });
    const prevErr = console.error;
    console.error = () => {};
    try {
      await program.parseAsync(["node", "catenext", "start", "--answers", "a.yaml"]);
    } finally {
      console.error = prevErr;
    }
    expect(process.exitCode).toBe(1);
  });

  it("previews bootstrap in non-TTY without --yes and writes zero files", async () => {
    process.chdir(root);
    const program = new Command().exitOverride();
    registerStartCommand(program, { isTTY: false });

    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => lines.push(String(line ?? ""));
    try {
      await program.parseAsync(["node", "catenext", "start", "--bootstrap", "--json"]);
    } finally {
      console.log = log;
    }

    const report = JSON.parse(lines.join("\n"));
    expect(report.ok).toBe(true);
    expect(report.mode).toBe("dry-run");
    expect(report.applied).toBe(false);
    expect(report.scaffolds_written).toBe(false);
    expect(report.personas.map((p: { alias: string }) => p.alias)).toContain("frontend-dev");
    expect(report.baseline_draft_tasks.every((t: { status: string }) => t.status === "DRAFT")).toBe(
      true,
    );
    expect(existsSync(join(root, CONFIG_PATH))).toBe(false);
    expect(existsSync(join(root, "docs", "adr-stack-choice.md"))).toBe(false);
  });

  it("cancels interactive TTY bootstrap cleanly when user declines confirmation", async () => {
    process.chdir(root);
    const input = new PassThrough();
    const output = new PassThrough();
    const answers = [
      "web",
      "intermediate",
      "solo",
      "none",
      "undecided",
      "y",
      "vite-react",
      "polyrepo",
      ".",
      "claude-code",
      "",
    ];
    let index = 0;
    output.setEncoding("utf8").on("data", (chunk: string) => {
      if (!chunk.endsWith(": ")) return;
      const next = answers[index++];
      if (next !== undefined) input.write(`${next}\n`);
    });

    const program = new Command().exitOverride();
    registerStartCommand(program, {
      isTTY: true,
      input,
      output,
      confirm: async () => false,
    });

    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => lines.push(String(line ?? ""));
    try {
      await program.parseAsync(["node", "catenext", "start", "--bootstrap"]);
    } finally {
      input.end();
      console.log = log;
    }

    expect(process.exitCode).toBe(1);
    expect(lines.join("\n")).toContain("Cancelled. Nothing written.");
    expect(existsSync(join(root, CONFIG_PATH))).toBe(false);
    expect(existsSync(join(root, "docs", "adr-stack-choice.md"))).toBe(false);
  });

  const runBootstrapCli = (cwd: string, args: string[]) => {
    const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
    return new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [getTestBundlePath(), "start", "--bootstrap", ...args],
          {
            cwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (c: string) => {
          stdout += c;
        });
        child.stderr.setEncoding("utf8").on("data", (c: string) => {
          stderr += c;
        });
        child.once("error", reject);
        child.once("close", (status) => resolve({ status, stdout, stderr }));
      },
    );
  };

  it(
    "replays --answers end-to-end (dry-run then --yes) and keeps scaffold tasks in DRAFT without writing unapproved scaffolds",
    async () => {
      const answersPath = join(root, "bootstrap.yaml");
      await writeFile(
        answersPath,
        [
          "schema_version: 1",
          "requirements:",
          "  schema_version: 1",
          "  targets: [web, api]",
          "  experience: intermediate",
          "  team_size: small",
          "  needs:",
          "    seo: false",
          "    offline: false",
          "  deploy: docker",
          "  confirmed: true",
          "stacks:",
          "  web: vite-react",
          "  api:",
          "    custom: Hono + Drizzle",
          "    rationale: Ringan dan cepat di edge maupun Docker",
          "layout: monorepo",
          "workspace_tool: pnpm",
          "platforms: [claude-code]",
          "feature_idea: User authentication and billing dashboard",
          "confirmed: true",
        ].join("\n"),
        "utf8",
      );

      const dry = await runBootstrapCli(root, ["--answers", answersPath, "--json"]);
      expect(dry.status, dry.stderr || dry.stdout).toBe(0);
      const dryReport = JSON.parse(dry.stdout);
      expect(dryReport.mode).toBe("dry-run");
      expect(dryReport.applied).toBe(false);
      expect(dryReport.replayed).toBe(true);
      expect(dryReport.scaffolds_written).toBe(false);
      expect(await readdir(root)).toEqual([".git", "bootstrap.yaml"]);

      const applied = await runBootstrapCli(root, ["--answers", answersPath, "--yes", "--json"]);
      expect(applied.status, applied.stderr || applied.stdout).toBe(0);
      const appliedReport = JSON.parse(applied.stdout);
      expect(appliedReport.applied).toBe(true);
      expect(appliedReport.scaffolds_written).toBe(false);
      expect(appliedReport.adr_path).toBe("docs/adr-stack-choice.md");

      expect(existsSync(join(root, PROJECT_REQUIREMENTS_PATH))).toBe(true);
      expect(existsSync(join(root, CONFIG_PATH))).toBe(true);
      expect(existsSync(join(root, "docs", "adr-stack-choice.md"))).toBe(true);

      const config = await readConfig(root);
      expect(config.layout).toBe("monorepo");
      expect(config.project_context?.folder_map).toEqual([
        { glob: "apps/web/**", persona: "frontend-dev" },
        { glob: "apps/api/**", persona: "backend-dev" },
        { glob: "packages/shared/**", persona: "backend-dev" },
      ]);

      const adrBody = await readFile(join(root, "docs", "adr-stack-choice.md"), "utf8");
      expect(adrBody).toContain("Vite + React");
      expect(adrBody).toContain("Hono + Drizzle");

      const store = new LocalStore(stateFilePath(root, config));
      const project = await store.query((db) => loadProject(db, config.project_id));
      expect(project.personas.map((p) => p.alias)).toEqual(["backend-dev", "frontend-dev", "qa"]);
      expect(project.tasks.length).toBeGreaterThan(0);
      expect(project.tasks.every((t) => t.status === "DRAFT" && t.requiresApproval)).toBe(true);
      const syncBoard = project.documents.find((d) => d.slug === "sync-board");
      expect(syncBoard?.content).toContain("## ROADMAP");

      // Unapproved project scaffold files must NOT be written before human approval.
      for (const unapproved of [
        ".env.example",
        ".gitleaks.toml",
        "commitlint.config.mjs",
        "CHANGELOG.md",
        ".github",
        "apps",
        "src",
        "package.json",
      ]) {
        expect(existsSync(join(root, unapproved))).toBe(false);
      }
    },
    slow(90_000),
  );

  it.each([
    {
      name: "web polyrepo (suggested nextjs)",
      target: "web",
      seo: true,
      stackYaml: "  web: nextjs",
      expectedAdrTexts: ["Next.js (React)"],
      expectedPersonas: ["frontend-dev", "qa"],
      expectedOwner: "frontend-dev",
      idea: "SEO landing page and blog",
    },
    {
      name: "api polyrepo (custom Go + Gin)",
      target: "api",
      seo: false,
      stackYaml: [
        "  api:",
        "    custom: Go + Gin",
        "    rationale: Throughput tinggi untuk microservice",
      ].join("\n"),
      expectedAdrTexts: ["Go + Gin", "custom (di luar daftar saran)"],
      expectedPersonas: ["backend-dev", "qa"],
      expectedOwner: "backend-dev",
      idea: "REST API with rate limiting",
    },
    {
      name: "extension polyrepo (suggested wxt)",
      target: "extension",
      seo: false,
      stackYaml: "  extension: wxt",
      expectedAdrTexts: ["WXT"],
      expectedPersonas: ["frontend-dev", "qa"],
      expectedOwner: "frontend-dev",
      idea: "Browser popup clipper",
    },
    {
      name: "apk polyrepo (suggested expo)",
      target: "apk",
      seo: false,
      stackYaml: "  apk: expo",
      expectedAdrTexts: ["Expo (React Native)"],
      expectedPersonas: ["mobile-dev", "qa"],
      expectedOwner: "mobile-dev",
      idea: "Offline-first mobile scanner",
    },
  ])(
    "bootstraps $name end-to-end without writing unapproved scaffolds",
    async ({ target, seo, stackYaml, expectedAdrTexts, expectedPersonas, expectedOwner, idea }) => {
      const answersPath = join(root, `bootstrap-${target}.yaml`);
      await writeFile(
        answersPath,
        [
          "schema_version: 1",
          "requirements:",
          "  schema_version: 1",
          `  targets: [${target}]`,
          "  experience: intermediate",
          "  team_size: solo",
          "  needs:",
          `    seo: ${seo}`,
          "    offline: false",
          "  deploy: undecided",
          "  confirmed: true",
          "stacks:",
          stackYaml,
          "layout: polyrepo",
          "repo_paths:",
          `  ${target}: .`,
          "platforms: [claude-code]",
          `feature_idea: ${idea}`,
          "confirmed: true",
        ].join("\n"),
        "utf8",
      );

      const applied = await runBootstrapCli(root, ["--answers", answersPath, "--yes", "--json"]);
      expect(applied.status, applied.stderr || applied.stdout).toBe(0);
      const report = JSON.parse(applied.stdout);
      expect(report.applied).toBe(true);
      expect(report.scaffolds_written).toBe(false);
      expect(report.layout_plan.layout).toBe("polyrepo");
      expect(report.layout_plan.roots).toEqual([
        expect.objectContaining({
          target,
          path: ".",
          ownerPersona: expectedOwner,
        }),
      ]);

      const config = await readConfig(root);
      expect(config.layout).toBe("polyrepo");
      expect(config.project_context?.folder_map).toEqual([]);

      const adrBody = await readFile(join(root, "docs", "adr-stack-choice.md"), "utf8");
      for (const text of expectedAdrTexts) {
        expect(adrBody).toContain(text);
      }

      const store = new LocalStore(stateFilePath(root, config));
      const project = await store.query((db) => loadProject(db, config.project_id));
      expect(project.personas.map((p) => p.alias)).toEqual(expectedPersonas);
      expect(project.tasks.length).toBeGreaterThan(0);
      expect(project.tasks.every((t) => t.status === "DRAFT" && t.requiresApproval)).toBe(true);
      expect(report.baseline_draft_tasks.map((t: { target: string }) => t.target)).toEqual([
        "repo",
        target,
      ]);
      const targetBaseline = report.baseline_draft_tasks.find(
        (t: { target: string }) => t.target === target,
      );
      expect(
        targetBaseline.scope_files.every((file: string) => !file.startsWith(`apps/${target}/`)),
      ).toBe(true);

      const syncBoard = project.documents.find((d) => d.slug === "sync-board");
      expect(syncBoard?.content).toContain("## ROADMAP");

      for (const unapproved of [
        ".env.example",
        ".gitleaks.toml",
        "commitlint.config.mjs",
        "CHANGELOG.md",
        ".github",
        "apps",
        "packages",
        "src",
        "package.json",
      ]) {
        expect(existsSync(join(root, unapproved))).toBe(false);
      }
    },
    slow(90_000),
  );

  it(
    "bootstraps all targets (web, api, extension, apk + custom stacks) across polyrepo and monorepo layouts",
    async () => {
      // 1) Multi-target polyrepo with custom stacks for extension and apk
      const polyRoot = await realpath(await mkdtemp(join(tmpdir(), "catenext-poly-all-")));
      try {
        spawnSync("git", ["init", "-q", "-b", "main"], { cwd: polyRoot });
        const polyAnswers = join(polyRoot, "bootstrap-poly-all.yaml");
        await writeFile(
          polyAnswers,
          [
            "schema_version: 1",
            "requirements:",
            "  schema_version: 1",
            "  targets: [web, api, extension, apk]",
            "  experience: experienced",
            "  team_size: large",
            "  needs:",
            "    seo: true",
            "    offline: true",
            "  deploy: docker",
            "  confirmed: true",
            "stacks:",
            "  web: nextjs",
            "  api: nestjs",
            "  extension:",
            "    custom: Vanilla TS + WebExtension Polyfill",
            "    rationale: Bundle ringan lintas browser",
            "  apk:",
            "    custom: Kotlin Multiplatform",
            "    rationale: Native Android performance",
            "layout: polyrepo",
            "repo_paths:",
            "  web: ../repo-web",
            "  api: ../repo-api",
            "  extension: ../repo-ext",
            "  apk: ../repo-apk",
            "platforms: [claude-code]",
            "feature_idea: Cross-platform session sync",
            "confirmed: true",
          ].join("\n"),
          "utf8",
        );

        const polyRes = await runBootstrapCli(polyRoot, [
          "--answers",
          polyAnswers,
          "--yes",
          "--json",
        ]);
        expect(polyRes.status, polyRes.stderr || polyRes.stdout).toBe(0);
        const polyReport = JSON.parse(polyRes.stdout);
        expect(polyReport.layout_plan.layout).toBe("polyrepo");
        expect(polyReport.layout_plan.roots).toEqual([
          expect.objectContaining({
            target: "web",
            path: "../repo-web",
            ownerPersona: "frontend-dev",
          }),
          expect.objectContaining({
            target: "api",
            path: "../repo-api",
            ownerPersona: "backend-dev",
          }),
          expect.objectContaining({
            target: "extension",
            path: "../repo-ext",
            ownerPersona: "frontend-dev",
          }),
          expect.objectContaining({
            target: "apk",
            path: "../repo-apk",
            ownerPersona: "mobile-dev",
          }),
        ]);

        const polyConfig = await readConfig(polyRoot);
        expect(polyConfig.layout).toBe("polyrepo");
        expect(polyConfig.project_context?.folder_map).toEqual([]);
        const polyStore = new LocalStore(stateFilePath(polyRoot, polyConfig));
        const polyProject = await polyStore.query((db) => loadProject(db, polyConfig.project_id));
        expect(polyProject.personas.map((p) => p.alias)).toEqual([
          "backend-dev",
          "frontend-dev",
          "mobile-dev",
          "qa",
        ]);
        expect(polyProject.tasks.every((t) => t.status === "DRAFT" && t.requiresApproval)).toBe(
          true,
        );
      } finally {
        await rmTemp(polyRoot);
      }

      // 2) Multi-target monorepo with all 4 targets + custom stacks
      const monoAnswers = join(root, "bootstrap-mono-all.yaml");
      await writeFile(
        monoAnswers,
        [
          "schema_version: 1",
          "requirements:",
          "  schema_version: 1",
          "  targets: [web, api, extension, apk]",
          "  experience: experienced",
          "  team_size: small",
          "  needs:",
          "    seo: true",
          "    offline: true",
          "  deploy: docker",
          "  confirmed: true",
          "stacks:",
          "  web: nextjs",
          "  api:",
          "    custom: Rust + Axum",
          "    rationale: Latensi rendah untuk API bersama",
          "  extension: wxt",
          "  apk:",
          "    custom: Kotlin Multiplatform",
          "    rationale: Native Android performance",
          "layout: monorepo",
          "workspace_tool: turbo",
          "platforms: [claude-code]",
          "feature_idea: Multi-platform workspace sync",
          "confirmed: true",
        ].join("\n"),
        "utf8",
      );

      const monoRes = await runBootstrapCli(root, ["--answers", monoAnswers, "--yes", "--json"]);
      expect(monoRes.status, monoRes.stderr || monoRes.stdout).toBe(0);
      const monoReport = JSON.parse(monoRes.stdout);
      expect(monoReport.applied).toBe(true);
      expect(monoReport.scaffolds_written).toBe(false);
      expect(monoReport.baseline_draft_tasks.map((t: { target: string }) => t.target)).toEqual([
        "repo",
        "web",
        "api",
        "extension",
        "apk",
      ]);

      const monoConfig = await readConfig(root);
      expect(monoConfig.layout).toBe("monorepo");
      expect(monoConfig.project_context?.folder_map).toEqual([
        { glob: "apps/web/**", persona: "frontend-dev" },
        { glob: "apps/api/**", persona: "backend-dev" },
        { glob: "apps/extension/**", persona: "frontend-dev" },
        { glob: "apps/mobile/**", persona: "mobile-dev" },
        { glob: "packages/shared/**", persona: "backend-dev" },
      ]);

      const monoAdr = await readFile(join(root, "docs", "adr-stack-choice.md"), "utf8");
      expect(monoAdr).toContain("Next.js (React)");
      expect(monoAdr).toContain("Rust + Axum");
      expect(monoAdr).toContain("WXT");
      expect(monoAdr).toContain("Kotlin Multiplatform");
      expect(monoAdr).toContain("custom (di luar daftar saran)");

      const monoStore = new LocalStore(stateFilePath(root, monoConfig));
      const monoProject = await monoStore.query((db) => loadProject(db, monoConfig.project_id));
      expect(monoProject.personas.map((p) => p.alias)).toEqual([
        "backend-dev",
        "frontend-dev",
        "mobile-dev",
        "qa",
      ]);
      expect(monoProject.tasks.length).toBeGreaterThan(5);
      expect(monoProject.tasks.every((t) => t.status === "DRAFT" && t.requiresApproval)).toBe(true);
      const syncBoard = monoProject.documents.find((d) => d.slug === "sync-board");
      expect(syncBoard?.content).toContain("## ROADMAP");

      for (const unapproved of [
        ".env.example",
        ".gitleaks.toml",
        "commitlint.config.mjs",
        "CHANGELOG.md",
        ".github",
        "apps",
        "packages",
        "src",
        "package.json",
      ]) {
        expect(existsSync(join(root, unapproved))).toBe(false);
      }
    },
    slow(90_000),
  );
});
