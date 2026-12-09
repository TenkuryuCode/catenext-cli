import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type ApprovalMode,
  type CatenextConfig,
  DEFAULT_ISOLATION_MAX_WORKTREES,
  DEFAULT_PLATFORMS,
  type InitAnswers,
  type McpCompactMode,
  type McpProfile,
  type McpRootStrategy,
  type PlatformId,
  PlatformIdSchema,
  type ProjectLayout,
  ProjectLayoutSchema,
  SUPPORTED_PLATFORMS,
} from "@catenext/shared";
import { z } from "zod";
import {
  type AntigravityGlobalAgentsInput,
  type DiscoveredAntigravityGlobalAgent,
  discoverAntigravityGlobalAgentsSync,
} from "../platforms/antigravity/global-discovery.js";
import {
  ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR,
  ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR,
} from "../platforms/antigravity/paths.js";
import {
  type ClaudeGlobalAgentRecommendation,
  type ClaudeGlobalDiscoveryResult,
  discoverClaudeGlobalConfigSync,
  recommendClaudeGlobalAgents,
} from "../platforms/claude-code/global-discovery.js";
import { CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR } from "../platforms/claude-code/paths.js";
import {
  discoverOpenCodeGlobalConfigSync,
  type OpenCodeGlobalAgentRecommendation,
  type OpenCodeGlobalDiscoveryResult,
  recommendOpenCodeGlobalAgents,
} from "../platforms/opencode/global-discovery.js";
import { OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY } from "../platforms/opencode/paths.js";
import { type WriteAdrDocumentResult, writeAdrDocument } from "../service/docs.js";
import type { WorkflowContext } from "../service/types.js";
import { MONOREPO_WORKSPACE_TOOLS } from "../workspace/layout.js";
import {
  DEFAULT_PROJECT_REQUIREMENTS,
  type ProjectRequirements,
  ProjectRequirementsSchema,
  type ProjectTarget,
  ProjectTargetSchema,
} from "./answers.js";
import { FRESH_INIT_ISOLATION_MODE } from "./config-file.js";
import { type ProjectDetection, safeHint } from "./detect-project.js";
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
  hint?: string;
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

export type AntigravityGlobalChoice = {
  agents: boolean;
  skills: boolean;
};

export type BuildInterviewSetupOptions = {
  /** Pre-discovered Antigravity/Gemini global agents (avoids reading `$HOME` in unit tests). */
  antigravityGlobalAgents?: AntigravityGlobalAgentsInput;
  /** Injectable home directory for Antigravity/Gemini global agent discovery. */
  antigravityHomeDir?: string;
  /** Pre-discovered Claude Code global config/agents (avoids reading `$HOME` in unit tests). */
  claudeGlobal?: ClaudeGlobalDiscoveryResult;
  /** Injectable home directory for Claude Code global config/agents discovery. */
  claudeHomeDir?: string;
  /** Pre-discovered OpenCode global config/agents (avoids reading `$HOME` in unit tests). */
  opencodeGlobal?: OpenCodeGlobalDiscoveryResult;
  /** Injectable home directory for OpenCode global config/agents discovery. */
  opencodeHomeDir?: string;
  /** Shared injectable home directory fallback for global discovery (never reads real `$HOME`). */
  homeDir?: string;
};

export type GlobalAgentStrategyChoice = "use_existing" | "create_new";

function resolveInterviewGlobalAgents(
  opts?: BuildInterviewSetupOptions,
): readonly DiscoveredAntigravityGlobalAgent[] {
  if (opts?.antigravityGlobalAgents !== undefined) {
    return "agents" in opts.antigravityGlobalAgents
      ? opts.antigravityGlobalAgents.agents
      : opts.antigravityGlobalAgents;
  }
  const home = opts?.antigravityHomeDir ?? opts?.homeDir;
  if (home !== undefined) {
    return discoverAntigravityGlobalAgentsSync(home).agents;
  }
  return [];
}

function resolveInterviewClaudeGlobal(
  opts?: BuildInterviewSetupOptions,
): ClaudeGlobalDiscoveryResult | undefined {
  if (opts?.claudeGlobal !== undefined) return opts.claudeGlobal;
  const home = opts?.claudeHomeDir ?? opts?.homeDir;
  if (home !== undefined) return discoverClaudeGlobalConfigSync(home);
  return undefined;
}

function resolveInterviewOpenCodeGlobal(
  opts?: BuildInterviewSetupOptions,
): OpenCodeGlobalDiscoveryResult | undefined {
  if (opts?.opencodeGlobal !== undefined) return opts.opencodeGlobal;
  const home = opts?.opencodeHomeDir ?? opts?.homeDir;
  if (home !== undefined) return discoverOpenCodeGlobalConfigSync(home);
  return undefined;
}

function resolveClaudeRecommendation(
  discovered: ClaudeGlobalDiscoveryResult | undefined,
): ClaudeGlobalAgentRecommendation {
  if (discovered) return recommendClaudeGlobalAgents(discovered);
  return {
    action: "create_new",
    reason: `No global Claude Code agents found in ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}. Recommended: create new agents.`,
    discoveredCount: 0,
    agents: [],
    hasGlobalConfig: false,
  };
}

function resolveOpenCodeRecommendation(
  discovered: OpenCodeGlobalDiscoveryResult | undefined,
): OpenCodeGlobalAgentRecommendation {
  if (discovered) return recommendOpenCodeGlobalAgents(discovered);
  return {
    action: "create_new",
    reason: `No global OpenCode agents found in ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}. Recommended: create new agents.`,
    discoveredCount: 0,
    agents: [],
    hasGlobalConfig: false,
  };
}

