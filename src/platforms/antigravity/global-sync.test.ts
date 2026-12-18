import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planSubagents } from "../../agents/subagents.js";
import { applyInit, planInit } from "../../init/index.js";
import {
  buildAntigravityGlobalSetup,
  buildInterviewSetup,
  parseAntigravityGlobalChoice,
} from "../../init/interview-setup.js";
import { planSync } from "../../init/maintenance.js";
import { DEFAULT_SKILLS } from "../../skills/seed-skills.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import type { PersonaItem } from "../types.js";
import {
  ANTIGRAVITY_GLOBAL_MARKER,
  ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER,
  ANTIGRAVITY_GLOBAL_PERSONA_MARKER,
  applyAntigravityGlobalEdits,
  detectManagedAntigravityGlobal,
  isManagedGlobalAgent,
  isManagedGlobalSkill,
  planAntigravityGlobalClean,
  planAntigravityGlobalSync,
  renderGlobalAntigravityOrchestrator,
  renderGlobalAntigravityPersona,
  renderGlobalAntigravitySkill,
  resolveAntigravityGlobalAgentPath,
  resolveAntigravityGlobalAgentsDir,
  resolveAntigravityGlobalSkillPath,
  resolveAntigravityGlobalSkillsDir,
  summarizeAntigravityGlobalEdits,
} from "./index.js";

const BE_PERSONA: PersonaItem = {
  alias: "be",
  role: "backend",
  rules: ["Own API and services."],
  repos: ["payments-api"],
  scope: "project",
};

const REVIEWER_PERSONA: PersonaItem = {
  alias: "reviewer",
  role: "reviewer",
  rules: ["Review handoffs for correctness and scope."],
  repos: [],
  scope: "project",
};

const SCRIBE_PERSONA: PersonaItem = {
  alias: "scribe",
  role: "docs",
  rules: ["Keep project documents concise."],
  repos: [],
  scope: "project",
};

let homeDir: string;
let repoRoot: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "catenext-ag-home-"));
  repoRoot = await mkdtemp(join(tmpdir(), "catenext-ag-repo-"));
});

afterEach(async () => {
  await rmTemp(homeDir);
  await rmTemp(repoRoot);
});

describe("antigravity global paths & renderers", () => {
  it("resolves global agent and skill file paths under injectable homeDir", () => {
    expect(resolveAntigravityGlobalAgentPath("be", homeDir)).toBe(
      join(homeDir, ".gemini", "config", "agents", "be.md"),
    );
    expect(resolveAntigravityGlobalSkillPath("docs-hygiene", homeDir)).toBe(
      join(homeDir, ".gemini", "config", "skills", "docs-hygiene", "SKILL.md"),
    );
  });

  it("renders project-agnostic global orchestrator with required markers", () => {
    const content = renderGlobalAntigravityOrchestrator();
    expect(content).toContain("name: orchestrator");
    expect(content).toContain("model: inherit");
    expect(content).toContain("subagent: false");
    expect(content).toContain("mainAgent: true");
    expect(content).toContain(
      "tools: [read_file, edit_file, write_file, run_command, invoke_subagent, define_subagent, manage_subagents, send_message, manage_task, ask_question, search_web]",
    );
    expect(content).not.toContain("inheritMcp:");
    expect(content).toContain(ANTIGRAVITY_GLOBAL_MARKER);
    expect(content).toContain(ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER);
    expect(content).toContain("session_brief");
    expect(content).not.toContain("Stack:");
    expect(content).not.toContain("Owned repos");
    expect(content).not.toContain("| Persona | Role |");
    expect(isManagedGlobalAgent(content, "orchestrator")).toBe(true);
    expect(isManagedGlobalAgent(content, "persona")).toBe(false);
  });

  it("renders project-agnostic global personas without repo-specific fields", () => {
    const be = renderGlobalAntigravityPersona(BE_PERSONA);
    expect(be).toContain("name: be");
    expect(be).toContain("subagent: true");
    expect(be).toContain("mainAgent: false");
    expect(be).toContain("tools: [read_file, write_file, edit_file, run_command, send_message]");
    expect(be).not.toContain("inheritMcp:");
    expect(be).toContain("commandExecutionPolicy: auto");
    expect(be).not.toContain("disallowedTools:");
    expect(be).toContain(ANTIGRAVITY_GLOBAL_MARKER);
    expect(be).toContain(ANTIGRAVITY_GLOBAL_PERSONA_MARKER);
    expect(be).toContain("Do not run `catenext`");
    expect(be).not.toContain("claim_task");
    expect(be).not.toContain("payments-api");
    expect(be).not.toContain("Stack:");
    expect(be).not.toContain("Owned repos:");
    expect(be).not.toContain("Default repo");
    expect(isManagedGlobalAgent(be, "persona")).toBe(true);

    const reviewer = renderGlobalAntigravityPersona(REVIEWER_PERSONA);
    expect(reviewer).not.toContain("inheritMcp:");
    expect(reviewer).not.toContain("disallowedTools:");
    expect(reviewer).toContain("commandExecutionPolicy: sandbox");
    expect(reviewer).toContain("Do not edit files");
    expect(reviewer).toContain(ANTIGRAVITY_GLOBAL_MARKER);
    expect(reviewer).toContain(ANTIGRAVITY_GLOBAL_PERSONA_MARKER);

    const scribe = renderGlobalAntigravityPersona(SCRIBE_PERSONA);
    expect(scribe).not.toContain("inheritMcp:");
    expect(scribe).not.toContain("disallowedTools:");
    expect(scribe).toContain("commandExecutionPolicy: sandbox");
    expect(scribe).toContain("Do not edit files");
    expect(`${reviewer}${scribe}`).not.toContain("catenext run");
  });

  it("renders native Antigravity SKILL.md with YAML frontmatter and global marker", () => {
    const skill = DEFAULT_SKILLS[0];
    if (!skill) throw new Error("DEFAULT_SKILLS must not be empty");
    const rendered = renderGlobalAntigravitySkill(skill);
    expect(rendered).toMatch(/^---\nname: /);
    expect(rendered).toContain(`name: ${skill.name}`);
    expect(rendered).toContain("description:");
    expect(rendered).toContain(ANTIGRAVITY_GLOBAL_MARKER);
    expect(rendered).toContain(skill.content);
    expect(isManagedGlobalSkill(rendered)).toBe(true);
  });
});

