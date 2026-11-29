import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type PlatformId, SkillNameSchema } from "@catenext/shared";
import { readConfig } from "../core/config.js";
import { readRepoFile } from "../init/repo-files.js";
import { discoverSkillCatalog } from "./discovery.js";
import {
  listSkills,
  parseSkill,
  removeSkill,
  SKILLS_DIR,
  SkillError,
  type SkillIndexItem,
  skillIndex,
  writeSkill,
} from "./repo-skills.js";

export * from "./catalog-specs.js";
export * from "./discovery.js";
export * from "./loader.js";
export * from "./repo-skills.js";

async function readSkillBody(file: string): Promise<string> {
  return (await readFile(file, "utf8")).trim();
}

/** `catenext skill list` */
export async function skillList(
  root: string,
  opts: {
    json?: boolean;
    platforms?: readonly PlatformId[];
    includeUserGlobal?: boolean;
    homeDir?: string;
  },
): Promise<void> {
  const config = await readConfig(root).catch(() => null);
  const platforms = opts.platforms?.length ? opts.platforms : config?.platforms;
  const [{ skills: repoSkills, invalid }, catalog] = await Promise.all([
    listSkills(root),
    discoverSkillCatalog(root, {
      platforms,
      includeUserGlobal: opts.includeUserGlobal,
      homeDir: opts.homeDir,
    }),
  ]);
  const hasNative = catalog.entries.some((e) => e.source_kind !== "repo");
  const index: SkillIndexItem[] = hasNative
    ? catalog.entries.map((e) => ({
        name: e.name,
        when_to_use: e.when_to_use,
        source_id: e.source_id,
        source_kind: e.source_kind,
        source_path: e.source_path,
        ...(e.collision ? { collision: true } : {}),
      }))
    : skillIndex(repoSkills);
  const nativeInvalid = catalog.skipped
    .filter((s) => s.source_id !== "repo:.catenext/skills")
    .map((s) => ({ file: s.path, error: s.reason }));
  const allInvalid = [...invalid, ...nativeInvalid];
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          skills: index,
          invalid: allInvalid,
          ...(hasNative || opts.includeUserGlobal
            ? { sources: catalog.sources, collisions: catalog.collisions }
            : {}),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (index.length === 0 && allInvalid.length === 0) {
    console.log(
      'Belum ada skill. Buat dengan: catenext skill create <name> --when-to-use "..." --file <path.md>',
    );
    return;
  }
  for (const s of index) {
    const tag =
      s.source_kind && s.source_kind !== "repo"
        ? ` [${s.source_id}${s.collision ? ", collision" : ""}]`
        : s.collision
          ? ` [${s.source_id}, collision]`
          : "";
    console.log(`${s.name}${tag}  ${s.when_to_use}`);
  }
  for (const i of allInvalid) console.log(`! Skill dilewati: ${i.error}`);
}

/** `catenext skill create` — gagal bila file sudah ada. */
export async function skillCreate(
  root: string,
  name: string,
  opts: { whenToUse: string; file: string; json?: boolean },
): Promise<void> {
  const parsedName = SkillNameSchema.parse(name);
  const path = join(SKILLS_DIR, `${parsedName}.md`);
  if ((await readRepoFile(root, path)) !== null) {
    throw new SkillError(`Skill "${name}" sudah ada. Gunakan: catenext skill set ${name} ...`);
  }
  const content = await readSkillBody(opts.file);
  const saved = await writeSkill(root, {
    name: parsedName,
    when_to_use: opts.whenToUse,
    content,
  });
  if (opts.json) {
    console.log(
      JSON.stringify({ path: saved.path, created: saved.created, skill: saved.skill }, null, 2),
    );
    return;
  }
  console.log(`✓ Skill "${saved.skill.name}" dibuat di ${saved.path}.`);
}

/** `catenext skill set` — buat atau perbarui; field yang tidak diisi dipertahankan. */
export async function skillSet(
  root: string,
  name: string,
  opts: { whenToUse?: string; file?: string; json?: boolean },
): Promise<void> {
  const parsedName = SkillNameSchema.parse(name);
  const path = join(SKILLS_DIR, `${parsedName}.md`);
  const whenOpt = opts.whenToUse?.trim();
  const contentOpt = opts.file ? await readSkillBody(opts.file) : undefined;
  const source = await readRepoFile(root, path);
  let when = whenOpt;
  let content = contentOpt;
  if (source === null) {
    if (!when || content === undefined) {
      throw new SkillError(
        `Skill "${name}" belum ada. Wajib --when-to-use dan --file, atau: catenext skill create ${name} ...`,
      );
    }
  } else {
    if (!when && content === undefined) {
      throw new SkillError("Berikan --when-to-use dan/atau --file untuk memperbarui skill.");
    }
    const existing = parseSkill(source, `${parsedName}.md`);
    when = when ?? existing.when_to_use;
    content = content ?? existing.content;
  }
  if (!when || content === undefined) {
    throw new SkillError("Isi skill tidak lengkap.");
  }
  const saved = await writeSkill(root, {
    name: parsedName,
    when_to_use: when,
    content,
  });
  if (opts.json) {
    console.log(
      JSON.stringify({ path: saved.path, created: saved.created, skill: saved.skill }, null, 2),
    );
    return;
  }
  console.log(
    `✓ Skill "${saved.skill.name}" ${saved.created ? "dibuat" : "diperbarui"} di ${saved.path}.`,
  );
}

/** `catenext skill remove` */
export async function skillRemove(
  root: string,
  name: string,
  opts: { json?: boolean },
): Promise<void> {
  const removed = await removeSkill(root, name);
  if (opts.json) {
    console.log(JSON.stringify(removed, null, 2));
    return;
  }
  console.log(`✓ Skill "${name}" dihapus (${removed.path}).`);
}