/** Recommendation card for Claude Code global agents (`use_existing` vs `create_new`). */
export function buildClaudeGlobalSetup(opts?: BuildInterviewSetupOptions): InterviewSetupResult {
  const rec = resolveClaudeRecommendation(resolveInterviewClaudeGlobal(opts));
  const aliases = rec.agents.map((a) => a.alias).join(", ");
  const hasExisting = rec.action === "use_existing";
  const modelNote = rec.defaultModel ? ` (default model: ${rec.defaultModel})` : "";
  return {
    step: "claude_global",
    locale_hint: "follow_user",
    recommended_ids: [rec.action],
    ask: hasExisting
      ? `Claude Code: ditemukan ${rec.discoveredCount} agent global (${aliases}) di ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}${modelNote}. Gunakan agents global yang sudah ada atau buat baru?`
      : `Claude Code: belum ada agent global di ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}${modelNote}. Buat baru atau gunakan konfigurasi global yang ada?`,
    hint: rec.reason,
    options: [
      {
        id: "use_existing",
        label: "Gunakan agents global yang sudah ada",
        recommended: hasExisting,
        why: hasExisting
          ? `Terdeteksi ${rec.discoveredCount} agent global (${aliases}) di ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}; model/konfigurasi global dipakai sebagai default.`
          : `Belum ada agent global di ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}.`,
      },
      {
        id: "create_new",
        label: "Buat baru",
        recommended: !hasExisting,
        why: hasExisting
          ? "Buat stub agents baru di workspace .claude/agents/ (tetap bisa override per repo)."
          : "Belum ada agent global; buat stub agents baru di workspace .claude/agents/.",
      },
    ],
  };
}

/** Recommendation card for OpenCode global agents (`use_existing` vs `create_new`). */
export function buildOpenCodeGlobalSetup(opts?: BuildInterviewSetupOptions): InterviewSetupResult {
  const rec = resolveOpenCodeRecommendation(resolveInterviewOpenCodeGlobal(opts));
  const aliases = rec.agents.map((a) => a.alias).join(", ");
  const dirs = [...new Set(rec.agents.map((a) => a.sourceDisplayDir))].join(", ");
  const location = dirs || OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY;
  const hasExisting = rec.action === "use_existing";
  const modelNote = rec.defaultModel ? ` (default model: ${rec.defaultModel})` : "";
  return {
    step: "opencode_global",
    locale_hint: "follow_user",
    recommended_ids: [rec.action],
    ask: hasExisting
      ? `OpenCode: ditemukan ${rec.discoveredCount} agent global (${aliases}) di ${location}${modelNote}. Gunakan agents global yang sudah ada atau buat baru?`
      : `OpenCode: belum ada agent global di ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}${modelNote}. Buat baru atau gunakan konfigurasi global yang ada?`,
    hint: rec.reason,
    options: [
      {
        id: "use_existing",
        label: "Gunakan agents global yang sudah ada",
        recommended: hasExisting,
        why: hasExisting
          ? `Terdeteksi ${rec.discoveredCount} agent global (${aliases}) di ${location}; model/konfigurasi global dipakai sebagai default.`
          : `Belum ada agent global di ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}.`,
      },
      {
        id: "create_new",
        label: "Buat baru",
        recommended: !hasExisting,
        why: hasExisting
          ? "Buat stub agents baru di workspace .opencode/agents/ (tetap bisa override per repo)."
          : "Belum ada agent global; buat stub agents baru di workspace .opencode/agents/.",
      },
    ],
  };
}

export function parseGlobalAgentStrategyChoice(raw: string): GlobalAgentStrategyChoice | undefined {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "use_existing" ||
    normalized === "existing" ||
    normalized === "reuse" ||
    normalized === "gunakan" ||
    normalized === "1"
  ) {
    return "use_existing";
  }
  if (
    normalized === "create_new" ||
    normalized === "new" ||
    normalized === "create" ||
    normalized === "baru" ||
    normalized === "buat" ||
    normalized === "2"
  ) {
    return "create_new";
  }
  return undefined;
}

/** Optional opt-in setup card for Antigravity global agents & skills (~/.gemini/config/). */
export function buildAntigravityGlobalSetup(
  opts?: BuildInterviewSetupOptions,
): InterviewSetupResult {
  const globalAgents = resolveInterviewGlobalAgents(opts);
  const discoveredNote = globalAgents.length
    ? ` Detected global agents (${globalAgents.map((a) => a.alias).join(", ")}) in ${[...new Set(globalAgents.map((a) => a.sourceDisplayDir))].join(", ")}: their config/models will be used by default unless overridden in workspace .agents/agents/.`
    : "";
  return {
    step: "antigravity_global",
    locale_hint: "follow_user",
    recommended_ids: ["none"],
    ask: `Optional (Antigravity): also install Catenext global agents (${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR}) or skills (${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR})? Workspace .agents/agents/ is always kept as per-repo override.`,
    hint: `Opt-in only: run \`catenext init --platform antigravity --global\` (or \`--global-agents\` / \`--global-skills\`), preview first with \`--dry-run\`.${discoveredNote}`,
    options: [
      {
        id: "none",
        label: "Workspace only (.agents/agents/)",
        recommended: true,
        why: "Default safe mode; keep all generated files inside this repo.",
      },
      {
        id: "agents",
        label: `Global agents (${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR}) + workspace override`,
        recommended: false,
        why: "Install project-agnostic global agent stubs; workspace .agents/agents/ still overrides per repo.",
      },
      {
        id: "skills",
        label: `Global skills (${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR}) + workspace override`,
        recommended: false,
        why: "Install native Antigravity SKILL.md defaults globally; workspace .agents/agents/ stays generated.",
      },
      {
        id: "both",
        label: `Global agents & skills (${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR} + ${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR})`,
        recommended: false,
        why: "Opt-in full global setup with Catenext safety markers; workspace .agents/agents/ stays generated.",
      },
    ],
  };
}

export function parseAntigravityGlobalChoice(raw: string): AntigravityGlobalChoice | undefined {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "none" ||
    normalized === "no" ||
    normalized === "skip" ||
    normalized === "tidak"
  ) {
    return { agents: false, skills: false };
  }
  if (normalized === "agents" || normalized === "global-agents") {
    return { agents: true, skills: false };
  }
  if (normalized === "skills" || normalized === "global-skills") {
    return { agents: false, skills: true };
  }
  if (
    normalized === "both" ||
    normalized === "all" ||
    normalized === "global" ||
    normalized === "keduanya"
  ) {
    return { agents: true, skills: true };
  }
  return undefined;
}

export const WORKFLOW_PRESETS = ["solo", "team", "strict"] as const;
export type WorkflowPresetId = (typeof WORKFLOW_PRESETS)[number];
export const WorkflowPresetSchema = z.enum(WORKFLOW_PRESETS);

export type WorkflowPresetDefinition = {
  id: WorkflowPresetId;
  label: string;
  description: string;
  recommended: boolean;
  isolation: NonNullable<CatenextConfig["isolation"]>;
  mcp: {
    profile: McpProfile;
    root_strategy: McpRootStrategy;
    compact: McpCompactMode;
  };
  persona_seed: InitAnswers["persona_seed"];
  work_style: InitAnswers["work_style"];
  approval: {
    mode: ApprovalMode;
  };
};

