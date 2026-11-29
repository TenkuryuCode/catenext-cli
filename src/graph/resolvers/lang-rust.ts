import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isSafeRegularFileSync } from "../../workspace/index.js";
import { fileExistsInScope, toRelInsideRoot } from "./shared.js";

function findRustCrateDirs(
  fromDir: string,
  absRoot: string,
  realRoot: string,
  knownFiles?: ReadonlySet<string>,
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const pushDir = (dir: string) => {
    if (seen.has(dir)) return;
    if (dir !== absRoot && !toRelInsideRoot(absRoot, dir)) return;
    seen.add(dir);
    dirs.push(dir);
  };

  let cur = fromDir;
  while (cur === absRoot || toRelInsideRoot(absRoot, cur) !== null) {
    if (isSafeRegularFileSync(realRoot, join(cur, "Cargo.toml"))) {
      pushDir(join(cur, "src"));
      pushDir(cur);
      return dirs;
    }
    if (
      basename(cur) === "src" &&
      (fileExistsInScope(join(cur, "lib.rs"), absRoot, realRoot, knownFiles) ||
        fileExistsInScope(join(cur, "main.rs"), absRoot, realRoot, knownFiles))
    ) {
      pushDir(cur);
      return dirs;
    }
    if (cur === absRoot) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  pushDir(join(absRoot, "src"));
  pushDir(absRoot);
  return dirs;
}

function resolveRustSegmentsInDir(
  baseDir: string,
  segments: readonly string[],
  absRoot: string,
  realRoot: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  if (segments.length === 0) return null;
  for (let len = segments.length; len >= 1; len--) {
    const sub = segments.slice(0, len);
    if (sub.some((s) => !s || s === "." || s === ".." || s.includes("/") || s.includes("\\"))) {
      continue;
    }
    const stemPath = resolve(baseDir, ...sub);
    const modRs = fileExistsInScope(`${stemPath}.rs`, absRoot, realRoot, knownFiles);
    if (modRs) return modRs;
    const dirModRs = fileExistsInScope(join(stemPath, "mod.rs"), absRoot, realRoot, knownFiles);
    if (dirModRs) return dirModRs;
  }
  return null;
}

export function resolveRustImport(
  fromFile: string,
  spec: string,
  absRoot: string,
  realRoot: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  const absFrom = isAbsolute(fromFile) ? resolve(fromFile) : resolve(absRoot, fromFile);
  const fromRel = toRelInsideRoot(absRoot, absFrom);
  const fromDir = dirname(absFrom);
  const fromBase = basename(absFrom);
  const isDirModule = fromBase === "lib.rs" || fromBase === "main.rs" || fromBase === "mod.rs";
  const selfDir = isDirModule ? fromDir : join(fromDir, fromBase.replace(/\.rs$/i, ""));

  if (spec.startsWith("mod::")) {
    const modName = spec.slice("mod::".length);
    if (!/^[A-Za-z_]\w*$/.test(modName)) return null;
    const stemPath = join(selfDir, modName);
    const modRs = fileExistsInScope(`${stemPath}.rs`, absRoot, realRoot, knownFiles);
    if (modRs && modRs !== fromRel) return modRs;
    const dirModRs = fileExistsInScope(join(stemPath, "mod.rs"), absRoot, realRoot, knownFiles);
    return dirModRs && dirModRs !== fromRel ? dirModRs : null;
  }

  if (spec.startsWith("self::")) {
    const segments = spec.slice("self::".length).split("::").filter(Boolean);
    const hit = resolveRustSegmentsInDir(selfDir, segments, absRoot, realRoot, knownFiles);
    return hit && hit !== fromRel ? hit : null;
  }

  if (spec.startsWith("super::")) {
    const parts = spec.split("::").filter(Boolean);
    let superCount = 0;
    while (superCount < parts.length && parts[superCount] === "super") {
      superCount++;
    }
    const rest = parts.slice(superCount);
    let targetDir = isDirModule ? dirname(fromDir) : fromDir;
    for (let i = 1; i < superCount; i++) {
      targetDir = dirname(targetDir);
    }
    if (targetDir !== absRoot && !toRelInsideRoot(absRoot, targetDir)) return null;

    if (rest.length > 0) {
      const hit = resolveRustSegmentsInDir(targetDir, rest, absRoot, realRoot, knownFiles);
      if (hit && hit !== fromRel) return hit;
    }
    if (rest.length <= 1) {
      const parentCandidates = [
        join(targetDir, "mod.rs"),
        targetDir !== absRoot ? `${targetDir}.rs` : null,
        join(targetDir, "lib.rs"),
        join(targetDir, "main.rs"),
      ];
      for (const cand of parentCandidates) {
        if (!cand) continue;
        const hit = fileExistsInScope(cand, absRoot, realRoot, knownFiles);
        if (hit && hit !== fromRel) return hit;
      }
    }
    return null;
  }

  if (spec.startsWith("crate::")) {
    const segments = spec.slice("crate::".length).split("::").filter(Boolean);
    if (segments.length === 0) return null;
    const crateDirs = findRustCrateDirs(fromDir, absRoot, realRoot, knownFiles);
    for (const crateDir of crateDirs) {
      const hit = resolveRustSegmentsInDir(crateDir, segments, absRoot, realRoot, knownFiles);
      if (hit && hit !== fromRel) return hit;
      if (segments.length === 1) {
        for (const rootFile of [join(crateDir, "lib.rs"), join(crateDir, "main.rs")]) {
          const rootHit = fileExistsInScope(rootFile, absRoot, realRoot, knownFiles);
          if (rootHit && rootHit !== fromRel) return rootHit;
        }
      }
    }
    return null;
  }

  return null;
}
