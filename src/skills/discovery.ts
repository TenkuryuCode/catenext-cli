import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  SKILL_LIMITS,
  type SkillCatalogKey,
  type SkillIndexEntry,
  type SkillSourceId,
} from "@catenext/shared";
import {
  type DiscoveredSkillEntry,
  type DiscoveredSkillSourceReport,
  type DiscoverSkillsOptions,
  type SkillCatalogResult,
  type SkillCatalogSkip,
  selectSkillDiscoverySpecs,
} from "./catalog-specs.js";
import { collectSourceCandidates } from "./discovery-walk.js";
import {
  parseNativeSkillMarkdown,
  readBoundedSkillFile,
  sanitizeSummary,
  toPosixPath,
  verifyContainedDirectory,
} from "./native-io.js";
import { listSkills, SKILLS_DIR, SkillError } from "./repo-skills.js";

/**
 * Build a unified, provenance-aware skill catalog across `.catenext/skills`, native project
 * skill directories, and (only when `includeUserGlobal: true`) explicit user skill directories.
 * Never mutates, copies, or executes user skill files.
 */
export async function discoverSkillCatalog(
  root: string,
  options: DiscoverSkillsOptions = {},
): Promise<SkillCatalogResult> {
  const resolvedRoot = resolve(root);
  const rootReal = await realpath(resolvedRoot).catch(() => resolvedRoot);
  const resolvedHome = resolve(options.homeDir ?? homedir());
  const homeReal = await realpath(resolvedHome).catch(() => resolvedHome);
  const specs = selectSkillDiscoverySpecs(options);

  const rawEntries: Array<
    Omit<DiscoveredSkillEntry, "collision" | "collision_sources"> & {
      readonly precedence: number;
    }
  > = [];
  const sources: DiscoveredSkillSourceReport[] = [];
  const skipped: SkillCatalogSkip[] = [];

  for (const spec of specs) {
    if (spec.sourceId === "repo:.catenext/skills") {
      const repoDir = join(resolvedRoot, SKILLS_DIR);
      const dirCheck = await verifyContainedDirectory(rootReal, repoDir);
      const exists = dirCheck.ok;
      const { skills, invalid } = await listSkills(resolvedRoot);
      for (const item of invalid) {
        skipped.push({
          source_id: spec.sourceId,
          path: toPosixPath(join(spec.displayDir, item.file)),
          reason: item.error,
        });
      }
      for (const skill of skills) {
        const catalogKey = `${spec.sourceId}:${skill.name}` as SkillCatalogKey;
        rawEntries.push({
          catalog_key: catalogKey,
          name: skill.name,
          when_to_use: sanitizeSummary(skill.when_to_use),
          source_id: spec.sourceId,
          source_kind: "repo",
          platform: "catenext",
          format: "catenext-md",
          source_path: toPosixPath(join(spec.displayDir, `${skill.name}.md`)),
          updated_at: skill.updated_at,
          precedence: spec.precedence,
        });
      }
      sources.push({
        source_id: spec.sourceId,
        source_kind: spec.sourceKind,
        platform: spec.platform,
        root_path: spec.displayDir,
        exists,
        discovered_count: skills.length,
        skipped_count: invalid.length,
      });
      continue;
    }

    const baseDir = spec.sourceKind === "user" ? resolvedHome : resolvedRoot;
    const baseReal = spec.sourceKind === "user" ? homeReal : rootReal;
    const sourceRootPath = resolve(baseDir, spec.relativeDir);
    const relToBase = relative(baseDir, sourceRootPath);
    if (
      !relToBase ||
      relToBase.startsWith(`..${sep}`) ||
      relToBase === ".." ||
      isAbsolute(relToBase)
    ) {
      skipped.push({
        source_id: spec.sourceId,
        path: spec.displayDir,
        reason: "Root sumber berada di luar batas direktori.",
      });
      sources.push({
        source_id: spec.sourceId,
        source_kind: spec.sourceKind,
        platform: spec.platform,
        root_path: spec.displayDir,
        exists: false,
        discovered_count: 0,
        skipped_count: 1,
      });
      continue;
    }

    // Also check intermediate parent directories (e.g., .claude or .opencode) for symlinks.
    const segments = relToBase.split(sep);
    let current = baseDir;
    let parentFailed: string | undefined;
    for (const seg of segments) {
      current = join(current, seg);
      const check = await verifyContainedDirectory(baseReal, current);
      if (!check.ok) {
        parentFailed = check.reason;
        break;
      }
    }

    if (parentFailed !== undefined) {
      if (parentFailed !== "missing") {
        skipped.push({
          source_id: spec.sourceId,
          path: spec.displayDir,
          reason: parentFailed,
        });
      }
      sources.push({
        source_id: spec.sourceId,
        source_kind: spec.sourceKind,
        platform: spec.platform,
        root_path: spec.displayDir,
        exists: false,
        discovered_count: 0,
        skipped_count: parentFailed === "missing" ? 0 : 1,
      });
      continue;
    }

    const sourceRootReal = await realpath(sourceRootPath);
    const beforeSkipCount = skipped.length;
    const candidates = await collectSourceCandidates(spec, sourceRootPath, sourceRootReal, skipped);

    const seenInSource = new Map<string, string>();
    let discoveredCount = 0;

    for (const candidate of candidates) {
      try {
        const rawText = await readBoundedSkillFile(candidate.sourceRootReal, candidate.absFilePath);
        const parsed = parseNativeSkillMarkdown(
          rawText,
          candidate.derivedId,
          candidate.displayPath,
        );
        const prevPath = seenInSource.get(parsed.name);
        if (prevPath) {
          skipped.push({
            source_id: spec.sourceId,
            path: candidate.displayPath,
            reason: `${candidate.displayPath}: duplikat nama "${parsed.name}" di sumber yang sama (${prevPath}).`,
          });
          continue;
        }
        seenInSource.set(parsed.name, candidate.displayPath);
        discoveredCount++;
        const catalogKey = `${spec.sourceId}:${parsed.name}` as SkillCatalogKey;
        rawEntries.push({
          catalog_key: catalogKey,
          name: parsed.name,
          ...(parsed.displayName ? { display_name: parsed.displayName } : {}),
          when_to_use: parsed.whenToUse,
          source_id: spec.sourceId,
          source_kind: spec.sourceKind,
          platform: spec.platform,
          format: candidate.format,
          source_path: candidate.displayPath,
          ...(parsed.updatedAt ? { updated_at: parsed.updatedAt } : {}),
          ...(parsed.disableModelInvocation ? { disable_model_invocation: true } : {}),
          precedence: spec.precedence,
        });
      } catch (error) {
        skipped.push({
          source_id: spec.sourceId,
          path: candidate.displayPath,
          reason:
            error instanceof SkillError
              ? error.message
              : `${candidate.displayPath}: file skill tidak dapat dibaca dengan aman.`,
        });
      }
    }

    sources.push({
      source_id: spec.sourceId,
      source_kind: spec.sourceKind,
      platform: spec.platform,
      root_path: spec.displayDir,
      exists: true,
      discovered_count: discoveredCount,
      skipped_count: skipped.length - beforeSkipCount,
    });
  }

  rawEntries.sort(
    (a, b) =>
      a.precedence - b.precedence ||
      a.name.localeCompare(b.name) ||
      a.source_id.localeCompare(b.source_id),
  );

  const sourcesByName = new Map<string, SkillSourceId[]>();
  for (const entry of rawEntries) {
    const list = sourcesByName.get(entry.name) ?? [];
    if (!list.includes(entry.source_id)) list.push(entry.source_id);
    sourcesByName.set(entry.name, list);
  }

  const collisions: Array<{ readonly name: string; readonly sources: SkillSourceId[] }> = [];
  for (const [name, srcList] of [...sourcesByName.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (srcList.length > 1) {
      collisions.push({ name, sources: srcList });
    }
  }

  const maxEntries = Math.max(1, options.maxEntries ?? SKILL_LIMITS.maxCatalogEntries);
  const truncated = rawEntries.length > maxEntries;
  const entries: DiscoveredSkillEntry[] = rawEntries.slice(0, maxEntries).map((entry) => {
    const srcList = sourcesByName.get(entry.name) ?? [entry.source_id];
    const hasCollision = srcList.length > 1;
    const { precedence: _precedence, ...rest } = entry;
    return {
      ...rest,
      collision: hasCollision,
      ...(hasCollision ? { collision_sources: srcList } : {}),
    };
  });

  return {
    entries,
    sources,
    collisions,
    skipped,
    truncated,
  };
}

/** Convert catalog entries to compact Tier-1 SkillIndexEntry items for MCP get_project_context. */
export function toSkillIndexEntries(
  entries: readonly DiscoveredSkillEntry[],
  repoName: string,
): SkillIndexEntry[] {
  return entries.map((entry) => ({
    name: entry.name,
    when_to_use: entry.when_to_use,
    repo_name: repoName,
    source_id: entry.source_id,
    source_kind: entry.source_kind,
    source_path: entry.source_path,
    ...(entry.collision ? { collision: true } : {}),
  }));
}

/** Names shown inline in the one-line collision summary before "+N lainnya". */
const COLLISION_PREVIEW_NAMES = 3;

/**
 * One summary line for all skill-name collisions (default), or one line per collision
 * with its sources when `verbose` is set.
 */
export function formatSkillCollisionLines(
  collisions: SkillCatalogResult["collisions"],
  options: { readonly verbose?: boolean } = {},
): string[] {
  if (collisions.length === 0) return [];
  if (options.verbose) {
    return collisions.map(
      (col) =>
        `! Kolisi nama skill "${col.name}" lintas sumber (${col.sources.join(" vs ")}); identitas sumber tetap dipisah.`,
    );
  }
  const names = collisions.slice(0, COLLISION_PREVIEW_NAMES).map((col) => col.name);
  const rest = collisions.length - names.length;
  const list = `${names.join(", ")}${rest > 0 ? ` +${rest} lainnya` : ""}`;
  return [
    `! ${collisions.length} kolisi nama skill lintas sumber (${list}); identitas sumber tetap dipisah. Detail: --verbose.`,
  ];
}

/** Format human-readable discovery summary lines for init/sync/dry-run. */
export function formatSkillCatalogSummary(
  catalog: SkillCatalogResult,
  options: { readonly verbose?: boolean } = {},
): string[] {
  const lines: string[] = [];
  const repoCount = catalog.entries.filter((e) => e.source_kind === "repo").length;
  const nativeCount = catalog.entries.length - repoCount;
  const activeSources = catalog.sources.filter(
    (s) => s.exists && (s.discovered_count > 0 || s.skipped_count > 0),
  );
  if (nativeCount > 0) {
    const breakdown = activeSources
      .filter((s) => s.discovered_count > 0)
      .map((s) => `${s.root_path} (${s.discovered_count})`)
      .join(", ");
    lines.push(
      `• ${catalog.entries.length} skill terdeteksi (${repoCount} repo, ${nativeCount} native: ${breakdown}).`,
    );
  } else {
    lines.push(`• ${repoCount} skill lokal valid.`);
  }
  lines.push(...formatSkillCollisionLines(catalog.collisions, options));
  for (const skip of catalog.skipped) {
    lines.push(`! Skill dilewati: ${skip.reason}`);
  }
  return lines;
}
