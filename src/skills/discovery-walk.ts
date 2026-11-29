import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { SKILL_LIMITS } from "@catenext/shared";
import type {
  NativeSkillFormat,
  SkillCatalogSkip,
  SkillDiscoveryRootSpec,
} from "./catalog-specs.js";
import { RESERVED_SKILL_NAMES, toPosixPath, verifyContainedDirectory } from "./native-io.js";

export interface RawCandidate {
  readonly spec: SkillDiscoveryRootSpec;
  readonly format: NativeSkillFormat;
  readonly derivedId: string;
  readonly absFilePath: string;
  readonly displayPath: string;
  readonly sourceRootReal: string;
}

export async function collectSourceCandidates(
  spec: SkillDiscoveryRootSpec,
  sourceRootPath: string,
  sourceRootReal: string,
  skipped: SkillCatalogSkip[],
): Promise<RawCandidate[]> {
  const candidates: RawCandidate[] = [];
  let visited = 0;

  const walk = async (dirPath: string, relFromSource: string, depth: number): Promise<void> => {
    if (depth > spec.maxDepth || visited >= SKILL_LIMITS.maxEntriesPerRoot) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      skipped.push({
        source_id: spec.sourceId,
        path: toPosixPath(join(spec.displayDir, relFromSource)),
        reason: "Direktori tidak dapat dibaca.",
      });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    if (depth > 0) {
      const skillMdEntry = entries.find((e) => e.name === "SKILL.md");
      if (skillMdEntry) {
        visited++;
        const absFile = join(dirPath, "SKILL.md");
        const displayPath = toPosixPath(join(spec.displayDir, relFromSource, "SKILL.md"));
        const folderName = basename(dirPath);
        if (RESERVED_SKILL_NAMES.has(folderName.toLowerCase())) {
          skipped.push({
            source_id: spec.sourceId,
            path: displayPath,
            reason: `Folder skill "${folderName}" dicadangkan dan dilewati.`,
          });
          return;
        }
        candidates.push({
          spec,
          format: "skill-dir",
          derivedId: folderName,
          absFilePath: absFile,
          displayPath,
          sourceRootReal,
        });
        // A directory containing SKILL.md is one skill; never recurse into scripts/ or references/.
        return;
      }
    }

    for (const entry of entries) {
      if (visited >= SKILL_LIMITS.maxEntriesPerRoot) break;
      const name = entry.name;
      if (name.startsWith(".") || name === "node_modules") continue;
      if (RESERVED_SKILL_NAMES.has(name.toLowerCase())) {
        skipped.push({
          source_id: spec.sourceId,
          path: toPosixPath(join(spec.displayDir, relFromSource, name)),
          reason: `Nama "${name}" dicadangkan dan dilewati.`,
        });
        continue;
      }

      const absChild = join(dirPath, name);
      const relChild = relFromSource ? join(relFromSource, name) : name;
      const displayChild = toPosixPath(join(spec.displayDir, relChild));

      let childStat: Stats;
      try {
        childStat = await lstat(absChild);
      } catch {
        skipped.push({
          source_id: spec.sourceId,
          path: displayChild,
          reason: "Entri tidak dapat diperiksa.",
        });
        continue;
      }

      if (childStat.isSymbolicLink()) {
        skipped.push({
          source_id: spec.sourceId,
          path: displayChild,
          reason: "Symlink tidak diikuti demi keamanan.",
        });
        continue;
      }

      if (depth === 0 && childStat.isFile() && spec.allowFlatMd && name.endsWith(".md")) {
        if (name.toLowerCase() === "readme.md" || name === "SKILL.md") continue;
        visited++;
        candidates.push({
          spec,
          format: "flat-md",
          derivedId: name.slice(0, -3),
          absFilePath: absChild,
          displayPath: displayChild,
          sourceRootReal,
        });
        continue;
      }

      if (childStat.isDirectory()) {
        const nextDepth = depth + 1;
        if (nextDepth === 1 || (spec.allowNestedSkillMd && nextDepth <= spec.maxDepth)) {
          const check = await verifyContainedDirectory(sourceRootReal, absChild);
          if (!check.ok) {
            skipped.push({
              source_id: spec.sourceId,
              path: displayChild,
              reason: check.reason,
            });
            continue;
          }
          await walk(absChild, relChild, nextDepth);
        }
      }
    }
  };

  await walk(sourceRootPath, "", 0);
  return candidates;
}
