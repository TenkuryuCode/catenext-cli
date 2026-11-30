import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalProject } from "../core/state.js";
import { DEFAULT_SKILLS, ensureDefaultSkills } from "../skills/seed-skills.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  applyProjectSeed,
  personasForSeed,
  recommendPersonaAliases,
  starterDocuments,
} from "./seed.js";

function emptyProject(): LocalProject {
  return {
    repos: [],
    epics: [],
    personas: [],
    tasks: [],
    documents: [],
    permissions: [],
    workspace_roots: [],
    session_prefs: {},
    platform_setup: [],
  };
}

describe("recommendPersonaAliases", () => {
  it("picks fe+be+reviewer for full-stack web", () => {
    expect(recommendPersonaAliases(["node", "react", "hono"])).toEqual(["be", "fe", "reviewer"]);
  });

  it("picks fe+reviewer for frontend-only", () => {
    expect(recommendPersonaAliases(["node", "react", "nextjs"])).toEqual(["fe", "reviewer"]);
  });

  it("picks be+reviewer for API-only", () => {
    expect(recommendPersonaAliases(["go"])).toEqual(["be", "reviewer"]);
  });

  it("includes android when detected", () => {
    expect(recommendPersonaAliases(["android", "kotlin"])).toEqual(["android", "reviewer"]);
  });

  it("falls back to be+fe+reviewer when stack is empty", () => {
    expect(recommendPersonaAliases([])).toEqual(["be", "fe", "reviewer"]);
  });
});

describe("personasForSeed", () => {
  it("matched excludes tester/security/scribe by default", () => {
    const aliases = personasForSeed("matched", ["react", "hono"]).map((p) => p.alias);
    expect(aliases).toEqual(["be", "fe", "reviewer"]);
    expect(aliases).not.toContain("tester");
    expect(aliases).not.toContain("scribe");
  });

  it("all seeds the full catalog", () => {
    expect(personasForSeed("all").map((p) => p.alias)).toEqual([
      "be",
      "fe",
      "tester",
      "android",
      "security",
      "reviewer",
      "scribe",
    ]);
  });
});

describe("applyProjectSeed", () => {
  it("defaults to matched seed and documents the aliases", () => {
    const project = emptyProject();
    applyProjectSeed(project, { stack: ["nextjs", "react"] });
    expect(project.personas.map((p) => p.alias)).toEqual(["fe", "reviewer"]);
    expect(project.documents.find((d) => d.slug === "blueprint")?.content).toContain(
      "fe, reviewer",
    );
  });
});

describe("DEFAULT_SKILLS & ensureDefaultSkills", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rmTemp(dir);
    }
  });

  it("includes all 6 default skills and writes missing ones without overwriting existing", async () => {
    expect(DEFAULT_SKILLS.map((s) => s.name)).toEqual([
      "cross-agent-sync",
      "docs-hygiene",
      "quick-start",
      "safe-edit-impact",
      "human-approval-flow",
      "board-tidy",
    ]);

    const root = await mkdtemp(join(tmpdir(), "catenext-skills-"));
    dirs.push(root);

    const created = await ensureDefaultSkills(root, new Date("2026-01-01T00:00:00.000Z"));
    expect(created).toEqual([
      "cross-agent-sync",
      "docs-hygiene",
      "quick-start",
      "safe-edit-impact",
      "human-approval-flow",
      "board-tidy",
    ]);

    const boardTidyContent = await readFile(join(root, ".catenext/skills/board-tidy.md"), "utf8");
    expect(boardTidyContent).toContain("epic_summary_fts");
    expect(boardTidyContent).toContain("human approval");

    const quickStartPath = join(root, ".catenext/skills/quick-start.md");
    const quickStartContent = await readFile(quickStartPath, "utf8");
    expect(quickStartContent).toContain("session_brief");

    // Existing skill files must not be overwritten on subsequent runs.
    await writeFile(quickStartPath, "custom-content\n", "utf8");
    const secondRun = await ensureDefaultSkills(root, new Date("2026-01-02T00:00:00.000Z"));
    expect(secondRun).toEqual([]);
    expect(await readFile(quickStartPath, "utf8")).toBe("custom-content\n");
  });
});

describe("seed docs and skills describe the 1/2/3 approval flow only", () => {
  it("starter docs and default skills drop catenext approve and the old terminal-only claims", () => {
    const docs = starterDocuments()
      .map((d) => d.content)
      .join("\n");
    const skills = DEFAULT_SKILLS.map((k) => k.content).join("\n");
    for (const text of [docs, skills]) {
      expect(text).not.toContain("catenext approve");
      expect(text).not.toContain("--watch");
      expect(text).not.toContain("--bell");
      expect(text).not.toContain("human-terminal");
      expect(text).not.toContain("approval_requires_human");
      expect(text).not.toMatch(/non-TTY|own terminal|human's terminal/);
      expect(text).toContain("--if-snapshot");
    }
    expect(docs).toContain(
      "After an explicit human `1`/approve reply for that card (`2` means revise and `3` means next; neither runs approve), build",
    );
    expect(docs).toContain(
      "the human's explicit `1`/approve reply for the card shown (`2` and `3` never approve)",
    );
    expect(skills).toContain("On explicit human `1`/approve reply for that specific card, run");
    expect(skills).toContain(
      "only after an explicit human `1`/approve reply for that card (`2` means revise and `3` means next; neither runs approve)",
    );
    expect(skills).toContain("`2` (revise) or `3` (next) never runs approve");
    expect(docs).toContain("| human `1`/approve reply only (`2`/`3` never), then orchestrator CLI");
    expect(docs).toContain("snapshot_changed");
    expect(docs).toContain("`catenext unlock` still need a human terminal");
    expect(skills).toContain("1) approve / 2) revise / 3) next");
    expect(skills).toContain("subagents never run approve");
    expect(skills).toContain("an auto-declined dialog is not a human decision");
  });
});
