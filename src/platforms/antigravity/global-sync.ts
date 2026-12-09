import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import { ConfigError, isMissingFile } from "../../core/config.js";
import { renameWithRetry, unlinkWithRetry } from "../../core/fs-retry.js";
import { DEFAULT_PERSONAS } from "../../init/seed.js";
import { DEFAULT_SKILLS, type SeedSkill } from "../../skills/seed-skills.js";
import { markdownFrontmatterLines } from "../shared/serialize.js";
import { isReviewerPersona, personaDescription } from "../shared/subagent-body.js";
import type { PersonaItem } from "../types.js";
import { buildAntigravityFrontmatter } from "./frontmatter.js";
import {
  ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR,
  ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR,
  resolveAntigravityGlobalAgentPath,
  resolveAntigravityGlobalAgentsDir,
  resolveAntigravityGlobalSkillPath,
  resolveAntigravityGlobalSkillsDir,
} from "./paths.js";

/** Mandatory marker on every Catenext-managed file under `~/.gemini/config/`. */
export const ANTIGRAVITY_GLOBAL_MARKER = "<!-- catenext:global -->";
export const ANTIGRAVITY_GLOBAL_PERSONA_MARKER = "<!-- catenext:persona -->";
export const ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER = "<!-- catenext:orchestrator -->";

const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const DEFAULT_GLOBAL_PERSONAS: readonly PersonaItem[] = DEFAULT_PERSONAS.map((p) => ({
  ...p,
  scope: "project" as const,
}));

export type AntigravityGlobalScope = {
  agents?: boolean;
  skills?: boolean;
};

export interface AntigravityGlobalEdit {
  /** Absolute path on disk under the target `homeDir`. */
  path: string;
  /** Human-friendly display path (e.g. `~/.gemini/config/agents/be.md`). */
  displayPath: string;
  /** Artifact category. */
  kind: "agent" | "skill";
  before: string | null;
  after: string | null;
}

export interface AntigravityGlobalSkipped {
  path: string;
  displayPath: string;
  kind: "agent" | "skill";
  reason: "unmanaged_file";
}

export interface AntigravityGlobalSyncPlan {
  edits: AntigravityGlobalEdit[];
  skipped: AntigravityGlobalSkipped[];
  agentsDir: string;
  skillsDir: string;
}

export interface PlanAntigravityGlobalSyncOptions extends AntigravityGlobalScope {
  /** Injectable home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Personas to render as project-agnostic global agents (defaults to `DEFAULT_PERSONAS`). */
  personas?: readonly PersonaItem[];
  /** Skills to render as native Antigravity `SKILL.md` files (defaults to `DEFAULT_SKILLS`). */
  skillsCatalog?: readonly SeedSkill[];
  /** Remove obsolete Catenext-managed global files not in the current set (default false). */
  pruneObsolete?: boolean;
}

export interface PlanAntigravityGlobalCleanOptions extends AntigravityGlobalScope {
  /** Injectable home directory (defaults to `os.homedir()`). */
  homeDir?: string;
}

export interface ApplyAntigravityGlobalResult {
  applied: number;
  removedEmptyDirs: string[];
}

function normalizeEol(text: string | null): string | null {
  return text === null ? null : text.replace(/\r\n?/g, "\n");
}

function sameIgnoringEol(a: string | null, b: string | null): boolean {
  return normalizeEol(a) === normalizeEol(b);
}

function assertSafeSlug(value: string, label: string): string {
  if (!SAFE_SLUG.test(value) || value === "." || value === "..") {
    throw new ConfigError(`${label} tidak valid untuk file global Antigravity: ${value}`);
  }
  return value;
}

/** True only when `content` carries both the global marker and a Catenext agent role marker. */
export function isManagedGlobalAgent(
  content: string | null,
  role?: "persona" | "orchestrator",
): boolean {
  if (!content?.includes(ANTIGRAVITY_GLOBAL_MARKER)) return false;
  if (role === "orchestrator") return content.includes(ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER);
  if (role === "persona") return content.includes(ANTIGRAVITY_GLOBAL_PERSONA_MARKER);
  return (
    content.includes(ANTIGRAVITY_GLOBAL_PERSONA_MARKER) ||
    content.includes(ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER)
  );
}