export const WORKFLOW_PRESET_MAP: Record<WorkflowPresetId, WorkflowPresetDefinition> = {
  solo: {
    id: "solo",
    label: "Solo / Beginner",
    description:
      "Alur cepat untuk developer solo/pemula: kerja langsung di checkout (inplace), daftar tool MCP ringkas (minimal), dan persona starter minimal.",
    recommended: true,
    isolation: {
      mode: "inplace",
      max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES,
      max_parallel: 1,
      epic_branch: true,
    },
    mcp: {
      profile: "minimal",
      root_strategy: "auto",
      compact: "auto",
    },
    persona_seed: "minimal",
    work_style: "lean",
    approval: { mode: "terminal" },
  },
  team: {
    id: "team",
    label: "Team / Balanced",
    description:
      "Seimbang untuk tim kecil/menengah: 1 managed worktree per epic, profil MCP standard, dan persona disesuaikan dengan stack repo.",
    recommended: false,
    isolation: {
      mode: "epic",
      max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES,
      max_parallel: 2,
      epic_branch: true,
    },
    mcp: {
      profile: "standard",
      root_strategy: "auto",
      compact: "auto",
    },
    persona_seed: "matched",
    work_style: "balanced",
    approval: { mode: "terminal" },
  },
  strict: {
    id: "strict",
    label: "Strict",
    description:
      "Tata kelola ketat & paralel penuh: worktree terpisah per task, profil MCP full (root fixed), semua persona, dan verifikasi menyeluruh.",
    recommended: false,
    isolation: {
      mode: "task",
      max_worktrees: DEFAULT_ISOLATION_MAX_WORKTREES,
      max_parallel: 2,
      epic_branch: true,
    },
    mcp: {
      profile: "full",
      root_strategy: "fixed",
      compact: "off",
    },
    persona_seed: "all",
    work_style: "thorough",
    approval: { mode: "terminal" },
  },
};

export function resolveWorkflowPreset(id: WorkflowPresetId): WorkflowPresetDefinition {
  return WORKFLOW_PRESET_MAP[id];
}

export function parseWorkflowPreset(raw: string): WorkflowPresetId | undefined {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "solo" ||
    normalized === "beginner" ||
    normalized === "solo/beginner" ||
    normalized === "solo-beginner" ||
    normalized === "1"
  ) {
    return "solo";
  }
  if (
    normalized === "team" ||
    normalized === "balanced" ||
    normalized === "team/balanced" ||
    normalized === "team-balanced" ||
    normalized === "2"
  ) {
    return "team";
  }
  if (normalized === "strict" || normalized === "thorough" || normalized === "3") {
    return "strict";
  }
  return undefined;
}

/** Compact option card for beginner-friendly workflow presets (`solo`, `team`, `strict`). */
export function buildWorkflowPresetSetup(): InterviewSetupResult {
  const presets = WORKFLOW_PRESETS.map((id) => WORKFLOW_PRESET_MAP[id]);
  return {
    step: "preset",
    locale_hint: "follow_user",
    recommended_ids: ["solo"],
    ask: "Pilih preset alur kerja Catenext (solo / team / strict):",
    hint: "Preset memetakan isolation, mcp.profile, dan persona_seed sekaligus; semua nilai tetap bisa diubah nanti di .catenext/config.yaml atau tab Pengaturan di `catenext ui`.",
    options: presets.map((p) => ({
      id: p.id,
      label: `${p.label} (isolation=${p.isolation.mode}, mcp.profile=${p.mcp.profile}, persona_seed=${p.persona_seed})`,
      recommended: p.recommended,
      why: p.description,
    })),
  };
}

/** Build a ready-to-paste First Task Prompt for AI IDE/CLI chat after setup completes. */
export function buildFirstTaskPrompt(opts: {
  repoName?: string;
  preset?: WorkflowPresetId;
  idea?: string;
}): string {
  const repoLabel = opts.repoName ? ` repo "${opts.repoName}"` : " repo ini";
  const presetNote = opts.preset
    ? ` (preset ${WORKFLOW_PRESET_MAP[opts.preset].label}: isolation=${WORKFLOW_PRESET_MAP[opts.preset].isolation.mode}, mcp.profile=${WORKFLOW_PRESET_MAP[opts.preset].mcp.profile})`
    : "";
  const goalText = opts.idea?.trim() || "[jelaskan fitur atau perbaikan pertama Anda di sini]";
  return [
    `Baca CATENEXT.md dan AGENTS.md, lalu panggil session_brief untuk memuat konteks${repoLabel}${presetNote}.`,
    `Bantu saya menyusun epic & task DRAFT pertama untuk: ${goalText}.`,
    `Tampilkan kartu APPROVAL NEEDED (1/2/3) dan tunggu persetujuan eksplisit saya sebelum mengubah task dari DRAFT ke TODO.`,
  ].join("\n");
}