describe("planAntigravityGlobalSync & applyAntigravityGlobalEdits", () => {
  it("is strictly opt-in: returns empty plan when neither agents nor skills is enabled", async () => {
    const plan = await planAntigravityGlobalSync({ homeDir });
    expect(plan.edits).toEqual([]);
    expect(plan.skipped).toEqual([]);
    expect(existsSync(resolveAntigravityGlobalAgentsDir(homeDir))).toBe(false);
    expect(existsSync(resolveAntigravityGlobalSkillsDir(homeDir))).toBe(false);
  });

  it("plans without writing (dry-run), applies cleanly, and is idempotent", async () => {
    const personas = [BE_PERSONA, REVIEWER_PERSONA];
    const plan = await planAntigravityGlobalSync({
      homeDir,
      agents: true,
      skills: true,
      personas,
    });
    // orchestrator + 2 personas + all DEFAULT_SKILLS
    expect(plan.edits).toHaveLength(1 + personas.length + DEFAULT_SKILLS.length);
    expect(plan.skipped).toEqual([]);
    // Dry-run guarantee: nothing created yet
    expect(existsSync(resolveAntigravityGlobalAgentsDir(homeDir))).toBe(false);
    expect(existsSync(resolveAntigravityGlobalSkillsDir(homeDir))).toBe(false);

    const summary = summarizeAntigravityGlobalEdits(plan.edits);
    expect(summary).toContain("+ dibuat   ~/.gemini/config/agents/orchestrator.md");
    expect(summary).toContain("+ dibuat   ~/.gemini/config/agents/be.md");
    expect(summary).toContain("+ dibuat   ~/.gemini/config/skills/docs-hygiene/SKILL.md");

    const applied = await applyAntigravityGlobalEdits(plan.edits, { homeDir });
    expect(applied.applied).toBe(plan.edits.length);

    const beOnDisk = await readFile(resolveAntigravityGlobalAgentPath("be", homeDir), "utf8");
    expect(beOnDisk).toContain(ANTIGRAVITY_GLOBAL_MARKER);
    expect(beOnDisk).toContain(ANTIGRAVITY_GLOBAL_PERSONA_MARKER);

    const skillOnDisk = await readFile(
      resolveAntigravityGlobalSkillPath("docs-hygiene", homeDir),
      "utf8",
    );
    expect(skillOnDisk).toContain("name: docs-hygiene");
    expect(skillOnDisk).toContain(ANTIGRAVITY_GLOBAL_MARKER);

    // Second plan is a no-op
    const second = await planAntigravityGlobalSync({
      homeDir,
      agents: true,
      skills: true,
      personas,
    });
    expect(second.edits).toEqual([]);
    expect(second.skipped).toEqual([]);
  });

  it("never overwrites or deletes non-Catenext user files in ~/.gemini/config/", async () => {
    const agentsDir = resolveAntigravityGlobalAgentsDir(homeDir);
    const skillsDir = resolveAntigravityGlobalSkillsDir(homeDir);
    await mkdir(agentsDir, { recursive: true });
    await mkdir(join(skillsDir, "docs-hygiene"), { recursive: true });
    await mkdir(join(skillsDir, "my-personal-skill"), { recursive: true });

    const userBe = "---\nname: be\ndescription: My custom backend agent\n---\nUser content\n";
    const userPersonaNoGlobal = `${ANTIGRAVITY_GLOBAL_PERSONA_MARKER}\nWorkspace-style only\n`;
    const userSkill = "---\nname: docs-hygiene\ndescription: My custom skill\n---\nDo not touch\n";
    const personalSkill = "---\nname: my-personal-skill\ndescription: Personal\n---\nMine\n";

    await writeFile(join(agentsDir, "be.md"), userBe);
    await writeFile(join(agentsDir, "reviewer.md"), userPersonaNoGlobal);
    await writeFile(join(agentsDir, "custom.md"), "Custom user agent\n");
    await writeFile(join(skillsDir, "docs-hygiene", "SKILL.md"), userSkill);
    await writeFile(join(skillsDir, "my-personal-skill", "SKILL.md"), personalSkill);

    const plan = await planAntigravityGlobalSync({
      homeDir,
      agents: true,
      skills: true,
      personas: [BE_PERSONA, REVIEWER_PERSONA, SCRIBE_PERSONA],
      pruneObsolete: true,
    });

    expect(plan.skipped.map((s) => s.displayPath)).toEqual([
      "~/.gemini/config/agents/be.md",
      "~/.gemini/config/agents/reviewer.md",
      "~/.gemini/config/skills/docs-hygiene/SKILL.md",
    ]);
    // Should still plan orchestrator, scribe, and the remaining DEFAULT_SKILLS
    expect(plan.edits.map((e) => e.displayPath)).toContain(
      "~/.gemini/config/agents/orchestrator.md",
    );
    expect(plan.edits.map((e) => e.displayPath)).toContain("~/.gemini/config/agents/scribe.md");
    expect(plan.edits.map((e) => e.displayPath)).not.toContain("~/.gemini/config/agents/custom.md");
    expect(plan.edits.map((e) => e.displayPath)).not.toContain(
      "~/.gemini/config/skills/my-personal-skill/SKILL.md",
    );

    await applyAntigravityGlobalEdits(plan.edits, { homeDir });

    // User files remain byte-identical
    expect(await readFile(join(agentsDir, "be.md"), "utf8")).toBe(userBe);
    expect(await readFile(join(agentsDir, "reviewer.md"), "utf8")).toBe(userPersonaNoGlobal);
    expect(await readFile(join(agentsDir, "custom.md"), "utf8")).toBe("Custom user agent\n");
    expect(await readFile(join(skillsDir, "docs-hygiene", "SKILL.md"), "utf8")).toBe(userSkill);
    expect(await readFile(join(skillsDir, "my-personal-skill", "SKILL.md"), "utf8")).toBe(
      personalSkill,
    );

    // Clean removes ONLY Catenext-managed files and leaves all user files untouched
    const cleanPlan = await planAntigravityGlobalClean({ homeDir, agents: true, skills: true });
    expect(cleanPlan.edits.every((e) => e.after === null)).toBe(true);
    expect(cleanPlan.edits.map((e) => e.displayPath)).toContain(
      "~/.gemini/config/agents/orchestrator.md",
    );
    expect(cleanPlan.edits.map((e) => e.displayPath)).toContain(
      "~/.gemini/config/agents/scribe.md",
    );
    expect(cleanPlan.skipped.map((s) => s.displayPath)).toEqual([
      "~/.gemini/config/agents/be.md",
      "~/.gemini/config/agents/custom.md",
      "~/.gemini/config/agents/reviewer.md",
      "~/.gemini/config/skills/docs-hygiene/SKILL.md",
      "~/.gemini/config/skills/my-personal-skill/SKILL.md",
    ]);

    const cleanResult = await applyAntigravityGlobalEdits(cleanPlan.edits, { homeDir });
    expect(cleanResult.applied).toBe(cleanPlan.edits.length);
    expect(cleanResult.removedEmptyDirs.length).toBeGreaterThan(0);

    // Managed files removed, user files still intact
    expect(existsSync(join(agentsDir, "orchestrator.md"))).toBe(false);
    expect(existsSync(join(agentsDir, "scribe.md"))).toBe(false);
    expect(await readFile(join(agentsDir, "be.md"), "utf8")).toBe(userBe);
    expect(await readFile(join(agentsDir, "custom.md"), "utf8")).toBe("Custom user agent\n");
    expect(await readFile(join(skillsDir, "docs-hygiene", "SKILL.md"), "utf8")).toBe(userSkill);
    expect(await readFile(join(skillsDir, "my-personal-skill", "SKILL.md"), "utf8")).toBe(
      personalSkill,
    );
  });

  it("prunes obsolete managed files while preserving unmanaged files", async () => {
    const initial = await planAntigravityGlobalSync({
      homeDir,
      agents: true,
      skills: true,
      personas: [BE_PERSONA, SCRIBE_PERSONA],
    });
    await applyAntigravityGlobalEdits(initial.edits, { homeDir });

    const pruned = await planAntigravityGlobalSync({
      homeDir,
      agents: true,
      skills: true,
      personas: [BE_PERSONA],
      skillsCatalog: DEFAULT_SKILLS.slice(0, 1),
      pruneObsolete: true,
    });
    const deletedPaths = pruned.edits.filter((e) => e.after === null).map((e) => e.displayPath);
    expect(deletedPaths).toContain("~/.gemini/config/agents/scribe.md");
    expect(deletedPaths.length).toBe(1 + (DEFAULT_SKILLS.length - 1));

    await applyAntigravityGlobalEdits(pruned.edits, { homeDir });
    expect(existsSync(resolveAntigravityGlobalAgentPath("scribe", homeDir))).toBe(false);
    expect(existsSync(resolveAntigravityGlobalAgentPath("be", homeDir))).toBe(true);
  });

  it("refuses path escape, symlinks, and forged edits against unmanaged files", async () => {
    const agentsDir = resolveAntigravityGlobalAgentsDir(homeDir);
    await mkdir(agentsDir, { recursive: true });
    const userFile = join(agentsDir, "user.md");
    await writeFile(userFile, "My personal agent\n");

    await expect(
      applyAntigravityGlobalEdits(
        [
          {
            path: userFile,
            displayPath: "~/.gemini/config/agents/user.md",
            kind: "agent",
            before: "My personal agent\n",
            after: null,
          },
        ],
        { homeDir },
      ),
    ).rejects.toThrow(/tanpa marker/);

    await expect(
      applyAntigravityGlobalEdits(
        [
          {
            path: join(homeDir, "escape.md"),
            displayPath: "~/escape.md",
            kind: "agent",
            before: null,
            after: "bad",
          },
        ],
        { homeDir },
      ),
    ).rejects.toThrow(/di luar direktori global/);

    const outside = join(homeDir, "outside.md");
    await writeFile(outside, "outside");
    await symlink(outside, join(agentsDir, "be.md"));
    await expect(
      planAntigravityGlobalSync({ homeDir, agents: true, personas: [BE_PERSONA] }),
    ).rejects.toThrow(/symlink/);
  });
});

