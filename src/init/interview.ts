import { createInterface } from "node:readline";
import {
  DEFAULT_ISOLATION_MAX_WORKTREES,
  INIT_ANSWERS_SCHEMA_VERSION,
  InitAnswersSchema,
  InitLocaleSchema,
  type IsolationMode,
  IsolationModeSchema,
  PersonaSeedSchema,
  type PlatformId,
  WorkStyleSchema,
} from "@catenext/shared";
import { CONFIG_PATH, ConfigError, parseConfig } from "../core/config.js";
import { scrubText, scrubUrlCredentials } from "../core/scrubber.js";
import { checkBadge, createStyler, type Styler } from "../ui/index.js";
import { FRESH_INIT_ISOLATION_MODE } from "./config-file.js";
import { detectStack } from "./detect.js";
import { detectProject } from "./detect-project.js";
import {
  buildInterviewSetup,
  describeRepoSuggestions,
  type InterviewSetupResult,
  parsePlatformChoices,
  type RepoSuggestions,
  repoSuggestions,
} from "./interview-setup.js";
import { readRepoFile } from "./repo-files.js";
import type { PersonaSeedMode } from "./seed.js";

export {
  buildInterviewSetup,
  type InterviewSetupResult,
  parsePlatformChoices,
  type SetupOptionCard,
} from "./interview-setup.js";

const MAX_REPROMPTS = 5;

type InterviewOptions = {
  yes?: boolean;
  platforms?: PlatformId[];
  styler?: Styler;
  isTTY?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
};

function askLine(rl: ReturnType<typeof createInterface>, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(new ConfigError("Setup interview cancelled. Nothing written."));
    rl.once("close", onClose);
    try {
      rl.question(prompt, (answer) => {
        rl.off("close", onClose);
        resolve(answer.trim());
      });
    } catch {
      rl.off("close", onClose);
      onClose();
    }
  });
}

export function parsePersonaSeed(raw: string): PersonaSeedMode {
  const parsed = PersonaSeedSchema.safeParse(raw);
  return parsed.success ? parsed.data : "matched";
}

function renderStepOptions(
  step: number,
  cards: InterviewSetupResult,
  styler: Styler,
  writeLine: (line: string) => void,
): void {
  writeLine(`\n${styler.cyan(`[${step}/6]`)} ${styler.bold(cards.ask)}`);
  for (const card of cards.options) {
    const mark = card.recommended ? styler.green("*") : " ";
    writeLine(`  ${mark} ${card.id} — ${card.why}`);
  }
}

/** Preserve the old recommendations for --yes, --dry-run, JSON, and non-TTY calls. */
async function legacySetup(root: string, opts: InterviewOptions) {
  const stack = await detectStack(root);
  const platformCards = buildInterviewSetup(root, "platform", stack);
  const fresh = (await readRepoFile(root, CONFIG_PATH)) === null;
  const isolationMode: IsolationMode | undefined = fresh ? FRESH_INIT_ISOLATION_MODE : undefined;
  return {
    kind: "legacy" as const,
    platforms: opts.platforms?.length
      ? opts.platforms
      : (platformCards.recommended_ids as PlatformId[]),
    personaSeed: "matched" as const,
    locale: "follow_user",
    stack,
    isolationMode,
  };
}

const repoKeys = ["stack", "commands", "folder_map", "conventions", "docs_index"] as const;
const repoSchema = InitAnswersSchema.pick({
  stack: true,
  commands: true,
  folder_map: true,
  conventions: true,
  docs_index: true,
});

function isScrubbed(value: unknown): boolean {
  const text = JSON.stringify(value);
  return scrubText(text) === text && scrubUrlCredentials(text) === text;
}

