import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  DEFAULT_PLATFORMS,
  type PlatformId,
  PlatformIdSchema,
  SUPPORTED_PLATFORMS,
} from "@catenext/shared";
import { detectStack } from "./init/detect.js";
import { type PersonaSeedMode, recommendPersonaAliases } from "./seed.js";
import { checkBadge, createStyler, type Styler } from "./ui/index.js";

export type SetupOptionCard = {
  id: string;
  label: string;
  recommended: boolean;
  why: string;
};

export type InterviewSetupResult = {
  step: string;
  locale_hint: string;
  options: SetupOptionCard[];
  recommended_ids: string[];
  ask: string;
};

const PLATFORM_WHY: Partial<Record<PlatformId, string>> = {
  cursor: "Detected Cursor project files.",
  "claude-code": "Detected Claude Code MCP config.",
  codex: "Detected Codex config.",
  antigravity: "Detected Antigravity agents config.",
  opencode: "Detected OpenCode config.",
  vscode: "Detected VS Code MCP config.",
  windsurf: "Windsurf MCP is unsupported in this CLI.",
};

function detectPlatformHints(root: string): PlatformId[] {
  const hits: PlatformId[] = [];
  const checks: Array<[PlatformId, string]> = [
    ["cursor", ".cursor"],
    ["claude-code", ".mcp.json"],
    ["codex", ".codex"],
    ["antigravity", ".agents"],
    ["opencode", ".opencode"],
    ["vscode", ".vscode"],
  ];
  for (const [id, rel] of checks) {
    if (existsSync(join(root, rel))) hits.push(id);
  }
  return hits;
}

/** Compact option cards for orchestrator / CLI interview. Never essays. */
export function buildInterviewSetup(
  root: string,
  step: "platform" | "personas" | "locale" = "platform",
  stack: string[] = [],
): InterviewSetupResult {
  if (step === "locale") {
    return {
      step,
      locale_hint: "follow_user",
      options: [
        {
          id: "follow_user",
          label: "Mirror the user's language",
          recommended: true,
          why: "Orchestrator Q&A should match the user; agent files stay English.",
        },
        {
          id: "en",
          label: "English Q&A",
          recommended: false,
          why: "Force English for both Q&A and agents.",
        },
        {
          id: "id",
          label: "Indonesian Q&A",
          recommended: false,
          why: "Force Indonesian Q&A; agents remain English.",
        },
      ],
      recommended_ids: ["follow_user"],
      ask: "Which language should the orchestrator use when asking you questions?",
    };
  }

  if (step === "personas") {
    const matched = recommendPersonaAliases(stack);
    const stackHint = stack.length ? stack.join(", ") : "unknown";
    return {
      step,
      locale_hint: "follow_user",
      options: [
        {
          id: "matched",
          label: `Seed for this repo: ${matched.join(", ")}`,
          recommended: true,
          why: `Matched to stack [${stackHint}]. Add more later with persona set / sync.`,
        },
        {
          id: "minimal",
          label: "Seed be, fe, reviewer only",
          recommended: false,
          why: "Fixed small starter set; ignore stack match.",
        },
        {
          id: "all",
          label: "Seed be, fe, tester, android, security, reviewer, scribe",
          recommended: false,
          why: "Full catalog; use when you want every role stubbed up front.",
        },
        {
          id: "none",
          label: "Skip persona seed",
          recommended: false,
          why: "You will create personas manually.",
        },
      ],
      recommended_ids: ["matched"],
      ask: "Which persona seed should this project use?",
    };
  }

  const detected = detectPlatformHints(root);
  const recommended = detected.length
    ? detected.filter((id) => id !== "windsurf")
    : [...DEFAULT_PLATFORMS];
  const options: SetupOptionCard[] = SUPPORTED_PLATFORMS.filter((id) => id !== "windsurf").map(
    (id) => ({
      id,
      label: id,
      recommended: recommended.includes(id),
      why: detected.includes(id)
        ? (PLATFORM_WHY[id] ?? "Detected in this checkout.")
        : recommended.includes(id)
          ? "Common default for this CLI."
          : "Optional platform.",
    }),
  );
  return {
    step: "platform",
    locale_hint: "follow_user",
    options,
    recommended_ids: recommended,
    ask: "Which IDE/CLI platforms should Catenext install MCP for?",
  };
}

export function parsePlatformChoices(
  raw: string,
  recommended: readonly PlatformId[] = [...DEFAULT_PLATFORMS],
): PlatformId[] {
  const parts = raw
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 1 && (parts[0] === "recommended" || parts[0] === "default")) {
    return [...recommended];
  }
  const out: PlatformId[] = [];
  for (const part of parts) {
    const parsed = PlatformIdSchema.safeParse(part);
    if (!parsed.success) throw new Error(`Unsupported platform: ${part}`);
    if (parsed.data !== "windsurf") out.push(parsed.data);
  }
  return [...new Set(out)];
}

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