/** Compact option cards for orchestrator / CLI interview. Never essays. */
export function buildInterviewSetup(
  root: string,
  step:
    | "platform"
    | "personas"
    | "locale"
    | "isolation"
    | "work_style"
    | "preset"
    | "antigravity_global"
    | "claude_global"
    | "opencode_global" = "platform",
  stack: string[] = [],
  opts?: BuildInterviewSetupOptions,
): InterviewSetupResult {
  const globalAgents = resolveInterviewGlobalAgents(opts);
  const claudeGlobal = resolveInterviewClaudeGlobal(opts);
  const opencodeGlobal = resolveInterviewOpenCodeGlobal(opts);
  if (step === "preset") {
    return buildWorkflowPresetSetup();
  }
  if (step === "antigravity_global") {
    return buildAntigravityGlobalSetup(opts);
  }
  if (step === "claude_global") {
    return buildClaudeGlobalSetup(opts);
  }
  if (step === "opencode_global") {
    return buildOpenCodeGlobalSetup(opts);
  }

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
    const globalNonOrch = globalAgents.filter((a) => !a.isOrchestrator);
    const personaHints: string[] = [];
    if (globalNonOrch.length) {
      personaHints.push(
        `Antigravity/Gemini global agents detected: ${globalNonOrch.map((a) => a.alias).join(", ")}. Their config/models will be inherited by default; workspace .agents/agents/ overrides per repo.`,
      );
    }
    if (claudeGlobal) {
      const rec = recommendClaudeGlobalAgents(claudeGlobal);
      if (rec.discoveredCount > 0) {
        personaHints.push(
          `Claude Code global agents detected (${rec.agents.map((a) => a.alias).join(", ")}): recommended \`${rec.action}\` (use existing global agents).`,
        );
      } else {
        personaHints.push(
          `Claude Code global agents: none found in ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}; recommended \`${rec.action}\` (create new).`,
        );
      }
    }
    if (opencodeGlobal) {
      const rec = recommendOpenCodeGlobalAgents(opencodeGlobal);
      if (rec.discoveredCount > 0) {
        personaHints.push(
          `OpenCode global agents detected (${rec.agents.map((a) => a.alias).join(", ")}): recommended \`${rec.action}\` (use existing global agents).`,
        );
      } else {
        personaHints.push(
          `OpenCode global agents: none found in ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}; recommended \`${rec.action}\` (create new).`,
        );
      }
    }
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
      ...(personaHints.length ? { hint: personaHints.join(" ") } : {}),
    };
  }

  const detected = detectPlatformHints(root);
  const detectedViaGlobal = globalAgents.length > 0 && !detected.includes("antigravity");
  if (detectedViaGlobal) detected.push("antigravity");
  const detectedViaClaudeGlobal =
    Boolean(claudeGlobal?.hasGlobalConfig) && !detected.includes("claude-code");
  if (detectedViaClaudeGlobal) detected.push("claude-code");
  const detectedViaOpenCodeGlobal =
    Boolean(opencodeGlobal?.hasGlobalConfig) && !detected.includes("opencode");
  if (detectedViaOpenCodeGlobal) detected.push("opencode");
  const recommended = detected.length
    ? detected.filter((id) => id !== "windsurf")
    : [...DEFAULT_PLATFORMS];
  const claudeRec = claudeGlobal ? recommendClaudeGlobalAgents(claudeGlobal) : undefined;
  const opencodeRec = opencodeGlobal ? recommendOpenCodeGlobalAgents(opencodeGlobal) : undefined;
  const options: SetupOptionCard[] = [...new Set([...detected, ...SUPPORTED_PLATFORMS])]
    .filter((id) => id !== "windsurf")
    .map((id) => ({
      id,
      label: id,
      recommended: recommended.includes(id),
      why:
        id === "antigravity" && detectedViaGlobal
          ? `Detected global Antigravity/Gemini agents (${globalAgents.map((a) => a.alias).join(", ")}).`
          : id === "claude-code" && detectedViaClaudeGlobal && claudeRec
            ? claudeRec.discoveredCount > 0
              ? `Detected global Claude Code agents (${claudeRec.agents.map((a) => a.alias).join(", ")}) — recommended: use_existing.`
              : `Detected global Claude Code settings (${claudeGlobal?.settingsDisplayPath ?? "~/.claude/settings.json"}) — recommended: create_new.`
            : id === "opencode" && detectedViaOpenCodeGlobal && opencodeRec
              ? opencodeRec.discoveredCount > 0
                ? `Detected global OpenCode agents (${opencodeRec.agents.map((a) => a.alias).join(", ")}) — recommended: use_existing.`
                : `Detected global OpenCode config (${opencodeGlobal?.activeConfigDisplayPath ?? OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}) — recommended: create_new.`
              : detected.includes(id)
                ? (PLATFORM_WHY[id] ?? "Detected in this checkout.")
                : recommended.includes(id)
                  ? "Common default for this CLI."
                  : "Optional platform.",
    }));
  const platformHints: string[] = [];
  if (detected.includes("antigravity")) {
    const globalDetectedHint = globalAgents.length
      ? ` Global user agents found (${globalAgents.map((a) => a.alias).join(", ")}) in ${[...new Set(globalAgents.map((a) => a.sourceDisplayDir))].join(", ")} will be used as defaults.`
      : "";
    platformHints.push(
      `Antigravity detected: workspace .agents/agents/ is always generated.${globalDetectedHint} Optional opt-in global setup (${ANTIGRAVITY_GLOBAL_AGENTS_DISPLAY_DIR} & ${ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR}) is available via --global, --global-agents, or --global-skills (supports --dry-run).`,
    );
  }
  if (claudeRec && (detected.includes("claude-code") || claudeRec.discoveredCount > 0)) {
    platformHints.push(
      claudeRec.discoveredCount > 0
        ? `Claude Code global agents (${claudeRec.agents.map((a) => a.alias).join(", ")}) in ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}: recommended \`use_existing\` (or \`create_new\` for fresh workspace stubs).`
        : `Claude Code: no global agents in ${CLAUDE_GLOBAL_AGENTS_DISPLAY_DIR}; recommended \`create_new\`.`,
    );
  }
  if (opencodeRec && (detected.includes("opencode") || opencodeRec.discoveredCount > 0)) {
    const ocDirs = [...new Set(opencodeRec.agents.map((a) => a.sourceDisplayDir))].join(", ");
    platformHints.push(
      opencodeRec.discoveredCount > 0
        ? `OpenCode global agents (${opencodeRec.agents.map((a) => a.alias).join(", ")}) in ${ocDirs}: recommended \`use_existing\` (or \`create_new\` for fresh workspace stubs).`
        : `OpenCode: no global agents in ${OPENCODE_GLOBAL_CONFIG_DIR_DISPLAY}; recommended \`create_new\`.`,
    );
  }
  return {
    step: "platform",
    locale_hint: "follow_user",
    options,
    recommended_ids: recommended,
    ask: "Which IDE/CLI platforms should Catenext install MCP for?",
    ...(platformHints.length ? { hint: platformHints.join(" ") } : {}),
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

export type ProjectRequirementsStep = "target" | "experience" | "team_size" | "needs" | "deploy";

const REQUIREMENTS_CARDS: Record<ProjectRequirementsStep, InterviewSetupResult> = {
  target: {
    step: "target",
    locale_hint: "follow_user",
    recommended_ids: [...DEFAULT_PROJECT_REQUIREMENTS.targets],
    ask: "Target utama proyek baru ini apa? (boleh pisahkan dengan koma)",
    options: [
      { id: "web", label: "Web app", recommended: true, why: "Aplikasi web (SPA/SSR/fullstack)." },
      {
        id: "api",
        label: "API / Backend",
        recommended: false,
        why: "Layanan backend atau REST/RPC API.",
      },
      {
        id: "extension",
        label: "Browser extension",
        recommended: false,
        why: "Ekstensi Chrome/Firefox/Edge.",
      },
      {
        id: "apk",
        label: "Android APK",
        recommended: false,
        why: "Aplikasi mobile Android (APK).",
      },
    ],
  },
  experience: {
    step: "experience",
    locale_hint: "follow_user",
    recommended_ids: [DEFAULT_PROJECT_REQUIREMENTS.experience],
    ask: "Seberapa berpengalaman Anda/tim dengan target proyek ini?",
    options: [
      {
        id: "beginner",
        label: "Pemula",
        recommended: false,
        why: "Utamakan struktur sederhana dan panduan jelas.",
      },
      {
        id: "intermediate",
        label: "Menengah",
        recommended: true,
        why: "Nyaman dengan pola arsitektur standar (default aman).",
      },
      {
        id: "experienced",
        label: "Berpengalaman",
        recommended: false,
        why: "Siap untuk arsitektur modular atau multi-target lanjut.",
      },
    ],
  },
  team_size: {
    step: "team_size",
    locale_hint: "follow_user",
    recommended_ids: [DEFAULT_PROJECT_REQUIREMENTS.team_size],
    ask: "Berapa ukuran tim yang mengerjakan proyek ini?",
    options: [
      {
        id: "solo",
        label: "Solo (1 orang)",
        recommended: true,
        why: "Fokus cepat, minim overhead.",
      },
      { id: "small", label: "Kecil (2–5 orang)", recommended: false, why: "Kolaborasi ringan." },
      {
        id: "medium",
        label: "Menengah (6–15 orang)",
        recommended: false,
        why: "Perlu batas modul jelas.",
      },
      {
        id: "large",
        label: "Besar (>15 orang)",
        recommended: false,
        why: "Perlu tata kelola ketat.",
      },
    ],
  },
  needs: {
    step: "needs",
    locale_hint: "follow_user",
    recommended_ids: ["none"],
    ask: "Apakah proyek membutuhkan SEO atau dukungan offline?",
    options: [
      {
        id: "none",
        label: "Tidak keduanya",
        recommended: true,
        why: "Tidak butuh SEO khusus maupun mode offline (default aman).",
      },
      {
        id: "seo",
        label: "Perlu SEO",
        recommended: false,
        why: "Butuh SSR/SSG atau indexing mesin pencari.",
      },
      {
        id: "offline",
        label: "Perlu Offline",
        recommended: false,
        why: "Butuh cache lokal / offline-first.",
      },
      {
        id: "both",
        label: "SEO + Offline",
        recommended: false,
        why: "Butuh SSR/indexing sekaligus dukungan offline.",
      },
    ],
  },
  deploy: {
    step: "deploy",
    locale_hint: "follow_user",
    recommended_ids: [DEFAULT_PROJECT_REQUIREMENTS.deploy],
    ask: "Target deploy utama proyek ini?",
    options: [
      {
        id: "undecided",
        label: "Belum diputuskan",
        recommended: true,
        why: "Biarkan fleksibel sampai tahap arsitektur (default aman).",
      },
      {
        id: "vercel",
        label: "Vercel",
        recommended: false,
        why: "Deploy serverless web/fullstack.",
      },
      {
        id: "cloudflare",
        label: "Cloudflare",
        recommended: false,
        why: "Workers / Pages di edge.",
      },
      {
        id: "docker",
        label: "Docker",
        recommended: false,
        why: "Container portabel untuk berbagai host.",
      },
      { id: "vps", label: "VPS", recommended: false, why: "Server mandiri Linux/VM." },
      {
        id: "store",
        label: "App/Extension Store",
        recommended: false,
        why: "Play Store atau Chrome Web Store.",
      },
    ],
  },
};

/** Compact option cards for new-project requirements interview (max 5 questions). */
export function buildProjectRequirementsSetup(step: ProjectRequirementsStep): InterviewSetupResult {
  return REQUIREMENTS_CARDS[step];
}

export function parseProjectTargets(
  raw: string,
  recommended: readonly ProjectTarget[] = DEFAULT_PROJECT_REQUIREMENTS.targets,
): ProjectTarget[] {
  const parts = raw
    .toLowerCase()
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 1 && (parts[0] === "recommended" || parts[0] === "default")) {
    return [...recommended];
  }
  const out: ProjectTarget[] = [];
  for (const part of parts) {
    const parsed = ProjectTargetSchema.safeParse(part);
    if (!parsed.success) throw new Error(`Unsupported target: ${part}`);
    out.push(parsed.data);
  }
  if (!out.length) throw new Error("At least one target is required");
  return [...new Set(out)];
}