describe("maintenance & interview-setup integration", () => {
  it("keeps workspace .agents/agents/*.md generated when Antigravity global sync is opted in", async () => {
    const cmd = { command: "node", args: ["cli.js"] };
    await applyInit(
      repoRoot,
      await planInit({ root: repoRoot, platforms: ["antigravity"], mcpCommand: cmd }),
    );

    // Without opt-in, planSync does not touch global
    const defaultPlan = await planSync({
      root: repoRoot,
      platforms: ["antigravity"],
      fix: false,
      defaultCommand: () => cmd,
    });
    expect(defaultPlan.global).toBeUndefined();

    // With explicit opt-in, planSync includes global plan while workspace subagents still generate
    const optInPlan = await planSync({
      root: repoRoot,
      platforms: ["antigravity"],
      fix: false,
      defaultCommand: () => cmd,
      antigravityGlobal: {
        agents: true,
        skills: true,
        homeDir,
        personas: [BE_PERSONA],
      },
    });
    expect(optInPlan.global).toBeDefined();
    expect(optInPlan.global?.edits.map((e) => e.displayPath)).toContain(
      "~/.gemini/config/agents/be.md",
    );
    expect(optInPlan.global?.edits.map((e) => e.displayPath)).toContain(
      "~/.gemini/config/skills/docs-hygiene/SKILL.md",
    );

    const workspaceSub = await planSubagents(repoRoot, [BE_PERSONA], ["antigravity"]);
    expect(workspaceSub.edits.map((e) => e.path)).toEqual([
      join(".agents", "agents", "orchestrator.md"),
      join(".agents", "agents", "be.md"),
    ]);

    // Non-antigravity platform ignores antigravityGlobal
    const claudePlan = await planSync({
      root: repoRoot,
      platforms: ["claude-code"],
      fix: false,
      defaultCommand: () => cmd,
      antigravityGlobal: { agents: true, skills: true, homeDir },
    });
    expect(claudePlan.global).toBeUndefined();
  });

  it("exposes opt-in Antigravity global hint and setup card in interview-setup", async () => {
    const withoutAg = buildInterviewSetup(repoRoot, "platform");
    expect(withoutAg.hint).toBeUndefined();

    await mkdir(join(repoRoot, ".agents"), { recursive: true });
    const withAg = buildInterviewSetup(repoRoot, "platform");
    expect(withAg.hint).toContain("~/.gemini/config/agents");
    expect(withAg.hint).toContain("~/.gemini/config/skills");
    expect(withAg.hint).toContain("--dry-run");

    const globalCard = buildInterviewSetup(repoRoot, "antigravity_global");
    expect(globalCard).toEqual(buildAntigravityGlobalSetup());
    expect(globalCard.recommended_ids).toEqual(["none"]);
    expect(globalCard.options.map((o) => o.id)).toEqual(["none", "agents", "skills", "both"]);

    expect(parseAntigravityGlobalChoice("none")).toEqual({ agents: false, skills: false });
    expect(parseAntigravityGlobalChoice("agents")).toEqual({ agents: true, skills: false });
    expect(parseAntigravityGlobalChoice("skills")).toEqual({ agents: false, skills: true });
    expect(parseAntigravityGlobalChoice("both")).toEqual({ agents: true, skills: true });
    expect(parseAntigravityGlobalChoice("invalid")).toBeUndefined();
  });

  it("auto-refreshes only existing managed global Antigravity files on version upgrade", async () => {
    const agentsDir = resolveAntigravityGlobalAgentsDir(homeDir);
    await mkdir(agentsDir, { recursive: true });
    await writeFile(join(agentsDir, "custom.md"), "---\nname: custom\n---\nUser agent\n");
    expect(await detectManagedAntigravityGlobal(homeDir)).toMatchObject({
      hasAgents: false,
      hasSkills: false,
    });

    const staleManaged = [
      "---",
      "name: be",
      "inheritMcp: false",
      "---",
      ANTIGRAVITY_GLOBAL_MARKER,
      ANTIGRAVITY_GLOBAL_PERSONA_MARKER,
      "Old global body",
      "",
    ].join("\n");
    await writeFile(join(agentsDir, "be.md"), staleManaged);
    await writeFile(join(agentsDir, "reviewer.md"), "---\nname: reviewer\n---\nUser reviewer\n");

    expect(await detectManagedAntigravityGlobal(homeDir)).toMatchObject({
      hasAgents: true,
      hasSkills: false,
    });

    const existingOnly = await planAntigravityGlobalSync({
      homeDir,
      agents: true,
      skills: false,
      personas: [BE_PERSONA, REVIEWER_PERSONA, SCRIBE_PERSONA],
      existingOnly: true,
    });
    expect(existingOnly.edits.map((e) => e.displayPath)).toEqual(["~/.gemini/config/agents/be.md"]);
    expect(existingOnly.edits[0]?.after).not.toContain("inheritMcp");
    expect(existingOnly.skipped).toEqual([]);

    const cmd = { command: "node", args: ["cli.js"] };
    await applyInit(
      repoRoot,
      await planInit({
        root: repoRoot,
        platforms: ["antigravity"],
        mcpCommand: cmd,
        version: "1.0.0",
      }),
    );

    // Same version does not trigger global auto-refresh.
    const sameVer = await planSync({
      root: repoRoot,
      platforms: ["antigravity"],
      fix: false,
      version: "1.0.0",
      defaultCommand: () => cmd,
      antigravityGlobal: { homeDir, personas: [BE_PERSONA] },
    });
    expect(sameVer.global).toBeUndefined();

    // Version upgrade triggers existing-only refresh of managed global agent; no skills created.
    const upgraded = await planSync({
      root: repoRoot,
      platforms: ["antigravity"],
      fix: false,
      version: "2.0.0",
      defaultCommand: () => cmd,
      antigravityGlobal: { homeDir, personas: [BE_PERSONA] },
    });
    expect(upgraded.global?.edits.map((e) => e.displayPath)).toEqual([
      "~/.gemini/config/agents/be.md",
    ]);
    expect(upgraded.global?.edits[0]?.after).not.toContain("inheritMcp");
    expect(existsSync(resolveAntigravityGlobalSkillsDir(homeDir))).toBe(false);
    expect(await readFile(join(agentsDir, "custom.md"), "utf8")).toBe(
      "---\nname: custom\n---\nUser agent\n",
    );
  });
});
