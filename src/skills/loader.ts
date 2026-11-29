import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  SKILL_LIMITS,
  type SkillCatalogKey,
  SkillNameSchema,
  type SkillSourceId,
} from "@catenext/shared";
import {
  type DiscoverSkillsOptions,
  type LoadedCatalogSkill,
  selectSkillDiscoverySpecs,
} from "./catalog-specs.js";
import { discoverSkillCatalog } from "./discovery.js";
import {
  parseNativeSkillMarkdown,
  readBoundedSkillFile,
  verifyContainedDirectory,
} from "./native-io.js";
import { loadSkill, SkillError } from "./repo-skills.js";

/**
 * Lazy-load full skill body on demand by name (and optional explicit source_id or revision).
 * - If `revision` is set, only repo skills (`.catenext/skills/<name>.md`) are loaded from Git.
 * - If `sourceId` is omitted and `.catenext/skills/<name>.md` exists, repo skill takes precedence
 *   and enforces full repo skill checks.
 * - Otherwise loads from the matching discovered source (or requested `sourceId`).
 */
export async function loadCatalogSkill(
  root: string,
  name: string,
  options: DiscoverSkillsOptions & {
    readonly sourceId?: SkillSourceId;
    readonly revision?: string;
  } = {},
): Promise<LoadedCatalogSkill> {
  const parsedName = SkillNameSchema.safeParse(name);
  if (!parsedName.success) {
    throw new SkillError(`Nama skill "${name}" tidak valid.`);
  }
  const slug = parsedName.data;

  if (options.revision) {
    if (options.sourceId && options.sourceId !== "repo:.catenext/skills") {
      throw new SkillError("Revisi Git hanya didukung untuk skill repo (.catenext/skills).");
    }
    const repoSkill = await loadSkill(root, slug, options.revision);
    return {
      ...repoSkill,
      catalog_key: `repo:.catenext/skills:${repoSkill.name}` as SkillCatalogKey,
      source_id: "repo:.catenext/skills",
      source_kind: "repo",
      source_path: `.catenext/skills/${repoSkill.name}.md`,
      collision: false,
    };
  }

  const catalog = await discoverSkillCatalog(root, {
    ...options,
    maxEntries: SKILL_LIMITS.maxEntriesPerRoot * 4,
  });
  const matches = catalog.entries.filter((e) => e.name === slug);

  if (!options.sourceId || options.sourceId === "repo:.catenext/skills") {
    const repoMatch = matches.find((e) => e.source_id === "repo:.catenext/skills");
    if (repoMatch || options.sourceId === "repo:.catenext/skills") {
      const repoSkill = await loadSkill(root, slug);
      return {
        ...repoSkill,
        catalog_key: `repo:.catenext/skills:${repoSkill.name}` as SkillCatalogKey,
        source_id: "repo:.catenext/skills",
        source_kind: "repo",
        source_path: `.catenext/skills/${repoSkill.name}.md`,
        collision: matches.length > 1,
      };
    }
  }

  const target = options.sourceId
    ? matches.find((e) => e.source_id === options.sourceId)
    : matches[0];

  if (!target) {
    const available =
      catalog.entries
        .map((e) => (e.collision ? `${e.name} (${e.source_id})` : e.name))
        .join(", ") || "(belum ada)";
    const sourceSuffix = options.sourceId ? ` pada sumber "${options.sourceId}"` : "";
    throw new SkillError(`Skill "${slug}"${sourceSuffix} tidak ada. Skill tersedia: ${available}.`);
  }

  const resolvedRoot = resolve(root);
  const resolvedHome = resolve(options.homeDir ?? homedir());
  const specs = selectSkillDiscoverySpecs(options);
  const spec = specs.find((s) => s.sourceId === target.source_id);
  if (!spec) {
    throw new SkillError(`Sumber skill "${target.source_id}" tidak diaktifkan.`);
  }

  const baseDir = spec.sourceKind === "user" ? resolvedHome : resolvedRoot;
  const baseReal = await realpath(baseDir).catch(() => baseDir);
  const sourceRootPath = resolve(baseDir, spec.relativeDir);
  const dirCheck = await verifyContainedDirectory(baseReal, sourceRootPath);
  if (!dirCheck.ok) {
    throw new SkillError(`Sumber skill "${target.source_id}" tidak dapat diakses dengan aman.`);
  }

  const relInsideSource = target.source_path.slice(spec.displayDir.length).replace(/^\/+/, "");
  const absFile = resolve(sourceRootPath, relInsideSource);
  // Verify intermediate directory if nested
  const parentDir = dirname(absFile);
  if (parentDir !== sourceRootPath) {
    const parentCheck = await verifyContainedDirectory(dirCheck.realPath, parentDir);
    if (!parentCheck.ok) {
      throw new SkillError(
        `Folder skill "${target.source_path}" tidak aman: ${parentCheck.reason}`,
      );
    }
  }

  const rawText = await readBoundedSkillFile(dirCheck.realPath, absFile);
  const parsed = parseNativeSkillMarkdown(rawText, target.name, target.source_path);
  return {
    name: parsed.name,
    when_to_use: parsed.whenToUse,
    updated_at: parsed.updatedAt ?? new Date(0).toISOString(),
    content: parsed.content,
    catalog_key: target.catalog_key,
    source_id: target.source_id,
    source_kind: target.source_kind,
    source_path: target.source_path,
    collision: target.collision,
  };
}