export function parseProjectNeeds(raw: string): { seo: boolean; offline: boolean } | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "none" || normalized === "tidak") return { seo: false, offline: false };
  if (normalized === "seo") return { seo: true, offline: false };
  if (normalized === "offline") return { seo: false, offline: true };
  if (normalized === "both" || normalized === "keduanya") return { seo: true, offline: true };
  const parts = normalized
    .split(/[,\s+]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 2 && parts.includes("seo") && parts.includes("offline")) {
    return { seo: true, offline: true };
  }
  return undefined;
}

export type StackSuggestionOption = {
  id: string;
  label: string;
  recommended: boolean;
  why: string;
  tradeoff: string;
};

export type TargetStackSuggestions = {
  target: ProjectTarget;
  mode: "spa" | "seo" | "default";
  ask: string;
  recommended_id: string;
  options: StackSuggestionOption[];
};

export type StackSuggestionsResult = {
  step: "stack";
  locale_hint: string;
  requirements: ProjectRequirements;
  targets: TargetStackSuggestions[];
  allow_custom: true;
  note: string;
};

type StackTemplate = Omit<StackSuggestionOption, "recommended">;

const WEB_SPA_OPTIONS: readonly StackTemplate[] = [
  {
    id: "vite-react",
    label: "Vite + React",
    why: "Build cepat, fleksibel, dan ekosistem library serta talent paling luas.",
    tradeoff: "SPA murni tanpa SSR bawaan; perlu setup tambahan jika kelak butuh SEO.",
  },
  {
    id: "vite-vue",
    label: "Vite + Vue",
    why: "Kurva belajar ramah dengan Single-File Component yang rapi untuk tim kecil/menengah.",
    tradeoff: "Ekosistem komponen pihak ketiga lebih kecil dibanding React.",
  },
  {
    id: "sveltekit",
    label: "SvelteKit",
    why: "Bundle ringan dan sintaks ringkas; mendukung mode SPA maupun SSR bila berkembang.",
    tradeoff: "Ekosistem pustaka UI dan talent pool lebih kecil dibanding React/Vue.",
  },
];

