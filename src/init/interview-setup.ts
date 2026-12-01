import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PLATFORMS,
  type InitAnswers,
  type PlatformId,
  PlatformIdSchema,
  SUPPORTED_PLATFORMS,
} from "@catenext/shared";
import { FRESH_INIT_ISOLATION_MODE } from "./config-file.js";
import type { ProjectDetection } from "./detect-project.js";
import { recommendPersonaAliases } from "./seed.js";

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
  step: "platform" | "personas" | "locale" | "isolation" | "work_style" = "platform",
  stack: string[] = [],
): InterviewSetupResult {
  if (step === "work_style") {
    return {
      step,
      locale_hint: "follow_user",
      recommended_ids: ["balanced"],
      ask: "How much detail should Catenext use?",
      options: [
        { id: "lean", label: "Lean", recommended: false, why: "Keep replies short." },
        { id: "balanced", label: "Balanced", recommended: true, why: "Use normal detail." },
        {
          id: "thorough",
          label: "Thorough",
          recommended: false,
          why: "Prefer more review and verification.",
        },
      ],
    };
  }

  if (step === "isolation") {
    return {
      step,
      locale_hint: "follow_user",
      options: [
        {
          id: "epic",
          label: "One managed worktree per epic",
          recommended: true,
          why: "Tasks in the same epic run sequentially and reuse the checkout and its dependencies.",
        },
        {
          id: "task",
          label: "Separate worktrees per task",
          recommended: false,
          why: "Allows parallel work within an epic, but each worktree may use extra disk space for dependencies.",
        },
      ],
      recommended_ids: [FRESH_INIT_ISOLATION_MODE],
      ask: "How should Catenext isolate work in this new project?",
    };
  }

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
  const options: SetupOptionCard[] = [...new Set([...detected, ...SUPPORTED_PLATFORMS])]
    .filter((id) => id !== "windsurf")
    .map((id) => ({
      id,
      label: id,
      recommended: recommended.includes(id),
      why: detected.includes(id)
        ? (PLATFORM_WHY[id] ?? "Detected in this checkout.")
        : recommended.includes(id)
          ? "Common default for this CLI."
          : "Optional platform.",
    }));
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

export type RepoSuggestions = Pick<
  InitAnswers,
  "stack" | "commands" | "folder_map" | "conventions" | "docs_index"
>;

export function repoSuggestions(detection?: ProjectDetection): RepoSuggestions {
  return {
    stack: detection?.stack ?? [],
    commands: detection?.commands ?? {},
    folder_map: detection?.folder_map.map(({ glob, persona }) => ({ glob, persona })) ?? [],
    conventions: { commit: detection?.commit_convention ?? "free" },
    docs_index: detection?.docs_index ?? [],
  };
}

/** Show the actual choices in a few lines, without loading scripts or document bodies. */
export function describeRepoSuggestions(
  setup: RepoSuggestions,
  detection: ProjectDetection,
  stored: boolean,
): string[] {
  return [
    `  Source: ${stored ? "existing repo context" : "bounded repo detection"}${detection.truncated ? " (scan incomplete)" : ""}`,
    `  Stack: ${setup.stack.length ? JSON.stringify(setup.stack) : "not detected"}`,
    `  Package manager detected: ${detection.package_manager ?? "none or ambiguous"}`,
    `  Commands (argv): ${JSON.stringify(setup.commands)}`,
    `  Folder map${stored ? "" : " (guessed)"}: ${JSON.stringify(setup.folder_map)}`,
    `  Conventions: ${JSON.stringify(setup.conventions)}${!stored && !detection.commit_convention ? " (commit convention not detected; free is the recommendation)" : ""}`,
    `  Docs index: ${JSON.stringify(setup.docs_index)}`,
  ];
}
