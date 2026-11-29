import { createInterface } from "node:readline";
import type { PlatformId } from "@catenext/shared";
import { checkBadge, createStyler, type Styler } from "../ui/index.js";
import { detectStack } from "./detect.js";
import {
  buildInterviewSetup,
  type InterviewSetupResult,
  parsePlatformChoices,
} from "./interview-setup.js";
import type { PersonaSeedMode } from "./seed.js";

export {
  buildInterviewSetup,
  type InterviewSetupResult,
  parsePlatformChoices,
  type SetupOptionCard,
} from "./interview-setup.js";

const VALID_PERSONA_SEEDS = new Set(["default", "matched", "minimal", "all", "none"]);
const VALID_LOCALES = new Set(["follow_user", "en", "id"]);
const MAX_REPROMPTS = 5;

async function askLine(
  rl: ReturnType<typeof createInterface>,
  prompt: string,
  fallback: string,
): Promise<{ value: string; closed: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      resolve({ value: fallback, closed: true });
    };
    rl.once("close", onClose);
    try {
      rl.question(prompt, (answer) => {
        rl.off("close", onClose);
        if (settled) return;
        settled = true;
        resolve({ value: answer.trim() || fallback, closed: false });
      });
    } catch {
      rl.off("close", onClose);
      if (!settled) {
        settled = true;
        resolve({ value: fallback, closed: true });
      }
    }
  });
}

async function askValidated<T>(opts: {
  rl: ReturnType<typeof createInterface>;
  question: string;
  fallback: string;
  styler: Styler;
  writeLine: (line: string) => void;
  validate: (raw: string) => T;
}): Promise<T> {
  const prompt = `${opts.question} ${opts.styler.dim(`[default: ${opts.fallback}]`)}: `;
  for (let attempt = 0; attempt < MAX_REPROMPTS; attempt++) {
    const { value, closed } = await askLine(opts.rl, prompt, opts.fallback);
    try {
      return opts.validate(value);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (closed) {
        opts.writeLine(
          `  ${checkBadge("warn", opts.styler)} ${msg}. Using default: ${opts.fallback}`,
        );
        return opts.validate(opts.fallback);
      }
      opts.writeLine(
        `  ${checkBadge(false, opts.styler)} ${msg}. Try again or press Enter for default.`,
      );
    }
  }
  opts.writeLine(
    `  ${checkBadge("warn", opts.styler)} Too many invalid attempts; using default: ${opts.fallback}`,
  );
  return opts.validate(opts.fallback);
}

export type InterviewAnswers = {
  platforms: PlatformId[];
  personaSeed: PersonaSeedMode;
  locale: string;
  stack: string[];
};

export function parsePersonaSeed(raw: string): PersonaSeedMode {
  if (raw === "default") return "matched";
  if (raw === "all") return "all";
  if (raw === "minimal" || raw === "none" || raw === "matched") return raw;
  return "matched";
}

function renderStepOptions(
  stepNumber: number,
  totalSteps: number,
  cards: InterviewSetupResult,
  styler: Styler,
  writeLine: (line: string) => void,
): void {
  writeLine("");
  writeLine(`${styler.cyan(`[${stepNumber}/${totalSteps}]`)} ${styler.bold(cards.ask)}`);
  for (const card of cards.options) {
    const mark = card.recommended ? styler.green("*") : " ";
    const tag = card.recommended ? styler.dim(" (recommended)") : "";
    writeLine(`  ${mark} ${styler.bold(card.id)}${tag} — ${card.why}`);
  }
}

/** Interactive (TTY) or default (--yes / non-TTY) setup interview. */
export async function runInitInterview(
  root: string,
  opts: {
    yes?: boolean;
    platforms?: PlatformId[];
    styler?: Styler;
    isTTY?: boolean;
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  },
): Promise<InterviewAnswers> {
  const stack = await detectStack(root);
  const platformCards = buildInterviewSetup(root, "platform", stack);
  const defaultPlatforms = opts.platforms?.length
    ? opts.platforms
    : (platformCards.recommended_ids as PlatformId[]);
  let platforms = defaultPlatforms;
  let personaSeed: PersonaSeedMode = "matched";
  let locale = "follow_user";

  const isTTY = opts.isTTY ?? Boolean(process.stdin.isTTY);
  if (!opts.yes && isTTY) {
    const styler = opts.styler ?? createStyler();
    const input = opts.input ?? process.stdin;
    const output = opts.output ?? process.stdout;
    const writeLine = (line: string) => {
      if (opts.output) {
        output.write(`${line}\n`);
      } else {
        console.log(line);
      }
    };
    const rl = createInterface({ input, output });
    try {
      renderStepOptions(1, 3, platformCards, styler, writeLine);
      platforms = await askValidated({
        rl,
        question: "Platforms (comma-separated, or 'recommended')",
        fallback: defaultPlatforms.join(","),
        styler,
        writeLine,
        validate: (raw) => {
          const parsed = parsePlatformChoices(raw, defaultPlatforms);
          if (parsed.length === 0) {
            throw new Error("Select at least one supported platform");
          }
          return parsed;
        },
      });

      const personaCards = buildInterviewSetup(root, "personas", stack);
      renderStepOptions(2, 3, personaCards, styler, writeLine);
      personaSeed = await askValidated({
        rl,
        question: "Persona seed",
        fallback: "matched",
        styler,
        writeLine,
        validate: (raw) => {
          const normalized = raw.trim().toLowerCase();
          if (!VALID_PERSONA_SEEDS.has(normalized)) {
            throw new Error(
              `Unsupported persona seed "${raw}". Choose one of: matched, minimal, all, none`,
            );
          }
          return parsePersonaSeed(normalized);
        },
      });

      const localeCards = buildInterviewSetup(root, "locale", stack);
      renderStepOptions(3, 3, localeCards, styler, writeLine);
      locale = await askValidated({
        rl,
        question: "Locale",
        fallback: "follow_user",
        styler,
        writeLine,
        validate: (raw) => {
          const normalized = raw.trim();
          if (!VALID_LOCALES.has(normalized)) {
            throw new Error(`Unsupported locale "${raw}". Choose one of: follow_user, en, id`);
          }
          return normalized;
        },
      });
    } finally {
      rl.close();
    }
  }

  return { platforms, personaSeed, locale, stack };
}