const WEB_SEO_OPTIONS: readonly StackTemplate[] = [
  {
    id: "nextjs",
    label: "Next.js (React)",
    why: "SSR/SSG matang untuk SEO, ekosistem React luas, dan integrasi deploy mulus.",
    tradeoff: "Kompleksitas App Router serta batas server/client lebih tinggi dari SPA.",
  },
  {
    id: "nuxt",
    label: "Nuxt (Vue)",
    why: "SSR/SSG ergonomis dengan konvensi Vue yang jelas dan server engine Nitro fleksibel.",
    tradeoff: "Ekosistem plugin pihak ketiga lebih kecil dibanding Next.js/React.",
  },
  {
    id: "astro",
    label: "Astro",
    why: "Zero-JS by default, sangat cepat untuk konten & SEO, serta mendukung island React/Vue.",
    tradeoff: "Kurang cocok untuk aplikasi web dengan state interaktif sangat kompleks.",
  },
];

const API_OPTIONS: readonly StackTemplate[] = [
  {
    id: "nestjs",
    label: "NestJS (Node/TypeScript)",
    why: "Arsitektur modular terstruktur, cocok untuk berbagi tipe TypeScript dengan frontend.",
    tradeoff: "Boilerplate DI dan decorator terasa berat untuk layanan API yang sangat kecil.",
  },
  {
    id: "laravel",
    label: "Laravel (PHP)",
    why: "Baterai lengkap (ORM, migration, queue, auth) untuk pengiriman fitur bisnis cepat.",
    tradeoff: "Memerlukan runtime PHP terpisah jika target lain memakai Node/TypeScript.",
  },
  {
    id: "hono",
    label: "Hono (TypeScript Edge/Node)",
    why: "Sangat ringan, cepat, dan portabel di Node, Docker, maupun Cloudflare Workers.",
    tradeoff: "Fitur enterprise seperti ORM dan job queue harus dirakit secara terpisah.",
  },
];

const EXTENSION_OPTIONS: readonly StackTemplate[] = [
  {
    id: "wxt",
    label: "WXT",
    why: "Berbasis Vite dengan HMR cepat dan dukungan Manifest V3 lintas browser (Chrome/Firefox).",
    tradeoff: "Konvensi entrypoint berbasis file perlu dipahami di awal.",
  },
  {
    id: "plasmo",
    label: "Plasmo",
    why: "Framework React-first baterai lengkap dengan helper storage & messaging bawaan.",
    tradeoff: "Lebih opinionated dan terkadang tertinggal dari rilis Vite/MV3 terbaru.",
  },
  {
    id: "vite-crxjs",
    label: "Vite + CRXJS",
    why: "Ringan dan dekat dengan konfigurasi Vite standar tanpa banyak abstraksi tambahan.",
    tradeoff: "Dukungan lintas-browser selain Chromium perlu konfigurasi manual.",
  },
];

const APK_OPTIONS: readonly StackTemplate[] = [
  {
    id: "expo",
    label: "Expo (React Native)",
    why: "Workflow cepat (EAS Build, OTA update) dan berbagi skill React/TypeScript.",
    tradeoff: "Ukuran APK lebih besar dan modul native khusus butuh dev build/config plugin.",
  },
  {
    id: "capacitor",
    label: "Capacitor",
    why: "Membungkus web app (Vite/React/Vue) menjadi APK dengan akses plugin native.",
    tradeoff: "Performa animasi kompleks berada di bawah UI native atau Flutter.",
  },
  {
    id: "flutter",
    label: "Flutter",
    why: "Performa UI 60/120fps konsisten dengan komponen material/cupertino lengkap.",
    tradeoff: "Memakai bahasa Dart yang terpisah dari ekosistem JS/TS.",
  },
];

function pickRecommendedId(target: ProjectTarget, req: ProjectRequirements): string {
  if (target === "web") {
    if (req.needs.seo) {
      if (req.deploy === "cloudflare" && !req.needs.offline) return "astro";
      if (req.experience === "beginner" && req.deploy !== "vercel") return "nuxt";
      return "nextjs";
    }
    return req.experience === "beginner" ? "vite-vue" : "vite-react";
  }
  if (target === "api") {
    if (req.deploy === "cloudflare") return "hono";
    if (req.team_size === "solo" && req.experience === "beginner") return "hono";
    return "nestjs";
  }
  if (target === "extension") {
    return "wxt";
  }
  if (req.targets.includes("web")) return "capacitor";
  return "expo";
}

function targetTemplates(
  target: ProjectTarget,
  req: ProjectRequirements,
): { mode: TargetStackSuggestions["mode"]; ask: string; templates: readonly StackTemplate[] } {
  if (target === "web") {
    if (req.needs.seo) {
      return {
        mode: "seo",
        ask: "Pilih stack Web (SEO/SSR) atau isi stack custom Anda:",
        templates: WEB_SEO_OPTIONS,
      };
    }
    return {
      mode: "spa",
      ask: "Pilih stack Web (SPA) atau isi stack custom Anda:",
      templates: WEB_SPA_OPTIONS,
    };
  }
  if (target === "api") {
    return {
      mode: "default",
      ask: "Pilih stack API/Backend atau isi stack custom Anda:",
      templates: API_OPTIONS,
    };
  }
  if (target === "extension") {
    return {
      mode: "default",
      ask: "Pilih stack Browser Extension atau isi stack custom Anda:",
      templates: EXTENSION_OPTIONS,
    };
  }
  return {
    mode: "default",
    ask: "Pilih stack Android APK atau isi stack custom Anda:",
    templates: APK_OPTIONS,
  };
}

/**
 * Generate 2-3 stack options per target with rationale & trade-offs.
 * Suggestions are advisory only; no project scaffold is created.
 */
export function buildStackSuggestions(requirements: ProjectRequirements): StackSuggestionsResult {
  const req = ProjectRequirementsSchema.parse(requirements);
  const targets: TargetStackSuggestions[] = req.targets.map((target) => {
    const recommendedId = pickRecommendedId(target, req);
    const { mode, ask, templates } = targetTemplates(target, req);
    const options: StackSuggestionOption[] = templates.map((tpl) => ({
      ...tpl,
      recommended: tpl.id === recommendedId,
    }));
    return {
      target,
      mode,
      ask,
      recommended_id: recommendedId,
      options,
    };
  });

  return {
    step: "stack",
    locale_hint: "follow_user",
    requirements: req,
    targets,
    allow_custom: true,
    note: "Saran bukan keputusan; pilih salah satu opsi atau isi stack custom Anda sendiri (belum ada scaffold yang dibuat).",
  };
}

