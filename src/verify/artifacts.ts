import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CatenextConfig, PlatformId } from "@catenext/shared";
import {
  type EntryPointerState,
  entryPointerAdvice,
  inspectEntryPointer,
  MASTER_MARKER,
  MASTER_PROMPT_FILE,
  PLATFORM_ENTRY_FILES,
} from "../agents/entry-pointers.js";
import {
  ORCHESTRATOR_MARKER,
  SUBAGENT_DIRS,
  SUBAGENT_MARKER,
  subagentExtension,
} from "../agents/subagents.js";
import { isMissingFile, stateFilePath } from "../core/config.js";
import { openDatabaseAt } from "../db/open.js";
import {
  hasJournalSidecars,
  readSqliteSnapshot,
  sqliteHeaderValid,
} from "../diagnostics/sqlite-read.js";
import { AGENTS_MD, BLOCK_START } from "../init/agents-md.js";
import { readRepoFile } from "../init/repo-files.js";
import {
  inspectAntigravityStubDrift,
  inspectAntigravityStubFrontmatter,
} from "../platforms/antigravity/verify.js";
import { inspectClaudeStubDrift, inspectClaudeStubTools } from "../platforms/claude-code/verify.js";
import { listSkills, SKILLS_DIR } from "../skills/index.js";
import type { CheckLine } from "./format.js";

export interface PersonaRef {
  alias: string;
  role: string;
}

function personasFromDb(db: DatabaseSync, projectId: string): PersonaRef[] {
  const hasPersonas = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personas'")
    .get();
  if (!hasPersonas) return [];
  return db
    .prepare("SELECT alias, role FROM personas WHERE project_id = ? ORDER BY alias")
    .all(projectId) as unknown as PersonaRef[];
}

