import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planSubagents } from "../agents/subagents.js";
import type { LocalProject } from "../core/state.js";
import { DEFAULT_SKILLS, ensureDefaultSkills } from "../skills/seed-skills.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { buildRepoLayoutPlan } from "../workspace/layout.js";
import {
  applyProjectSeed,
  customPersonaAliases,
  ensureScribePersona,
  generateStackPersonas,
  personasForSeed,
  recommendPersonaAliases,
  reconfigurePersonaAdditions,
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
  it("picks fe+be+reviewer+scribe for full-stack web", () => {
    expect(recommendPersonaAliases(["node", "react", "hono"])).toEqual([
      "be",
      "fe",
      "reviewer",
      "scribe",
    ]);
  });

  it("picks fe+reviewer+scribe for frontend-only", () => {
    expect(recommendPersonaAliases(["node", "react", "nextjs"])).toEqual([
      "fe",
      "reviewer",
      "scribe",
    ]);
  });

  it("picks be+reviewer+scribe for API-only", () => {
    expect(recommendPersonaAliases(["go"])).toEqual(["be", "reviewer", "scribe"]);
  });

  it("includes android and scribe when detected", () => {
    expect(recommendPersonaAliases(["android", "kotlin"])).toEqual([
      "android",
      "reviewer",
      "scribe",
    ]);
  });

  it("falls back to be+fe+reviewer+scribe when stack is empty", () => {
    expect(recommendPersonaAliases([])).toEqual(["be", "fe", "reviewer", "scribe"]);
  });
});

