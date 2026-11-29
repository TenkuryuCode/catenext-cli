import { isAbsolute, resolve } from "node:path";
import type { ReviewScopeDrift } from "@catenext/shared";
import { isWithinRoot } from "../workspace/index.js";

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function hasControlChar(value: string): boolean {
  return Array.from(value).some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}

export function sanitizeSafeRepoRelPath(rawPath: string): string | null {
  if (!rawPath || hasControlChar(rawPath)) return null;
  if (isAbsolute(rawPath) || WINDOWS_DRIVE_RE.test(rawPath)) return null;
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) return null;
  const normalized = normalizePath(rawPath).replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized === ".") return null;
  if (WINDOWS_DRIVE_RE.test(normalized) || normalized.startsWith("/")) return null;
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return normalized;
}

export function isSafeRepoRelPath(realRoot: string, rawPath: string): string | null {
  const normalized = sanitizeSafeRepoRelPath(rawPath);
  if (!normalized) return null;
  const resolved = resolve(realRoot, normalized);
  return isWithinRoot(realRoot, resolved) ? normalized : null;
}

function globToRegExp(globPattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < globPattern.length; i += 1) {
    const ch = globPattern[i] ?? "";
    if (ch === "*") {
      if (globPattern[i + 1] === "*") {
        if (globPattern[i + 2] === "/") {
          regex += "(?:.+/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesScopePattern(filePath: string, scopeEntry: string): boolean {
  const file = normalizePath(filePath);
  const scope = normalizePath(scopeEntry);
  if (!file || !scope) return false;
  if (scope.includes("*") || scope.includes("?")) {
    return globToRegExp(scope).test(file);
  }
  return file === scope || file.startsWith(`${scope}/`);
}

export function evaluateScopeDrift(
  changedPaths: readonly string[],
  scopeFiles?: readonly string[],
): ReviewScopeDrift | undefined {
  if (!scopeFiles || scopeFiles.length === 0) return undefined;
  const uniqueChanged = [...new Set(changedPaths.map(normalizePath).filter(Boolean))];
  const inScopeFiles: string[] = [];
  const outOfScopeFiles: string[] = [];

  for (const file of uniqueChanged) {
    if (scopeFiles.some((scope) => matchesScopePattern(file, scope))) {
      inScopeFiles.push(file);
    } else {
      outOfScopeFiles.push(file);
    }
  }

  const untouchedScopeFiles = scopeFiles.filter(
    (scope) => !uniqueChanged.some((file) => matchesScopePattern(file, scope)),
  );

  return {
    scope_files: [...scopeFiles],
    in_scope_files: inScopeFiles,
    out_of_scope_files: outOfScopeFiles,
    untouched_scope_files: untouchedScopeFiles,
    drift_detected: outOfScopeFiles.length > 0,
  };
}
