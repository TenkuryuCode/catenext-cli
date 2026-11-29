import type { PlatformAdapter } from "./types.js";

export const WINDSURF_UNSUPPORTED =
  "Windsurf lama hanya mendokumentasikan konfigurasi MCP global; Catenext tidak mengubahnya. Pasang manual bila diperlukan.";

export const windsurfAdapter: PlatformAdapter = {
  id: "windsurf",
  label: "Windsurf",
  unsupportedMcpMessage: WINDSURF_UNSUPPORTED,
};
