import { join } from "node:path";
import {
  type PlatformId,
  SKILL_LIMITS,
  type SkillCatalogKey,
  type SkillSourceId,
  type SkillSourceKind,
} from "@catenext/shared";
import {
  ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR,
  ANTIGRAVITY_GLOBAL_SKILLS_REL_DIR,
  ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_DISPLAY_DIR,
  ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_REL_DIR,
  ANTIGRAVITY_PROJECT_SKILLS_DIR,
  ANTIGRAVITY_PROJECT_SKILLS_DISPLAY_DIR,
} from "../platforms/antigravity/paths.js";
import {
  CLAUDE_GLOBAL_SKILLS_DISPLAY_DIR,
  CLAUDE_GLOBAL_SKILLS_REL_DIR,
  CLAUDE_PROJECT_SKILLS_DIR,
  CLAUDE_PROJECT_SKILLS_DISPLAY_DIR,
} from "../platforms/claude-code/paths.js";
import {
  OPENCODE_GLOBAL_SKILLS_DISPLAY_DIR,
  OPENCODE_GLOBAL_SKILLS_REL_DIR,
  OPENCODE_PROJECT_SKILLS_DIR,
  OPENCODE_PROJECT_SKILLS_DISPLAY_DIR,
} from "../platforms/opencode/paths.js";
import { SKILLS_DIR, type Skill } from "./repo-skills.js";

export type SkillSourcePlatform = PlatformId | "catenext" | "agents";
export type NativeSkillFormat = "catenext-md" | "skill-dir" | "flat-md";

export interface SkillDiscoveryRootSpec {
  readonly sourceId: SkillSourceId;
  readonly sourceKind: SkillSourceKind;
  readonly platform: SkillSourcePlatform;
  /** Precedence rank (lower = higher precedence for default resolution). */
  readonly precedence: number;
  readonly relativeDir: string;
  readonly displayDir: string;
  readonly allowFlatMd: boolean;
  readonly allowNestedSkillMd: boolean;
  readonly maxDepth: number;
}

export interface DiscoveredSkillSourceReport {
  readonly source_id: SkillSourceId;
  readonly source_kind: SkillSourceKind;
  readonly platform: SkillSourcePlatform;
  readonly root_path: string;
  readonly exists: boolean;
  readonly discovered_count: number;
  readonly skipped_count: number;
}

export interface DiscoveredSkillEntry {
  readonly catalog_key: SkillCatalogKey;
  readonly name: string;
  readonly display_name?: string;
  readonly when_to_use: string;
  readonly source_id: SkillSourceId;
  readonly source_kind: SkillSourceKind;
  readonly platform: SkillSourcePlatform;
  readonly format: NativeSkillFormat;
  readonly source_path: string;
  readonly collision: boolean;
  readonly collision_sources?: readonly SkillSourceId[];
  readonly updated_at?: string;
  readonly disable_model_invocation?: boolean;
}

export interface SkillCatalogSkip {
  readonly source_id: SkillSourceId;
  readonly path: string;
  readonly reason: string;
}

export interface SkillCatalogResult {
  readonly entries: DiscoveredSkillEntry[];
  readonly sources: DiscoveredSkillSourceReport[];
  readonly collisions: Array<{
    readonly name: string;
    readonly sources: SkillSourceId[];
  }>;
  readonly skipped: SkillCatalogSkip[];
  readonly truncated: boolean;
}

export interface DiscoverSkillsOptions {
  readonly platforms?: readonly PlatformId[];
  /** Explicit opt-in required before inspecting any user/global skill directory. */
  readonly includeUserGlobal?: boolean;
  /** Optional home directory override for deterministic testing. */
  readonly homeDir?: string;
  /** Optional explicit user/global source roots (must stay under homeDir). */
  readonly userGlobalSources?: readonly SkillSourceId[];
  /** Cap catalog entries returned (defaults to SKILL_LIMITS.maxCatalogEntries). */
  readonly maxEntries?: number;
}

export interface LoadedCatalogSkill extends Skill {
  readonly catalog_key: SkillCatalogKey;
  readonly source_id: SkillSourceId;
  readonly source_kind: SkillSourceKind;
  readonly source_path: string;
  readonly collision: boolean;
}

