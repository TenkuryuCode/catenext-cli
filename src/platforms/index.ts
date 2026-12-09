import type { PlatformId } from "@catenext/shared";
import { antigravityAdapter } from "./antigravity/index.js";
import { claudeCodeAdapter } from "./claude-code/index.js";
import { codexAdapter } from "./codex.js";
import { cursorAdapter } from "./cursor.js";
import { opencodeAdapter } from "./opencode/index.js";
import type { PlatformAdapter } from "./types.js";
import { vscodeAdapter } from "./vscode.js";
import { windsurfAdapter } from "./windsurf.js";

export * from "./types.js";

export const PLATFORM_ADAPTERS: Record<PlatformId, PlatformAdapter> = {
  "claude-code": claudeCodeAdapter,
  cursor: cursorAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
  antigravity: antigravityAdapter,
  vscode: vscodeAdapter,
  windsurf: windsurfAdapter,
};

export function getPlatformAdapter(platform: PlatformId): PlatformAdapter {
  return PLATFORM_ADAPTERS[platform];
}

export function listPlatformAdapters(): readonly PlatformAdapter[] {
  return Object.values(PLATFORM_ADAPTERS);
}
