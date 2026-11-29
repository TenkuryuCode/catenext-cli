import { resolve } from "node:path";
import { tryResolveCandidateBase } from "./shared.js";
import type { WorkspacePackageEntry } from "./ts-js-workspace.js";

const EXPORT_CONDITION_ORDER = [
  "source",
  "development",
  "import",
  "module",
  "default",
  "node",
  "browser",
  "require",
  "types",
];

function collectExportConditionTargets(node: unknown, out: string[]): void {
  if (typeof node === "string") {
    if (!out.includes(node)) out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectExportConditionTargets(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const preferred of EXPORT_CONDITION_ORDER) {
    if (preferred in record) collectExportConditionTargets(record[preferred], out);
  }
  for (const key of keys) {
    if (!EXPORT_CONDITION_ORDER.includes(key)) collectExportConditionTargets(record[key], out);
  }
}

function resolvePackageExportsTargets(exportsField: unknown, subpath: string): string[] {
  if (typeof exportsField === "string") return subpath === "." ? [exportsField] : [];
  if (Array.isArray(exportsField)) {
    if (subpath !== ".") return [];
    const out: string[] = [];
    collectExportConditionTargets(exportsField, out);
    return out;
  }
  if (!exportsField || typeof exportsField !== "object") return [];
  const record = exportsField as Record<string, unknown>;
  const keys = Object.keys(record);
  const isSubpathMap = keys.some((k) => k === "." || k.startsWith("./"));
  if (!isSubpathMap) {
    if (subpath !== ".") return [];
    const out: string[] = [];
    collectExportConditionTargets(record, out);
    return out;
  }
  if (subpath in record) {
    if (record[subpath] === null) return [];
    const out: string[] = [];
    collectExportConditionTargets(record[subpath], out);
    return out;
  }
  const wildcardKeys = keys
    .filter((k) => k.startsWith("./") && k.includes("*"))
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
  for (const patternKey of wildcardKeys) {
    const starIdx = patternKey.indexOf("*");
    const prefix = patternKey.slice(0, starIdx);
    const suffix = patternKey.slice(starIdx + 1);
    if (subpath.length < prefix.length + suffix.length) continue;
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    if (record[patternKey] === null) return [];
    const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
    const rawTargets: string[] = [];
    collectExportConditionTargets(record[patternKey], rawTargets);
    return rawTargets.map((t) => (t.includes("*") ? t.replaceAll("*", matched) : t));
  }
  return [];
}

function normalizeDeclarationExt(relTarget: string): string[] {
  if (relTarget.endsWith(".d.ts")) {
    const stem = relTarget.slice(0, -5);
    return [`${stem}.ts`, `${stem}.tsx`];
  }
  if (relTarget.endsWith(".d.mts")) return [`${relTarget.slice(0, -6)}.mts`];
  if (relTarget.endsWith(".d.cts")) return [`${relTarget.slice(0, -6)}.cts`];
  return [relTarget];
}

function tryResolvePackageTarget(
  pkgDir: string,
  rawTarget: string,
  subpath: string,
  realRoot: string,
  fromExt?: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  const clean = rawTarget.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) return null;
  const candidateTargets: string[] = [];
  const pushWithDts = (relPath: string) => {
    for (const expanded of normalizeDeclarationExt(relPath)) {
      if (!candidateTargets.includes(expanded)) candidateTargets.push(expanded);
    }
  };
  if (/^(?:dist|build|out|lib)\//.test(clean)) {
    const stripped = clean.replace(/^(?:dist|build|out|lib)\//, "");
    pushWithDts(`src/${stripped}`);
    pushWithDts(stripped);
  }
  pushWithDts(clean);
  if (subpath === "." && !clean.startsWith("src/")) pushWithDts(`src/${clean}`);
  for (const relTarget of candidateTargets) {
    const candBase = resolve(pkgDir, relTarget);
    const hit = tryResolveCandidateBase(candBase, relTarget, realRoot, fromExt, knownFiles);
    if (hit) return hit;
  }
  return null;
}

export function resolveWorkspacePackageImport(
  spec: string,
  packages: readonly WorkspacePackageEntry[],
  realRoot: string,
  fromExt?: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  for (const pkg of packages) {
    if (spec !== pkg.name && !spec.startsWith(`${pkg.name}/`)) continue;
    const subpath = spec === pkg.name ? "." : `./${spec.slice(pkg.name.length + 1)}`;
    if (subpath.split("/").includes("..")) return null;
    const candidateTargets: string[] = [];
    if (pkg.exports !== undefined) {
      candidateTargets.push(...resolvePackageExportsTargets(pkg.exports, subpath));
    } else if (subpath === ".") {
      for (const fallback of [pkg.module, pkg.main, pkg.types, "./src/index", "./index"]) {
        if (fallback && !candidateTargets.includes(fallback)) candidateTargets.push(fallback);
      }
    } else {
      const subRel = subpath.slice(2);
      candidateTargets.push(`./src/${subRel}`, `./${subRel}`);
    }
    for (const target of candidateTargets) {
      const hit = tryResolvePackageTarget(pkg.dir, target, subpath, realRoot, fromExt, knownFiles);
      if (hit) return hit;
    }
  }
  return null;
}