describe("personasForSeed", () => {
  it("matched excludes tester/security and always includes scribe", () => {
    const personas = personasForSeed("matched", ["react", "hono"]);
    const aliases = personas.map((p) => p.alias);
    expect(aliases).toEqual(["be", "fe", "reviewer", "scribe"]);
    expect(aliases).not.toContain("tester");
    expect(aliases).not.toContain("security");
    const scribe = personas.find((p) => p.alias === "scribe");
    expect(scribe?.role).toBe("docs");
    const rules = scribe?.rules.join("\n") ?? "";
    expect(rules).toContain("sync-board");
    expect(rules).toContain("blueprint");
    expect(rules).toContain("docs_index");
    expect(rules).toContain("CHANGELOG.md");
    expect(rules).not.toMatch(/save_document/i);
    expect(rules).toContain("orchestrator applies them");
    expect(rules).toContain("No `catenext`/MCP calls");
  });

  it("minimal includes scribe and none returns empty", () => {
    expect(personasForSeed("minimal").map((p) => p.alias)).toEqual([
      "be",
      "fe",
      "reviewer",
      "scribe",
    ]);
    expect(personasForSeed("none")).toEqual([]);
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

describe("reconfigurePersonaAdditions", () => {
  const custom = [{ alias: "backend-dev" }, { alias: "frontend-dev" }, { alias: "qa" }];

  it("adds no catalog defaults to a project with custom personas", () => {
    expect(reconfigurePersonaAdditions("matched", ["node", "typescript"], custom)).toEqual([]);
    expect(reconfigurePersonaAdditions("minimal", [], custom)).toEqual([]);
    expect(reconfigurePersonaAdditions("none", [], custom)).toEqual([]);
  });

  it("only fills missing catalog personas for a catalog-only project", () => {
    const aliases = reconfigurePersonaAdditions("matched", ["go"], [{ alias: "be" }]).map(
      (p) => p.alias,
    );
    expect(aliases).toEqual(["reviewer", "scribe"]);
  });

  it("explicit all still merges missing catalog personas without duplicates", () => {
    const aliases = reconfigurePersonaAdditions("all", [], [...custom, { alias: "be" }]).map(
      (p) => p.alias,
    );
    expect(aliases).not.toContain("be");
    expect(aliases).toContain("reviewer");
  });

  it("reports custom aliases", () => {
    expect(customPersonaAliases([{ alias: "be" }, { alias: "qa" }])).toEqual(["qa"]);
  });
});

describe("applyProjectSeed", () => {
  it("defaults to matched seed and documents the aliases", () => {
    const project = emptyProject();
    applyProjectSeed(project, { stack: ["nextjs", "react"] });
    expect(project.personas.map((p) => p.alias)).toEqual(["fe", "reviewer", "scribe"]);
    expect(project.documents.find((d) => d.slug === "blueprint")?.content).toContain(
      "fe, reviewer, scribe",
    );
  });

  it("adds missing scribe persona on existing projects unless personaSeed is none", () => {
    const project = emptyProject();
    project.personas = [{ alias: "be", role: "backend", repos: [], rules: [] }];
    applyProjectSeed(project, { personaSeed: "none" });
    expect(project.personas.map((p) => p.alias)).toEqual(["be"]);
    applyProjectSeed(project, { personaSeed: "matched" });
    expect(project.personas.map((p) => p.alias)).toEqual(["be", "scribe"]);
    expect(ensureScribePersona(project.personas)).toBe(false);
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
    const expectedNames = [
      "docs-hygiene",
      "safe-edit-impact",
      "human-approval-flow",
      "board-tidy",
      "orchestrator-playbook",
      "config-reference",
    ];
    expect(DEFAULT_SKILLS.map((s) => s.name)).toEqual(expectedNames);

    const root = await mkdtemp(join(tmpdir(), "catenext-skills-"));
    dirs.push(root);

    const created = await ensureDefaultSkills(root, new Date("2026-01-01T00:00:00.000Z"));
    expect(created).toEqual(expectedNames);

    const boardTidyContent = await readFile(join(root, ".catenext/skills/board-tidy.md"), "utf8");
    expect(boardTidyContent).toContain("epic_summary_fts");
    expect(boardTidyContent).toContain("human approval");

    const playbookContent = await readFile(
      join(root, ".catenext/skills/orchestrator-playbook.md"),
      "utf8",
    );
    expect(playbookContent).toContain("Direct-edit vs Epic");
    expect(playbookContent).toContain("NOTES <= 240");
    expect(playbookContent).toContain("sync-board");
    expect(playbookContent).not.toMatch(/catenext approve|\blease\b|\bisolation\b/i);

    const configRefContent = await readFile(
      join(root, ".catenext/skills/config-reference.md"),
      "utf8",
    );
    for (const key of [
      "schema_version",
      "locale",
      "work_style",
      "approval.mode",
      "platforms",
      "persona_seed",
      "stack",
      "commands",
      "folder_map",
      "conventions",
      "docs_index",
      ".env.example",
      "init-answers.yaml",
    ]) {
      expect(configRefContent).toContain(key);
    }
    expect(configRefContent).not.toMatch(/catenext approve|\blease\b|\bisolation\b/i);

    const quickStartPath = join(root, ".catenext/skills/docs-hygiene.md");
    expect(await readFile(quickStartPath, "utf8")).toContain("docs-hygiene");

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

describe("generateStackPersonas (stack & layout-aware with clean-code rules)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rmTemp(dir);
    }
  });

  it("generates backend-dev, frontend-dev, and qa for web+api monorepo with zero unused defaults", () => {
    const personas = generateStackPersonas({
      targets: ["web", "api"],
      stack: ["nextjs", "hono", "drizzle"],
      layout: "monorepo",
    });

    expect(personas.map((p) => p.alias)).toEqual(["backend-dev", "frontend-dev", "qa"]);
    const aliases = personas.map((p) => p.alias);
    for (const unused of ["be", "fe", "tester", "android", "security", "reviewer", "scribe"]) {
      expect(aliases).not.toContain(unused);
    }

    const be = personas.find((p) => p.alias === "backend-dev");
    const fe = personas.find((p) => p.alias === "frontend-dev");
    const qa = personas.find((p) => p.alias === "qa");
    expect(be?.rules.join("\n")).toContain("packages/shared");
    expect(be?.rules.join("\n")).toContain("hono, drizzle");
    expect(fe?.rules.join("\n")).toContain("packages/shared");
    expect(fe?.rules.join("\n")).toContain("nextjs");
    expect(qa?.rules.join("\n")).toContain("deterministic");
  });

  it("generates only backend-dev + qa for API-only polyrepo", () => {
    const personas = generateStackPersonas({
      targets: ["api"],
      stack: ["go", "postgres"],
      layout: "polyrepo",
    });
    expect(personas.map((p) => p.alias)).toEqual(["backend-dev", "qa"]);
    expect(personas[0]?.rules.join("\n")).toContain("OpenAPI/resource schemas");
  });

  it("generates only mobile-dev + qa for apk target and omits qa when includeQa is false", () => {
    const mobile = generateStackPersonas({
      targets: ["apk"],
      stack: ["kotlin", "compose"],
      layout: "polyrepo",
    });
    expect(mobile.map((p) => [p.alias, p.role])).toEqual([
      ["mobile-dev", "android"],
      ["qa", "qa"],
    ]);

    const withoutQa = generateStackPersonas({
      targets: ["extension"],
      stack: ["typescript", "vite", "wxt"],
      layout: "monorepo",
      includeQa: false,
    });
    expect(withoutQa.map((p) => p.alias)).toEqual(["frontend-dev"]);
  });

  it("aligns generated personas with buildRepoLayoutPlan folder_map and planSubagents stubs", async () => {
    const personas = generateStackPersonas({
      targets: ["web", "api", "apk"],
      stack: ["react", "hono", "expo"],
      layout: "monorepo",
    });
    const plan = buildRepoLayoutPlan({
      layout: "monorepo",
      targets: ["web", "api", "apk"],
      knownPersonas: personas,
    });
    expect(plan.folder_map).toEqual([
      { glob: "apps/web/**", persona: "frontend-dev" },
      { glob: "apps/api/**", persona: "backend-dev" },
      { glob: "apps/mobile/**", persona: "mobile-dev" },
      { glob: "packages/shared/**", persona: "backend-dev" },
    ]);

    const root = await mkdtemp(join(tmpdir(), "catenext-stack-stubs-"));
    dirs.push(root);
    const sub = await planSubagents(
      root,
      personas.map((p) => ({ ...p, scope: "project" as const })),
      ["claude-code"],
      {
        stack: ["react", "hono", "expo"],
        layout: "monorepo",
        projectContext: {
          schema_version: 1,
          work_style: "balanced",
          platforms: ["claude-code"],
          persona_seed: "matched",
          confirmed: true,
          stack: ["react", "hono", "expo"],
          commands: {},
          folder_map: plan.folder_map,
          conventions: { commit: "conventional" },
          docs_index: [],
          detected_at: "2026-12-02T00:00:00.000Z",
          fingerprint: "0".repeat(64),
        },
      },
      { validateFolderMap: true },
    );

    const writtenPaths = sub.edits.filter((e) => e.after !== null).map((e) => e.path);
    expect(writtenPaths.sort()).toEqual([
      ".claude/agents/backend-dev.md",
      ".claude/agents/frontend-dev.md",
      ".claude/agents/mobile-dev.md",
      ".claude/agents/orchestrator.md",
      ".claude/agents/qa.md",
    ]);
  });

  it("applyProjectSeed uses stack-aware personas when targets or layout are provided", () => {
    const project = emptyProject();
    applyProjectSeed(project, {
      stack: ["nextjs", "hono"],
      targets: ["web", "api"],
      layout: "monorepo",
    });
    expect(project.personas.map((p) => p.alias)).toEqual(["backend-dev", "frontend-dev", "qa"]);
    expect(project.documents.find((d) => d.slug === "blueprint")?.content).toContain(
      "backend-dev, frontend-dev, qa",
    );
  });
});