function listPersonaRefs(state: string, projectId: string): PersonaRef[] {
  try {
    const db = openDatabaseAt(state, { readOnly: true });
    try {
      return personasFromDb(db, projectId);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

function stubPath(platform: PlatformId, name: string): string | null {
  const dir = SUBAGENT_DIRS[platform];
  if (!dir) return null;
  return join(dir, `${name}.${subagentExtension(platform)}`);
}

/** Read-only inventory of `.catenext/skills` with numbered next-fix tips for invalid files. */
export async function inspectLocalSkills(root: string): Promise<CheckLine[]> {
  const { skills, invalid } = await listSkills(root);
  if (invalid.length === 0) {
    return [{ id: "skills.valid", ok: true, label: `Skill lokal valid: ${skills.length}` }];
  }
  return invalid.map(({ file, error }) => {
    const path = file === SKILLS_DIR ? file : join(SKILLS_DIR, file);
    const slug = file === SKILLS_DIR ? "dir" : file.replace(/\.md$/i, "");
    return {
      id: `skills.invalid.${slug}`,
      ok: false,
      label: `Skill lokal: ${path}`,
      hint: error,
      fixKey: "skills" as const,
    };
  });
}

/** Read-only onboarding artifact inventory (CATENEXT.md, entry pointers, AGENTS block, stubs). */
export async function inspectOnboardingArtifacts(
  root: string,
  config: CatenextConfig,
  platforms: readonly PlatformId[],
  opts: { personaStubs?: boolean | "snapshot" } = {},
): Promise<CheckLine[]> {
  const checkPersonaStubs = opts.personaStubs !== false;
  const personaViaSnapshot = opts.personaStubs === "snapshot";
  const lines: CheckLine[] = [];
  const syncForce = {
    fixKey: "sync-force" as const,
    hint: "Jalankan `catenext sync --force` untuk menulis ulang file yang dikelola Catenext.",
  };

  const master = await readRepoFile(root, MASTER_PROMPT_FILE);
  if (master === null) {
    lines.push({
      id: "artifacts.master",
      ok: false,
      label: `Master prompt: ${MASTER_PROMPT_FILE}`,
      hint: "File belum ada. Jalankan `catenext init` atau `catenext sync --force`.",
      fixKey: "init",
    });
  } else if (!master.includes(MASTER_MARKER)) {
    lines.push({
      id: "artifacts.master",
      ok: false,
      label: `Master prompt: ${MASTER_PROMPT_FILE}`,
      ...syncForce,
      hint: "File ada tetapi bukan stub Catenext. Gabungkan manual, atau jalankan `catenext sync --force` yang mengganti SELURUH isi file (salinan lama ada di backup).",
    });
  } else {
    lines.push({ id: "artifacts.master", ok: true, label: `Master prompt: ${MASTER_PROMPT_FILE}` });
  }

  const agents = await readRepoFile(root, AGENTS_MD);
  if (agents === null || !agents.includes(BLOCK_START)) {
    lines.push({
      id: "artifacts.agents",
      ok: false,
      label: `Blok orchestrator: ${AGENTS_MD}`,
      hint:
        agents === null
          ? "AGENTS.md belum ada atau tanpa blok Catenext. Jalankan `catenext init` atau `catenext sync --force`."
          : "AGENTS.md ada tetapi tanpa blok `<!-- catenext:start -->`. Jalankan `catenext sync --force`.",
      fixKey: agents === null ? "init" : "sync-force",
    });
  } else {
    lines.push({ id: "artifacts.agents", ok: true, label: `Blok orchestrator: ${AGENTS_MD}` });
  }

  for (const platform of platforms) {
    const entryPath = PLATFORM_ENTRY_FILES[platform];
    if (!entryPath) continue;
    const entry = await inspectEntryPointer(root, platform, entryPath);
    const id = `artifacts.entry.${platform}`;
    const label = `Entry pointer (${platform}): ${entryPath}`;
    const fixHint: Partial<Record<EntryPointerState, string>> = {
      missing: "Pointer platform belum ada. Jalankan `catenext sync`.",
      user: "File ini belum punya blok Catenext. Jalankan `catenext sync`; isi lain dipertahankan.",
      "stale-block": "Blok Catenext di file ini usang. Jalankan `catenext sync`.",
    };
    const hint = fixHint[entry.state];
    if (hint) lines.push({ id, ok: false, label, hint, fixKey: "sync" });
    else if (entry.state === "broken" || entry.state === "link")
      lines.push({ id, ok: false, label, hint: entryPointerAdvice(entryPath, entry) });
    else lines.push({ id, ok: true, label });
  }

  for (const platform of platforms) {
    const orchPath = stubPath(platform, "orchestrator");
    if (!orchPath) continue;
    const orch = await readRepoFile(root, orchPath);
    const label = `Stub orchestrator (${platform}): ${orchPath}`;
    if (orch === null || !orch.includes(ORCHESTRATOR_MARKER)) {
      lines.push({
        id: `artifacts.stub.orchestrator.${platform}`,
        ok: false,
        label,
        ...syncForce,
        hint: "Stub orchestrator belum ada atau tidak dikelola Catenext. Jalankan `catenext sync --force`.",
      });
    } else {
      lines.push({ id: `artifacts.stub.orchestrator.${platform}`, ok: true, label });
    }
  }

  let personas: PersonaRef[] = [];
  if (checkPersonaStubs) {
    const state = stateFilePath(root, config);
    try {
      const stat = await lstat(state);
      const journalFree = stat.isFile() && stat.nlink === 1 && !(await hasJournalSidecars(state));
      if (journalFree && (await sqliteHeaderValid(state))) {
        personas = personaViaSnapshot
          ? ((await readSqliteSnapshot(state, (db) => personasFromDb(db, config.project_id))) ?? [])
          : listPersonaRefs(state, config.project_id);
      }
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }

  for (const { alias } of personas) {
    for (const platform of platforms) {
      const path = stubPath(platform, alias);
      if (!path) continue;
      const body = await readRepoFile(root, path);
      const label = `Stub persona ${alias} (${platform}): ${path}`;
      if (body === null || !body.includes(SUBAGENT_MARKER)) {
        lines.push({
          id: `artifacts.stub.persona.${alias}.${platform}`,
          ok: false,
          label,
          ...syncForce,
          hint: "Stub persona belum ada atau bukan file Catenext. Jalankan `catenext sync --force`.",
        });
      } else {
        lines.push({ id: `artifacts.stub.persona.${alias}.${platform}`, ok: true, label });
      }
    }
  }

  if (platforms.includes("claude-code")) {
    const stubCheck = await inspectClaudeStubTools(root, personas);
    if (stubCheck) lines.push(stubCheck);
    const driftCheck = await inspectClaudeStubDrift(root, personas);
    if (driftCheck) lines.push(driftCheck);
  }

  if (platforms.includes("antigravity")) {
    const fmCheck = await inspectAntigravityStubFrontmatter(root, personas);
    if (fmCheck) lines.push(fmCheck);
    const driftCheck = await inspectAntigravityStubDrift(root, personas);
    if (driftCheck) lines.push(driftCheck);
  }

  return lines;
}
