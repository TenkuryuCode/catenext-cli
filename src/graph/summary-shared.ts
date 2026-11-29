import type { DatabaseSync } from "node:sqlite";
import { toPosix } from "../core/paths.js";
import { checkGraphFreshness } from "./freshness.js";

const TEST_FILE_RE =
  /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[^/]+$|_test\.[^/]+$|(^|\/)test_[^/]+\.py$/i;

export type GraphRootDir = {
  rootId: string | null;
  dir: string;
};

export function isTestFilePath(filePath: string): boolean {
  const normalized = toPosix(filePath).replace(/^\.\//, "");
  return TEST_FILE_RE.test(normalized);
}

export function freshnessFields(
  db: DatabaseSync,
  projectId: string,
  rootDirs?: GraphRootDir[],
): { stale?: boolean; stale_reason?: string } {
  if (!rootDirs) return {};
  const freshness = checkGraphFreshness(db, projectId, rootDirs);
  if (!freshness.stale) return {};
  return {
    stale: true,
    ...(freshness.reason ? { stale_reason: freshness.reason } : {}),
  };
}

export function groupForPath(filePath: string, depth: number): string {
  const normalized = toPosix(filePath).replace(/^\/+|\/+$/g, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 1) return "(root)";
  const dirs = parts.slice(0, -1);
  return dirs.slice(0, depth).join("/") || "(root)";
}

export function normalizePrefix(raw: string | undefined): string {
  if (!raw) return "";
  const normalized = raw
    .replaceAll("\\", "/")
    .trim()
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
  return normalized === "." ? "" : normalized;
}
