import type { Command } from "commander";
import { requireRoot } from "../cli/handlers/planning-context.js";
import { readConfig } from "../core/config.js";
import {
  expectedPersonas,
  findUnknownFolderOwners,
  formatUnknownFolderOwners,
  type KnownPersona,
  readInitAnswers,
  readProjectPersonas,
  type UnknownFolderOwner,
} from "../init/answers.js";
import { friendly } from "./shared.js";

export interface ValidateSource {
  source: string;
  ok: boolean;
  personas: KnownPersona[];
  unknown: UnknownFolderOwner[];
  message?: string;
}

export interface ValidateReport {
  ok: boolean;
  checks: ValidateSource[];
}

/** Validate folder_map owners in config (and an optional answers file) against real personas. */
export async function runValidate(root: string, answersFile?: string): Promise<ValidateReport> {
  const config = await readConfig(root);
  const registered = await readProjectPersonas(root, config);
  const checks: ValidateSource[] = [];
  const check = (
    source: string,
    folderMap: { glob: string; persona: string }[],
    known: KnownPersona[],
  ) => {
    const unknown = findUnknownFolderOwners(folderMap, known);
    checks.push({
      source,
      ok: unknown.length === 0,
      personas: known,
      unknown,
      ...(unknown.length ? { message: formatUnknownFolderOwners(unknown, known, source) } : {}),
    });
  };
  if (registered === null) {
    checks.push({
      source: "personas",
      ok: false,
      personas: [],
      unknown: [],
      message: "Cannot read registered personas from the state file. Run `catenext doctor`.",
    });
  } else {
    const folderMap = config.project_context?.folder_map ?? [];
    if (folderMap.length) check(".catenext/config.yaml folder_map", folderMap, registered);
    if (answersFile) {
      const answers = await readInitAnswers(answersFile);
      check(`${answersFile} folder_map`, answers.folder_map, expectedPersonas(registered, answers));
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export function registerValidateCommand(program: Command): void {
  program
    .command("validate")
    .description("Validasi owner folder_map (config dan --answers) terhadap persona terdaftar")
    .option("--answers <file>", "Periksa juga file init answers (YAML) sebelum init/reconfigure")
    .option("--json", "Keluaran JSON")
    .action((opts: { answers?: string; json?: boolean }) =>
      friendly(async () => {
        const root = await requireRoot();
        const report = await runValidate(root, opts.answers);
        if (!report.ok) process.exitCode = 1;
        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        if (!report.checks.length) {
          console.log("No folder_map owners to validate.");
          return;
        }
        for (const c of report.checks)
          console.log(c.ok ? `ok ${c.source}: owners are registered personas.` : `x ${c.message}`);
      }),
    );
}