export type StackSelectionInput =
  | string
  | {
      optionId?: string;
      custom?: string;
      rationale?: string;
    };

export type ResolvedTargetStack = {
  target: ProjectTarget;
  source: "suggested" | "custom";
  optionId?: string;
  stack: string;
  rationale: string;
  tradeoff: string;
};

export type ResolvedStackDecision = {
  requirements: ProjectRequirements;
  choices: ResolvedTargetStack[];
  decidedBy: "user";
};

function assertSafeStackText(value: string, label: string, maxLength = 200): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || !safeHint(trimmed)) {
    throw new Error(`${label} tidak valid atau mengandung karakter/rahasia terlarang.`);
  }
  return trimmed;
}

/**
 * Resolve user's explicit stack selections (either suggested options or custom stacks)
 * for every target in `requirements`. Never scaffolds files.
 */
export function resolveStackChoices(
  requirements: ProjectRequirements,
  selections: Partial<Record<ProjectTarget, StackSelectionInput>>,
  suggestions: StackSuggestionsResult = buildStackSuggestions(requirements),
): ResolvedStackDecision {
  const req = ProjectRequirementsSchema.parse(requirements);
  const choices: ResolvedTargetStack[] = [];

  for (const targetBlock of suggestions.targets) {
    const rawSelection = selections[targetBlock.target];
    if (rawSelection === undefined) {
      throw new Error(`Pilihan stack untuk target "${targetBlock.target}" belum diisi.`);
    }

    const findOption = (query: string): StackSuggestionOption | undefined => {
      const normalized = query.trim().toLowerCase();
      if (normalized === "recommended" || normalized === "default") {
        return targetBlock.options.find((opt) => opt.id === targetBlock.recommended_id);
      }
      return targetBlock.options.find(
        (opt) => opt.id.toLowerCase() === normalized || opt.label.toLowerCase() === normalized,
      );
    };

    if (typeof rawSelection === "string") {
      const trimmed = assertSafeStackText(rawSelection, `Pilihan stack (${targetBlock.target})`);
      const customPrefix = /^custom\s*:\s*(.+)$/i.exec(trimmed);
      if (customPrefix) {
        const customStack = assertSafeStackText(
          customPrefix[1] ?? "",
          `Stack custom (${targetBlock.target})`,
        );
        choices.push({
          target: targetBlock.target,
          source: "custom",
          stack: customStack,
          rationale: "Pilihan stack custom oleh user di luar daftar saran.",
          tradeoff: "Trade-off dan konvensi dikelola sesuai pilihan custom user.",
        });
        continue;
      }

      const matched = findOption(trimmed);
      if (matched) {
        choices.push({
          target: targetBlock.target,
          source: "suggested",
          optionId: matched.id,
          stack: matched.label,
          rationale: matched.why,
          tradeoff: matched.tradeoff,
        });
      } else {
        choices.push({
          target: targetBlock.target,
          source: "custom",
          stack: trimmed,
          rationale: "Pilihan stack custom oleh user di luar daftar saran.",
          tradeoff: "Trade-off dan konvensi dikelola sesuai pilihan custom user.",
        });
      }
      continue;
    }

    const optionId = rawSelection.optionId?.trim();
    const custom = rawSelection.custom?.trim();
    const userRationale = rawSelection.rationale
      ? assertSafeStackText(rawSelection.rationale, `Alasan stack (${targetBlock.target})`, 400)
      : undefined;

    if (optionId && custom) {
      throw new Error(
        `Pilihan stack untuk "${targetBlock.target}" ambigu: isi optionId atau custom saja.`,
      );
    }
    if (custom) {
      const customStack = assertSafeStackText(custom, `Stack custom (${targetBlock.target})`);
      choices.push({
        target: targetBlock.target,
        source: "custom",
        stack: customStack,
        rationale: userRationale ?? "Pilihan stack custom oleh user di luar daftar saran.",
        tradeoff: "Trade-off dan konvensi dikelola sesuai pilihan custom user.",
      });
      continue;
    }
    if (optionId) {
      const matched = findOption(optionId);
      if (!matched) {
        throw new Error(
          `Opsi stack "${optionId}" tidak ditemukan untuk target "${targetBlock.target}".`,
        );
      }
      choices.push({
        target: targetBlock.target,
        source: "suggested",
        optionId: matched.id,
        stack: matched.label,
        rationale: userRationale ?? matched.why,
        tradeoff: matched.tradeoff,
      });
      continue;
    }

    throw new Error(`Pilihan stack untuk target "${targetBlock.target}" kosong.`);
  }

  return {
    requirements: req,
    choices,
    decidedBy: "user",
  };
}

export function renderStackChoiceAdr(
  decision: ResolvedStackDecision,
  opts: { title?: string; date?: string } = {},
): string {
  const title = opts.title?.trim() || "ADR: Pemilihan Stack Proyek";
  const dateLine = opts.date ? `- Tanggal: ${opts.date}\n` : "";
  const { requirements, choices } = decision;

  const choiceLines = choices
    .map((choice) => {
      const sourceLabel =
        choice.source === "custom"
          ? "custom (di luar daftar saran)"
          : `opsi saran (${choice.optionId})`;
      return [
        `### Target: \`${choice.target}\``,
        `- **Stack terpilih**: ${choice.stack}`,
        `- **Sumber**: ${sourceLabel}`,
        `- **Alasan**: ${choice.rationale}`,
        `- **Trade-off**: ${choice.tradeoff}`,
      ].join("\n");
    })
    .join("\n\n");

  return [
    `# ${title}`,
    "",
    `- Status: Accepted`,
    `${dateLine}- Pengambil keputusan: User (saran stack bersifat informatif, bukan keputusan otomatis)`,
    "",
    "## Konteks",
    "",
    `Kebutuhan proyek yang dikonfirmasi:`,
    `- Target: ${requirements.targets.join(", ")}`,
    `- Pengalaman tim: ${requirements.experience}`,
    `- Ukuran tim: ${requirements.team_size}`,
    `- Kebutuhan: seo=${requirements.needs.seo}, offline=${requirements.needs.offline}`,
    `- Target deploy: ${requirements.deploy}`,
    "",
    "## Keputusan",
    "",
    choiceLines,
    "",
    "## Konsekuensi",
    "",
    "- Keputusan ini mencatat pilihan stack eksplisit dari user (termasuk stack custom bila dipilih).",
    "- Tidak ada scaffold proyek yang dibuat otomatis pada tahap ini; inisialisasi struktur kode menunggu langkah arsitektur dan persetujuan berikutnya.",
  ].join("\n");
}

