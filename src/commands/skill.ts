import { type SkillSourceId, SkillSourceIdSchema } from "@catenext/shared";
import { type Command, InvalidArgumentError } from "commander";
import { cliService, requireRoot } from "../cli/handlers/planning-context.js";
import { findProjectRoot, readConfig } from "../core/config.js";
import {
  loadCatalogSkill,
  skillCreate,
  skillList,
  skillRemove,
  skillSet,
} from "../skills/index.js";
import {
  buildTemplateBundle,
  formatImportSummary,
  importTemplateBundle,
  loadTemplateBundle,
  TemplateBundleError,
  warnRedactions,
  writeTemplateBundle,
} from "../skills/template-bundle.js";
import { friendly, PLATFORM_OPT, type PlatformOptions } from "./shared.js";

/** Register `skill` and `template` subcommands. */
export function registerSkillCommands(program: Command) {
  const skill = program
    .command("skill")
    .description("Manage Markdown repo skills in .catenext/skills and discover native skills");

  skill
    .command("list")
    .description("List valid repo skills and installed native skill catalog")
    .option(...PLATFORM_OPT)
    .option("--user-skills", "Include read-only user-global skill discovery")
    .option("--json", "JSON output")
    .action((opts: { json?: boolean; userSkills?: boolean } & PlatformOptions) =>
      friendly(async () =>
        skillList((await findProjectRoot()) ?? process.cwd(), {
          json: opts.json,
          platforms: opts.platform,
          includeUserGlobal: Boolean(opts.userSkills),
        }),
      ),
    );

  skill
    .command("create")
    .description("Create a new skill (fails if name already exists)")
    .argument("<name>", "Skill name, e.g. api-style")
    .requiredOption("--when-to-use <text>", "When agents should load this skill")
    .requiredOption("--file <path>", "Markdown skill body file (without frontmatter)")
    .option("--json", "JSON output")
    .action((name: string, opts: { whenToUse: string; file: string; json?: boolean }) =>
      friendly(async () =>
        skillCreate(await requireRoot(), name, {
          whenToUse: opts.whenToUse,
          file: opts.file,
          json: opts.json,
        }),
      ),
    );

  skill
    .command("set")
    .description("Create or update a skill (omitted fields are preserved)")
    .argument("<name>")
    .option("--when-to-use <text>", "Update when-to-use guidance")
    .option("--file <path>", "New Markdown skill body file")
    .option("--json", "JSON output")
    .action((name: string, opts: { whenToUse?: string; file?: string; json?: boolean }) =>
      friendly(async () =>
        skillSet(await requireRoot(), name, {
          whenToUse: opts.whenToUse,
          file: opts.file,
          json: opts.json,
        }),
      ),
    );

  skill
    .command("remove")
    .description("Remove skill file from .catenext/skills")
    .argument("<name>")
    .option("--json", "JSON output")
    .action((name: string, opts: { json?: boolean }) =>
      friendly(async () => skillRemove(await requireRoot(), name, { json: opts.json })),
    );

  skill
    .command("load")
    .description("Read skill from local catalog or Git revision (.catenext/skills)")
    .argument("<name>")
    .option("--revision <sha>", "Git commit SHA for cross-device parity")
    .option("--source <id>", "Select specific source_id on skill name collision", (val: string) => {
      const parsed = SkillSourceIdSchema.safeParse(val.trim());
      if (!parsed.success) {
        throw new InvalidArgumentError(`source_id tidak valid: ${JSON.stringify(val)}.`);
      }
      return parsed.data;
    })
    .option(...PLATFORM_OPT)
    .option("--user-skills", "Allow loading from user-global skill sources")
    .option("--json")
    .action(
      (
        name: string,
        opts: {
          revision?: string;
          source?: SkillSourceId;
          userSkills?: boolean;
          json?: boolean;
        } & PlatformOptions,
      ) =>
        friendly(async () => {
          const root = (await findProjectRoot()) ?? process.cwd();
          const config = await readConfig(root).catch(() => null);
          const skillBody = await loadCatalogSkill(root, name, {
            platforms: opts.platform?.length ? opts.platform : config?.platforms,
            includeUserGlobal: Boolean(opts.userSkills),
            sourceId: opts.source,
            revision: opts.revision,
          });
          console.log(
            opts.json
              ? JSON.stringify(
                  { ...skillBody, ...(opts.revision ? { revision: opts.revision } : {}) },
                  null,
                  2,
                )
              : skillBody.content,
          );
        }),
    );

  const templateCmd = program
    .command("template")
    .description("Export/import persona + repo skill bundles across projects (secrets redacted)");

  templateCmd
    .command("export")
    .description("Export personas + repo skills to JSON (secrets scrubbed)")
    .option("-o, --out <file>", "Write to file (default: stdout)")
    .option("--json", "JSON stdout alias (same as omitting -o)")
    .action((opts: { out?: string; json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot();
        const config = await readConfig(root);
        const service = await cliService(root);
        const { bundle, redacted, redactions } = await buildTemplateBundle(service, root, config);
        warnRedactions(redacted, redactions);
        if (opts.out) {
          await writeTemplateBundle(opts.out, bundle);
          console.log(
            `✓ Template diekspor ke ${opts.out} (${bundle.personas.length} persona, ${bundle.skills.length} skill).`,
          );
          return;
        }
        console.log(JSON.stringify(bundle, null, 2));
      }),
    );

  templateCmd
    .command("import")
    .description("Import persona + skill bundle (re-scrubbed; upsert)")
    .argument("<file>", "Bundle JSON path (or - for stdin)")
    .option("--personas-only", "Import personas only")
    .option("--skills-only", "Import skills only")
    .option("--dry-run", "Show summary without writing")
    .option("--json", "JSON output")
    .action(
      (
        file: string,
        opts: { personasOnly?: boolean; skillsOnly?: boolean; dryRun?: boolean; json?: boolean },
      ) =>
        friendly(async () => {
          if (opts.personasOnly && opts.skillsOnly) {
            throw new TemplateBundleError(
              "Pilih --personas-only atau --skills-only, bukan keduanya.",
            );
          }
          const root = await requireRoot();
          const service = await cliService(root);
          const { bundle, redacted, redactions } = await loadTemplateBundle(file);
          warnRedactions(redacted, redactions);
          const result = await importTemplateBundle(service, root, bundle, {
            personas: !opts.skillsOnly,
            skills: !opts.personasOnly,
            dryRun: Boolean(opts.dryRun),
          });
          result.redacted = redacted;
          if (opts.json) return console.log(JSON.stringify(result, null, 2));
          console.log(formatImportSummary(result));
          if (result.personas.created.length)
            console.log(`  personas created: ${result.personas.created.join(", ")}`);
          if (result.personas.updated.length)
            console.log(`  personas updated: ${result.personas.updated.join(", ")}`);
          if (result.skills.created.length)
            console.log(`  skills created: ${result.skills.created.join(", ")}`);
          if (result.skills.updated.length)
            console.log(`  skills updated: ${result.skills.updated.join(", ")}`);
        }),
    );
}