function editRepoSuggestions(raw: string, current: RepoSuggestions): RepoSuggestions | undefined {
  if (raw === "use") return current;
  if (raw === "skip") return repoSuggestions();
  let patch: unknown;
  try {
    patch = JSON.parse(raw);
  } catch {
    return;
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
  if (Object.keys(patch).some((key) => !repoKeys.some((allowed) => allowed === key))) return;
  const parsed = repoSchema.safeParse({ ...current, ...patch });
  if (!parsed.success) return;
  return isScrubbed(parsed.data) ? parsed.data : undefined;
}

/** TTY intake emits InitAnswers v1 in memory. Only the separate apply gate can write setup. */
export async function runInitInterview(root: string, opts: InterviewOptions) {
  if (opts.yes || !(opts.isTTY ?? Boolean(process.stdin.isTTY))) return legacySetup(root, opts);

  const configText = await readRepoFile(root, CONFIG_PATH);
  let config: ReturnType<typeof parseConfig> | null;
  try {
    config = configText === null ? null : parseConfig(configText);
  } catch {
    throw new ConfigError("Unable to read setup configuration; check it locally. Nothing written.");
  }
  const current = config?.project_context;
  const detection = await detectProject(root);
  const suggestions = current
    ? Object.fromEntries(repoKeys.map((key) => [key, current[key]]))
    : repoSuggestions(detection);
  // Validate detections before displaying them. These are suggestions, not commands to run.
  const safeSuggestions = repoSchema.safeParse(suggestions);
  if (!safeSuggestions.success || !isScrubbed(safeSuggestions.data)) {
    throw new ConfigError("Invalid repo setup suggestions. Use --answers to configure manually.");
  }
  const repo = safeSuggestions.data;
  const styler = opts.styler ?? createStyler();
  const output = opts.output ?? process.stdout;
  const writeLine = (line: string) => output.write(`${line}\n`);
  const rl = createInterface({ input: opts.input ?? process.stdin, output });
  // A closed terminal or Ctrl-C cannot select a default or enter the apply step.
  rl.on("SIGINT", () => rl.close());

  async function ask<T>(
    question: string,
    fallback: string | undefined,
    parse: (raw: string) => T | undefined,
    invalid: string,
  ): Promise<T> {
    const hint = fallback === undefined ? "" : ` ${styler.dim(`[default: ${fallback}]`)}`;
    for (let attempt = 0; attempt < MAX_REPROMPTS; attempt++) {
      const answer = await askLine(rl, `${question}${hint}: `);
      const value = parse(answer || fallback || "");
      if (value !== undefined) return value;
      writeLine(`  ${checkBadge(false, styler)} ${invalid}`);
    }
    throw new ConfigError("Too many invalid setup answers. Nothing written.");
  }

  try {
    renderStepOptions(1, buildInterviewSetup(root, "locale"), styler, writeLine);
    const locale = await ask(
      "Locale code",
      "follow_user",
      (raw) => {
        const parsed = InitLocaleSchema.safeParse(raw);
        return parsed.success ? parsed.data : undefined;
      },
      "Enter follow_user or a language code such as en, id, or pt-BR.",
    );

    renderStepOptions(2, buildInterviewSetup(root, "work_style"), styler, writeLine);
    const work_style = await ask(
      "Work style",
      current?.work_style ?? "balanced",
      (raw) => {
        const parsed = WorkStyleSchema.safeParse(raw.toLowerCase());
        return parsed.success ? parsed.data : undefined;
      },
      "Choose lean, balanced, or thorough.",
    );

    const platformsCard = buildInterviewSetup(root, "platform");
    renderStepOptions(3, platformsCard, styler, writeLine);
    const recommended = opts.platforms?.length
      ? opts.platforms
      : (platformsCard.recommended_ids as PlatformId[]);
    const platforms = await ask(
      "Platforms (comma-separated or recommended)",
      recommended.join(","),
      (raw) => {
        try {
          const choices = parsePlatformChoices(raw, recommended).filter((id) => id !== "windsurf");
          return choices.length ? choices : undefined;
        } catch {
          return undefined;
        }
      },
      "Choose at least one supported platform from the list.",
    );

    renderStepOptions(4, buildInterviewSetup(root, "personas", repo.stack), styler, writeLine);
    const persona_seed = await ask(
      "Persona seed",
      current?.persona_seed ?? "matched",
      (raw) => {
        const normalized = raw.toLowerCase();
        if (normalized === "default") return "matched";
        const parsed = PersonaSeedSchema.safeParse(normalized);
        return parsed.success ? parsed.data : undefined;
      },
      "Choose matched, minimal, all, or none.",
    );

    writeLine(
      `\n${styler.cyan("[5/6]")} ${styler.bold("Review repo setup (suggestions only; no commands run).")}`,
    );
    for (const line of describeRepoSuggestions(repo, detection, Boolean(current))) writeLine(line);
    writeLine(
      "  Type use to accept, skip for empty facts and free commits, or enter one-line JSON to replace fields.",
    );
    writeLine(
      '  Example: {"commands":{"test":["go","test","./..."]},"conventions":{"commit":"free"}}. Never enter secrets.',
    );
    const selectedRepo = await ask(
      "Repo setup",
      undefined,
      (raw) => editRepoSuggestions(raw, repo),
      "Enter use, skip, or valid JSON using only stack, commands (argv arrays), folder_map, conventions, and docs_index. No secrets.",
    );

    let isolation = config?.isolation;
    if (config) {
      writeLine(`\n[6/6] Existing isolation unchanged (${isolation?.mode ?? "legacy task"}).`);
    } else {
      renderStepOptions(6, buildInterviewSetup(root, "isolation"), styler, writeLine);
      const mode = await ask(
        "Isolation mode",
        FRESH_INIT_ISOLATION_MODE,
        (raw) => {
          const parsed = IsolationModeSchema.safeParse(raw.toLowerCase());
          return parsed.success ? parsed.data : undefined;
        },
        "Choose epic or task.",
      );
      isolation = { mode, max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES };
    }

    const parsed = InitAnswersSchema.safeParse({
      schema_version: INIT_ANSWERS_SCHEMA_VERSION,
      locale,
      work_style,
      platforms,
      persona_seed,
      ...selectedRepo,
      ...(isolation ? { isolation } : {}),
      confirmed: true,
    });
    if (!parsed.success || !isScrubbed(parsed.data)) {
      throw new ConfigError("Invalid setup answers. Nothing written.");
    }
    return { kind: "versioned" as const, answers: parsed.data };
  } finally {
    rl.close();
  }
}