/**
 * Render and save the user's stack decision as an ADR in `docs/` (and optionally WorkflowContext).
 * Does not create any project scaffold files.
 */
export async function recordStackChoiceAdr(
  root: string,
  decision: ResolvedStackDecision,
  opts: {
    slug?: string;
    title?: string;
    date?: string;
    wf?: WorkflowContext;
    expectedVersion?: number;
  } = {},
): Promise<WriteAdrDocumentResult> {
  const title = opts.title?.trim() || "ADR: Pemilihan Stack Proyek";
  const content = renderStackChoiceAdr(decision, { title, date: opts.date });
  return writeAdrDocument({
    root,
    slug: opts.slug ?? "adr-stack-choice",
    title,
    content,
    wf: opts.wf,
    expectedVersion: opts.expectedVersion,
  });
}

export type LayoutOptionCard = {
  id: ProjectLayout;
  label: string;
  recommended: boolean;
  why: string;
  tradeoff: string;
  characteristics: string[];
};

export type LayoutSetupResult = {
  step: "layout";
  locale_hint: string;
  recommended_ids: ProjectLayout[];
  ask: string;
  options: LayoutOptionCard[];
  note: string;
};

/**
 * Sajikan pilihan eksplisit `monorepo` vs `polyrepo` beserta trade-off masing-masing.
 * Rekomendasi bersifat informatif; user tetap memilih secara eksplisit.
 */
export function buildLayoutSetup(requirements?: ProjectRequirements): LayoutSetupResult {
  const req = requirements ? ProjectRequirementsSchema.parse(requirements) : undefined;
  const recommendMonorepo =
    req !== undefined && req.targets.length > 1 && req.team_size !== "large";
  const recommended: ProjectLayout = recommendMonorepo ? "monorepo" : "polyrepo";

  return {
    step: "layout",
    locale_hint: "follow_user",
    recommended_ids: [recommended],
    ask: "Pilih arsitektur repositori: monorepo atau polyrepo?",
    note: "Pilihan bersifat eksplisit; trade-off dicatat sebelum config.yaml, roots, atau folder_map dibentuk.",
    options: [
      {
        id: "monorepo",
        label: "Monorepo",
        recommended: recommended === "monorepo",
        why: "Cocok saat beberapa target berbagi tipe/kontrak di packages/shared dan ingin satu PR lintas target.",
        tradeoff:
          "Kelebihan: workspace (pnpm/turbo/nx), packages/shared, CI per path, folder_map per folder. Kekurangan: butuh disiplin batas paket dan filter CI agar build tidak membengkak.",
        characteristics: [
          "workspace (pnpm/turbo/nx)",
          "packages/shared untuk kontrak/tipe bersama",
          "CI per path",
          "folder_map per folder dengan owner persona",
        ],
      },
      {
        id: "polyrepo",
        label: "Polyrepo",
        recommended: recommended === "polyrepo",
        why: "Cocok saat tiap target butuh siklus rilis, akses repo, atau tim yang independen.",
        tradeoff:
          "Kelebihan: satu repo per target, didaftarkan via manage_roots, kontrak API (OpenAPI/Resource) terpisah, owner per repo. Kekurangan: sinkronisasi perubahan kontrak lintas repo butuh versioning eksplisit.",
        characteristics: [
          "satu repo per target",
          "didaftarkan via manage_roots",
          "kontrak API (OpenAPI/Resource) terpisah",
          "owner per repo (owner_persona)",
        ],
      },
    ],
  };
}

export function parseLayoutChoice(
  raw: string,
  recommended: ProjectLayout = "polyrepo",
): ProjectLayout {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "recommended" || normalized === "default") return recommended;
  const parsed = ProjectLayoutSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new Error(
      `Layout repositori tidak dikenal: ${raw.trim()}. Pilih "monorepo" atau "polyrepo".`,
    );
  }
  return parsed.data;
}

const StackSelectionEntrySchema = z.union([
  z.string().min(1).max(200),
  z.strictObject({
    optionId: z.string().min(1).max(100).optional(),
    custom: z.string().min(1).max(200).optional(),
    rationale: z.string().min(1).max(400).optional(),
  }),
]);

export const BootstrapAnswersSchema = z.strictObject({
  schema_version: z.literal(1),
  requirements: ProjectRequirementsSchema,
  stacks: z
    .object({
      web: StackSelectionEntrySchema.optional(),
      api: StackSelectionEntrySchema.optional(),
      extension: StackSelectionEntrySchema.optional(),
      apk: StackSelectionEntrySchema.optional(),
    })
    .strict()
    .optional(),
  layout: ProjectLayoutSchema.optional(),
  workspace_tool: z.enum(MONOREPO_WORKSPACE_TOOLS).optional(),
  repo_paths: z
    .object({
      web: z.string().min(1).max(400).optional(),
      api: z.string().min(1).max(400).optional(),
      extension: z.string().min(1).max(400).optional(),
      apk: z.string().min(1).max(400).optional(),
    })
    .strict()
    .optional(),
  platforms: z.array(PlatformIdSchema).min(1).max(10).optional(),
  feature_idea: z.string().min(3).max(500).optional(),
  confirmed: z.boolean(),
});

export type BootstrapAnswers = z.infer<typeof BootstrapAnswersSchema>;

/** Extract normalized, config-safe stack tags (<=40 chars) from resolved target choices. */
export function extractStackTags(choices: readonly ResolvedTargetStack[]): string[] {
  const tags: string[] = [];
  for (const choice of choices) {
    const raw = (choice.optionId ?? choice.stack).trim().toLowerCase().slice(0, 40);
    if (raw) tags.push(raw);
    if (choice.optionId?.includes("-")) {
      for (const part of choice.optionId.split("-")) {
        if (part.length >= 2 && part.length <= 40) tags.push(part);
      }
    }
  }
  return [...new Set(tags)].slice(0, 20);
}