/** True only when `content` carries the Catenext global marker. */
export function isManagedGlobalSkill(content: string | null): boolean {
  return Boolean(content?.includes(ANTIGRAVITY_GLOBAL_MARKER));
}

function isWithinDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function inspectTarget(
  baseDir: string,
  targetPath: string,
): Promise<{ target: string; mode: number | undefined }> {
  const resolvedBase = resolve(baseDir);
  const target = resolve(targetPath);
  if (!isWithinDir(resolvedBase, target)) {
    throw new ConfigError(
      `Path di luar direktori global Antigravity tidak diizinkan: ${targetPath}`,
    );
  }
  const rel = relative(resolvedBase, target);
  let current = resolvedBase;
  const segments = rel.split(sep);
  for (const [index, segment] of segments.entries()) {
    current = resolve(current, segment);
    try {
      const stat = await lstat(current);
      if (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
        throw new ConfigError(
          `Path global Antigravity bukan file/folder biasa (symlink tidak diikuti): ${targetPath}`,
        );
      }
      if (index === segments.length - 1) return { target, mode: stat.mode & 0o777 };
    } catch (error) {
      if (isMissingFile(error)) return { target, mode: undefined };
      throw error;
    }
  }
  return { target, mode: undefined };
}

async function readSafeGlobalFile(baseDir: string, targetPath: string): Promise<string | null> {
  const { target } = await inspectTarget(baseDir, targetPath);
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

/**
 * Render a project-agnostic global orchestrator stub for `~/.gemini/config/agents/orchestrator.md`.
 * Contains no repo-specific stack, repo name, or persona routing list; runtime facts come from `session_brief`.
 */
export function renderGlobalAntigravityOrchestrator(): string {
  const description =
    "Catenext orchestrator (global default) — plan, delegate, present human approvals. Workspace .agents/agents/ overrides per repo.";
  return [
    ...buildAntigravityFrontmatter("orchestrator", description),
    ANTIGRAVITY_GLOBAL_MARKER,
    ANTIGRAVITY_GLOBAL_ORCHESTRATOR_MARKER,
    "<!-- Generated by `catenext` global sync (opt-in). Workspace `.agents/agents/orchestrator.md` overrides per repo. -->",
    "",
    "Read workspace **CATENEXT.md** then **AGENTS.md** at session start.",
    "Call `session_brief` (and `get_project_context` when needed) to load the active repo's stack, personas, isolation mode, and pending approvals.",
    "",
    "## Workflow",
    "",
    "- Follow the isolation mode returned by `session_brief` (`inplace`, `epic`, or `task`).",
    "- Read `runtime.platform` and `personas[].platform_models` from `session_brief` / `get_project_context` (default `inherit`).",
    "- Before `create_tasks`, locate targets via `code_map` / `symbol_search` / `graph_impact` and populate `scope_files`, `doc_refs`, and `verify_command`.",
    "- Delegate with `TASK_ID`, `WORKTREE`, `GOAL`, `FILES`, `GRAPH_HINTS`, `CONTRACTS`, `VERIFY`, `CONSTRAINTS`, `DONE WHEN`. Do not implement persona tasks unless asked.",
    "",
    "## Human approval",
    "",
    "- Present pending approvals one at a time (`APPROVAL NEEDED`: `1) approve / 2) revise / 3) next`).",
    "- Only after an explicit human `1`/approve reply for that card, run `catenext task|review approve <uuid> --if-snapshot <hex> --json` from the repo root.",
    "- `2` (revise) and `3` (next) never run approve; one reply covers one card; subagents and `manage_task` MCP never approve.",
    "- Merge, push, tag, and publish require separate explicit human confirmation.",
    "",
  ].join("\n");
}

/**
 * Render a project-agnostic global persona stub for `~/.gemini/config/agents/<alias>.md`.
 * Deliberately omits repo-specific `Stack`, `Owned repos`, `repoName`, and `layout`; runtime facts come from `claim_task`.
 */
export function renderGlobalAntigravityPersona(persona: PersonaItem): string {
  assertSafeSlug(persona.alias, "Alias persona");
  const isReviewer = isReviewerPersona(persona);
  const isReadVerify = isReadVerifyPersona(persona);
  const aliasJson = JSON.stringify(persona.alias);
  const rules =
    persona.rules.length > 0
      ? persona.rules.map((r) => `- ${r}`)
      : ["- Follow task scope, contracts, and verification commands from claim."];

  const workflow = isReviewer
    ? [
        "## Workflow (one review per call, read-only)",
        "",
        `1. Call \`review_pull_request\` (\`action: "claim"\`, \`task_id\`, \`agent_alias: ${aliasJson}\`, \`compact: true\`, \`include_context: true\`); if no \`TASK_ID\` was provided, call \`action: "list"\` first.`,
        "2. Inspect `review_context_pack` (`diff_meta`, `handoff_decisions`, `verification_command`, `sync_board_excerpt`) before fetching extra docs or diffs.",
        "3. Run read-only verification if needed; do **not** edit files, create worktrees, or merge default/`main`.",
        '4. Submit local recommendation via `review_pull_request` (`action: "submit"`, `decision: "approve" | "request_changes"`, `feedback`) or `report_blocker`. (`approve` is a recommendation only; human runs `catenext review approve`.)',
        "5. Report back concisely: task UUID, `head_sha`, `decision`, key findings, and verify output.",
      ]
    : isReadVerify
      ? [
          "## Workflow (one task per call, read/verify only)",
          "",
          `1. Call \`claim_task\` (\`task_id\`, \`agent_alias: ${aliasJson}\`, \`compact: true\`, \`include_context: true\`); if no \`TASK_ID\` was provided, call \`get_ready_tasks\` first.`,
          "2. Read runtime project facts, `scope_files`, `doc_refs`, `verify_command`, and `context_pack` from the claim response.",
          "3. Run read-only inspection/verification; do **not** edit application code or merge default/`main`.",
          "4. Finish with `complete_handoff` (concise decisions, contracts, file paths) or `report_blocker`, then report to the orchestrator.",
        ]
      : [
          "## Workflow (one task per call, claimed checkout)",
          "",
          `1. Call \`claim_task\` (\`task_id\`, \`agent_alias: ${aliasJson}\`, \`compact: true\`, \`include_context: true\`); if no \`TASK_ID\` was provided, call \`get_ready_tasks\` first.`,
          "2. Read runtime project facts, `scope_files`, `doc_refs`, `verify_command`, and `context_pack` from the claim response.",
          "3. Work only in the claimed checkout/branch and `scope_files`; run `verify_command` and commit on the claimed branch. Never run `git stash` or merge to default/`main`.",
          "4. Finish with `complete_handoff` (concise decisions, changed contracts, file paths, verify output) or `report_blocker`, then report to the orchestrator.",
        ];

  return [
    ...buildAntigravityFrontmatter(
      persona.alias,
      personaDescription(persona, "antigravity"),
      persona,
    ),
    ANTIGRAVITY_GLOBAL_MARKER,
    ANTIGRAVITY_GLOBAL_PERSONA_MARKER,
    "<!-- Generated by `catenext` global sync (opt-in). Workspace `.agents/agents/` overrides per repo. -->",
    "",
    `You are Catenext persona **${persona.alias}** (role: ${persona.role}).`,
    "",
    "## Runtime context",
    "",
    "- This is a project-agnostic global agent stub. Load all repo-specific facts, stack, scope, and contracts from `session_brief` / `claim_task` (`context_pack`).",
    "- If you need another persona's area, report `ASK: <persona> · NEED: <one line> · BLOCKS: <task id>` to the orchestrator.",
    "",
    ...workflow,
    "",
    "## Boundaries",
    "",
    "- Do not call `create_tasks`, `manage_task`, or `upsert_persona`, and never run approve.",
    "- Never run `git stash` (shared across worktrees) and never merge to default/`main`.",
    "- Never publish credentials, tokens, or `.env` secrets in handoffs, docs, commits, or PRs.",
    "",
    "## Rules",
    "",
    ...rules,
    "",
  ].join("\n");
}

/** Render a native Antigravity global skill file (`~/.gemini/config/skills/<name>/SKILL.md`). */
export function renderGlobalAntigravitySkill(skill: SeedSkill): string {
  assertSafeSlug(skill.name, "Nama skill");
  return [
    ...markdownFrontmatterLines(skill.name, skill.when_to_use),
    ANTIGRAVITY_GLOBAL_MARKER,
    "<!-- Generated by `catenext` global skill sync (opt-in). Workspace skills in `.catenext/skills/` override or extend per repo. -->",
    "",
    skill.content.trimEnd(),
    "",
  ].join("\n");
}

/**
 * Plan opt-in global Antigravity agents (`~/.gemini/config/agents/*.md`) and/or
 * global skills (`~/.gemini/config/skills/<name>/SKILL.md`).
 * Never overwrites non-Catenext user files (files missing `<!-- catenext:global -->`).
 */
export async function planAntigravityGlobalSync(
  opts: PlanAntigravityGlobalSyncOptions = {},
): Promise<AntigravityGlobalSyncPlan> {
  const homeDir = opts.homeDir ?? homedir();
  const agentsDir = resolveAntigravityGlobalAgentsDir(homeDir);
  const skillsDir = resolveAntigravityGlobalSkillsDir(homeDir);
  const edits: AntigravityGlobalEdit[] = [];
  const skipped: AntigravityGlobalSkipped[] = [];

  if (!opts.agents && !opts.skills) {
    return { edits, skipped, agentsDir, skillsDir };
  }

  if (opts.agents) {
    const personas = opts.personas ?? DEFAULT_GLOBAL_PERSONAS;
    const wanted = new Set<string>();

    const orchPath = resolveAntigravityGlobalAgentPath("orchestrator", homeDir);
    const orchDisplay = `${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR}/orchestrator.md`;
    wanted.add(orchPath);
    const orchBefore = await readSafeGlobalFile(agentsDir, orchPath);
    if (orchBefore !== null && !isManagedGlobalAgent(orchBefore, "orchestrator")) {
      skipped.push({
        path: orchPath,
        displayPath: orchDisplay,
        kind: "agent",
        reason: "unmanaged_file",
      });
    } else {
      const orchAfter = renderGlobalAntigravityOrchestrator();
      if (!sameIgnoringEol(orchBefore, orchAfter)) {
        edits.push({
          path: orchPath,
          displayPath: orchDisplay,
          kind: "agent",
          before: orchBefore,
          after: orchAfter,
        });
      }
    }

    for (const persona of personas) {
      const alias = assertSafeSlug(persona.alias, "Alias persona");
      const agentPath = resolveAntigravityGlobalAgentPath(alias, homeDir);
      const displayPath = `${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR}/${alias}.md`;
      wanted.add(agentPath);
      const before = await readSafeGlobalFile(agentsDir, agentPath);
      if (before !== null && !isManagedGlobalAgent(before, "persona")) {
        skipped.push({
          path: agentPath,
          displayPath,
          kind: "agent",
          reason: "unmanaged_file",
        });
        continue;
      }
      const after = renderGlobalAntigravityPersona(persona);
      if (!sameIgnoringEol(before, after)) {
        edits.push({
          path: agentPath,
          displayPath,
          kind: "agent",
          before,
          after,
        });
      }
    }

    if (opts.pruneObsolete) {
      const entries = await readdir(agentsDir).catch(() => [] as string[]);
      for (const name of entries.filter((n) => n.endsWith(".md")).sort()) {
        const candidate = join(agentsDir, name);
        if (wanted.has(candidate)) continue;
        const before = await readSafeGlobalFile(agentsDir, candidate).catch(() => null);
        if (isManagedGlobalAgent(before)) {
          edits.push({
            path: candidate,
            displayPath: `${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR}/${name}`,
            kind: "agent",
            before,
            after: null,
          });
        }
      }
    }
  }

  if (opts.skills) {
    const catalog = opts.skillsCatalog ?? DEFAULT_SKILLS;
    const wanted = new Set<string>();

    for (const skill of catalog) {
      const name = assertSafeSlug(skill.name, "Nama skill");
      const skillPath = resolveAntigravityGlobalSkillPath(name, homeDir);
      const displayPath = `${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR}/${name}/SKILL.md`;
      wanted.add(skillPath);
      const before = await readSafeGlobalFile(skillsDir, skillPath);
      if (before !== null && !isManagedGlobalSkill(before)) {
        skipped.push({
          path: skillPath,
          displayPath,
          kind: "skill",
          reason: "unmanaged_file",
        });
        continue;
      }
      const after = renderGlobalAntigravitySkill(skill);
      if (!sameIgnoringEol(before, after)) {
        edits.push({
          path: skillPath,
          displayPath,
          kind: "skill",
          before,
          after,
        });
      }
    }

    if (opts.pruneObsolete) {
      const dirs = await readdir(skillsDir, { withFileTypes: true }).catch(() => []);
      for (const dirent of dirs
        .filter((d) => d.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const candidate = join(skillsDir, dirent.name, "SKILL.md");
        if (wanted.has(candidate)) continue;
        const before = await readSafeGlobalFile(skillsDir, candidate).catch(() => null);
        if (isManagedGlobalSkill(before)) {
          edits.push({
            path: candidate,
            displayPath: `${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR}/${dirent.name}/SKILL.md`,
            kind: "skill",
            before,
            after: null,
          });
        }
      }
    }
  }

  return { edits, skipped, agentsDir, skillsDir };
}

/**
 * Plan removal of Catenext-managed global Antigravity agents and/or skills.
 * Strictly ignores any user-owned file lacking `<!-- catenext:global -->`.
 */
export async function planAntigravityGlobalClean(
  opts: PlanAntigravityGlobalCleanOptions = {},
): Promise<AntigravityGlobalSyncPlan> {
  const homeDir = opts.homeDir ?? homedir();
  const agentsDir = resolveAntigravityGlobalAgentsDir(homeDir);
  const skillsDir = resolveAntigravityGlobalSkillsDir(homeDir);
  const cleanAgents = opts.agents ?? true;
  const cleanSkills = opts.skills ?? true;
  const edits: AntigravityGlobalEdit[] = [];
  const skipped: AntigravityGlobalSkipped[] = [];

  if (cleanAgents) {
    const entries = await readdir(agentsDir).catch(() => [] as string[]);
    for (const name of entries.filter((n) => n.endsWith(".md")).sort()) {
      const candidate = join(agentsDir, name);
      const displayPath = `${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR}/${name}`;
      const before = await readSafeGlobalFile(agentsDir, candidate).catch(() => null);
      if (before === null) continue;
      if (!isManagedGlobalAgent(before)) {
        skipped.push({
          path: candidate,
          displayPath,
          kind: "agent",
          reason: "unmanaged_file",
        });
        continue;
      }
      edits.push({
        path: candidate,
        displayPath,
        kind: "agent",
        before,
        after: null,
      });
    }
  }

  if (cleanSkills) {
    const dirs = await readdir(skillsDir, { withFileTypes: true }).catch(() => []);
    for (const dirent of dirs
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const candidate = join(skillsDir, dirent.name, "SKILL.md");
      const displayPath = `${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR}/${dirent.name}/SKILL.md`;
      const before = await readSafeGlobalFile(skillsDir, candidate).catch(() => null);
      if (before === null) continue;
      if (!isManagedGlobalSkill(before)) {
        skipped.push({
          path: candidate,
          displayPath,
          kind: "skill",
          reason: "unmanaged_file",
        });
        continue;
      }
      edits.push({
        path: candidate,
        displayPath,
        kind: "skill",
        before,
        after: null,
      });
    }
  }

  return { edits, skipped, agentsDir, skillsDir };
}

/**
 * Apply planned global Antigravity edits atomically with safety checks:
 * - Every path must stay inside `~/.gemini/config/agents` or `~/.gemini/config/skills`.
 * - Refuses symlinks and concurrent on-disk modifications.
 * - Never overwrites or deletes an existing file without `<!-- catenext:global -->`.
 */
export async function applyAntigravityGlobalEdits(
  edits: readonly AntigravityGlobalEdit[],
  opts: { homeDir?: string } = {},
): Promise<ApplyAntigravityGlobalResult> {
  const homeDir = opts.homeDir ?? homedir();
  const agentsDir = resolveAntigravityGlobalAgentsDir(homeDir);
  const skillsDir = resolveAntigravityGlobalSkillsDir(homeDir);
  const pending = edits.filter((edit) => !sameIgnoringEol(edit.before, edit.after));

  const validated: Array<{
    edit: AntigravityGlobalEdit;
    target: string;
    mode: number | undefined;
    temp?: string;
  }> = [];

  for (const edit of pending) {
    const baseDir = edit.kind === "agent" ? agentsDir : skillsDir;
    const { target, mode } = await inspectTarget(baseDir, edit.path);
    const onDisk = await readSafeGlobalFile(baseDir, target);
    if (!sameIgnoringEol(onDisk, edit.before)) {
      throw new ConfigError(
        `${edit.displayPath} berubah setelah rencana global dibuat. Jalankan perintah ulang.`,
      );
    }
    if (onDisk !== null) {
      const managed =
        edit.kind === "agent" ? isManagedGlobalAgent(onDisk) : isManagedGlobalSkill(onDisk);
      if (!managed) {
        throw new ConfigError(
          `${edit.displayPath} bukan file yang dikelola Catenext (tanpa marker ${ANTIGRAVITY_GLOBAL_MARKER}); menolak menimpa/menghapus.`,
        );
      }
    }
    validated.push({ edit, target, mode });
  }

  const cleanupTemps = () =>
    Promise.all(
      validated.map(({ temp }) =>
        temp
          ? unlinkWithRetry(temp).catch((error: unknown) => {
              if (!isMissingFile(error)) throw error;
            })
          : undefined,
      ),
    );

  const removedEmptyDirs: string[] = [];
  try {
    for (const entry of validated) {
      if (entry.edit.after === null) continue;
      await mkdir(dirname(entry.target), { recursive: true });
      entry.temp = `${entry.target}.${randomUUID()}.tmp`;
      await writeFile(entry.temp, entry.edit.after, { flag: "wx", mode: entry.mode });
    }
    for (const entry of validated) {
      if (entry.edit.after === null) {
        await unlinkWithRetry(entry.target);
        if (entry.edit.kind === "skill") {
          const skillParent = dirname(entry.target);
          if (isWithinDir(skillsDir, skillParent)) {
            await rmdir(skillParent)
              .then(() => {
                removedEmptyDirs.push(skillParent);
              })
              .catch(() => undefined);
          }
        }
      } else if (entry.temp) {
        await renameWithRetry(entry.temp, entry.target);
        entry.temp = undefined;
      }
    }
  } catch (error) {
    await cleanupTemps().catch(() => undefined);
    throw error;
  }

  await cleanupTemps();
  return { applied: validated.length, removedEmptyDirs };
}

/** Format planned/applied global edits using `~/.gemini/config/...` display paths. */
export function summarizeAntigravityGlobalEdits(edits: readonly AntigravityGlobalEdit[]): string[] {
  return edits.map(({ displayPath, before, after }) =>
    after === null
      ? `- dihapus  ${displayPath}`
      : before === null
        ? `+ dibuat   ${displayPath}`
        : `~ diubah   ${displayPath}`,
  );
}