const PROJECT_SPECS: readonly SkillDiscoveryRootSpec[] = [
  {
    sourceId: "repo:.catenext/skills",
    sourceKind: "repo",
    platform: "catenext",
    precedence: 0,
    relativeDir: SKILLS_DIR,
    displayDir: ".catenext/skills",
    allowFlatMd: true,
    allowNestedSkillMd: false,
    maxDepth: 1,
  },
  {
    sourceId: "opencode:project:.opencode/skills",
    sourceKind: "project",
    platform: "opencode",
    precedence: 10,
    relativeDir: OPENCODE_PROJECT_SKILLS_DIR,
    displayDir: OPENCODE_PROJECT_SKILLS_DISPLAY_DIR,
    allowFlatMd: true,
    allowNestedSkillMd: true,
    maxDepth: SKILL_LIMITS.maxDiscoveryDepth,
  },
  {
    sourceId: "claude-code:project:.claude/skills",
    sourceKind: "project",
    platform: "claude-code",
    precedence: 20,
    relativeDir: CLAUDE_PROJECT_SKILLS_DIR,
    displayDir: CLAUDE_PROJECT_SKILLS_DISPLAY_DIR,
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "cursor:project:.cursor/skills",
    sourceKind: "project",
    platform: "cursor",
    precedence: 30,
    relativeDir: join(".cursor", "skills"),
    displayDir: ".cursor/skills",
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "vscode:project:.github/skills",
    sourceKind: "project",
    platform: "vscode",
    precedence: 40,
    relativeDir: join(".github", "skills"),
    displayDir: ".github/skills",
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "agents:project:.agents/skills",
    sourceKind: "project",
    platform: "agents",
    precedence: 50,
    relativeDir: join(".agents", "skills"),
    displayDir: ".agents/skills",
    allowFlatMd: true,
    allowNestedSkillMd: true,
    maxDepth: SKILL_LIMITS.maxDiscoveryDepth,
  },
  {
    sourceId: "antigravity:project:.agent/skills",
    sourceKind: "project",
    platform: "antigravity",
    precedence: 60,
    relativeDir: ANTIGRAVITY_PROJECT_SKILLS_DIR,
    displayDir: ANTIGRAVITY_PROJECT_SKILLS_DISPLAY_DIR,
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "windsurf:project:.windsurf/skills",
    sourceKind: "project",
    platform: "windsurf",
    precedence: 70,
    relativeDir: join(".windsurf", "skills"),
    displayDir: ".windsurf/skills",
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
];

const USER_GLOBAL_SPECS: readonly SkillDiscoveryRootSpec[] = [
  {
    sourceId: "opencode:user:.config/opencode/skills",
    sourceKind: "user",
    platform: "opencode",
    precedence: 110,
    relativeDir: OPENCODE_GLOBAL_SKILLS_REL_DIR,
    displayDir: OPENCODE_GLOBAL_SKILLS_DISPLAY_DIR,
    allowFlatMd: true,
    allowNestedSkillMd: true,
    maxDepth: SKILL_LIMITS.maxDiscoveryDepth,
  },
  {
    sourceId: "claude-code:user:.claude/skills",
    sourceKind: "user",
    platform: "claude-code",
    precedence: 120,
    relativeDir: CLAUDE_GLOBAL_SKILLS_REL_DIR,
    displayDir: CLAUDE_GLOBAL_SKILLS_DISPLAY_DIR,
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "cursor:user:.cursor/skills",
    sourceKind: "user",
    platform: "cursor",
    precedence: 130,
    relativeDir: join(".cursor", "skills"),
    displayDir: "~/.cursor/skills",
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "vscode:user:.copilot/skills",
    sourceKind: "user",
    platform: "vscode",
    precedence: 140,
    relativeDir: join(".copilot", "skills"),
    displayDir: "~/.copilot/skills",
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "agents:user:.agents/skills",
    sourceKind: "user",
    platform: "agents",
    precedence: 150,
    relativeDir: join(".agents", "skills"),
    displayDir: "~/.agents/skills",
    allowFlatMd: true,
    allowNestedSkillMd: true,
    maxDepth: SKILL_LIMITS.maxDiscoveryDepth,
  },
  {
    sourceId: "antigravity:user:.gemini/config/skills",
    sourceKind: "user",
    platform: "antigravity",
    precedence: 160,
    relativeDir: ANTIGRAVITY_GLOBAL_SKILLS_REL_DIR,
    displayDir: ANTIGRAVITY_GLOBAL_SKILLS_DISPLAY_DIR,
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
  {
    sourceId: "antigravity:user:.gemini/antigravity/skills",
    sourceKind: "user",
    platform: "antigravity",
    precedence: 165,
    relativeDir: ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_REL_DIR,
    displayDir: ANTIGRAVITY_LEGACY_GLOBAL_SKILLS_DISPLAY_DIR,
    allowFlatMd: false,
    allowNestedSkillMd: false,
    maxDepth: 2,
  },
];

const PLATFORM_PROJECT_SOURCES: Record<PlatformId, readonly SkillSourceId[]> = {
  "claude-code": ["claude-code:project:.claude/skills", "agents:project:.agents/skills"],
  cursor: [
    "cursor:project:.cursor/skills",
    "agents:project:.agents/skills",
    "claude-code:project:.claude/skills",
  ],
  codex: ["agents:project:.agents/skills"],
  antigravity: ["agents:project:.agents/skills", "antigravity:project:.agent/skills"],
  opencode: [
    "opencode:project:.opencode/skills",
    "claude-code:project:.claude/skills",
    "agents:project:.agents/skills",
  ],
  windsurf: ["agents:project:.agents/skills", "windsurf:project:.windsurf/skills"],
  vscode: [
    "vscode:project:.github/skills",
    "claude-code:project:.claude/skills",
    "agents:project:.agents/skills",
  ],
};

const PLATFORM_USER_SOURCES: Record<PlatformId, readonly SkillSourceId[]> = {
  "claude-code": ["claude-code:user:.claude/skills"],
  cursor: [
    "cursor:user:.cursor/skills",
    "agents:user:.agents/skills",
    "claude-code:user:.claude/skills",
  ],
  codex: ["agents:user:.agents/skills"],
  antigravity: [
    "antigravity:user:.gemini/config/skills",
    "antigravity:user:.gemini/antigravity/skills",
    "agents:user:.agents/skills",
  ],
  opencode: [
    "opencode:user:.config/opencode/skills",
    "claude-code:user:.claude/skills",
    "agents:user:.agents/skills",
  ],
  windsurf: ["agents:user:.agents/skills"],
  vscode: [
    "vscode:user:.copilot/skills",
    "claude-code:user:.claude/skills",
    "agents:user:.agents/skills",
  ],
};

export function selectSkillDiscoverySpecs(
  options: DiscoverSkillsOptions = {},
): SkillDiscoveryRootSpec[] {
  const platforms = options.platforms;
  const allowedProjectIds = new Set<SkillSourceId>(["repo:.catenext/skills"]);
  if (!platforms || platforms.length === 0) {
    for (const spec of PROJECT_SPECS) allowedProjectIds.add(spec.sourceId);
  } else {
    for (const platform of platforms) {
      for (const id of PLATFORM_PROJECT_SOURCES[platform] ?? []) {
        allowedProjectIds.add(id);
      }
    }
  }
  const selected = PROJECT_SPECS.filter((spec) => allowedProjectIds.has(spec.sourceId));

  if (options.includeUserGlobal) {
    const allowedUserIds = new Set<SkillSourceId>();
    if (options.userGlobalSources?.length) {
      for (const id of options.userGlobalSources) allowedUserIds.add(id);
    } else if (!platforms || platforms.length === 0) {
      for (const spec of USER_GLOBAL_SPECS) allowedUserIds.add(spec.sourceId);
    } else {
      for (const platform of platforms) {
        for (const id of PLATFORM_USER_SOURCES[platform] ?? []) {
          allowedUserIds.add(id);
        }
      }
    }
    for (const spec of USER_GLOBAL_SPECS) {
      if (allowedUserIds.has(spec.sourceId)) selected.push(spec);
    }
  }

  return selected.sort((a, b) => a.precedence - b.precedence);
}
