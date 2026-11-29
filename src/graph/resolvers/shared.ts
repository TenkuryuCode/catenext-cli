import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DEFAULT_MAX_FILE_BYTES, isSafeRegularFileSync } from "../../workspace/index.js";

/**
 * Resolves a filesystem path to its realpath, falling back to `path.resolve` if unreadable.
 */
export function safeRealpathSync(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function importCandidates(base: string, spec: string, fromExt?: string): string[] {
  if (fromExt === ".py") {
    return [`${base}.py`, join(base, "__init__.py")];
  }
  const candidates = [base];
  if (spec.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (spec.endsWith(".jsx")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else if (spec.endsWith(".mjs")) {
    candidates.push(`${base.slice(0, -4)}.mts`);
  } else if (spec.endsWith(".cjs")) {
    candidates.push(`${base.slice(0, -4)}.cts`);
  }
  candidates.push(
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.vue`,
    `${base}.svelte`,
    `${base}.py`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.mts"),
    join(base, "index.cts"),
    join(base, "index.js"),
    join(base, "index.jsx"),
    join(base, "index.mjs"),
    join(base, "index.cjs"),
    join(base, "__init__.py"),
  );
  return candidates;
}

export function toRelInsideRoot(absRoot: string, candidate: string): string | null {
  const rel = relative(absRoot, candidate).replaceAll("\\", "/");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  return rel;
}

export function fileExistsInScope(
  candidate: string,
  absRoot: string,
  realRoot: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  const rel = toRelInsideRoot(absRoot, candidate);
  if (!rel) return null;
  const exists = knownFiles ? knownFiles.has(rel) : isSafeRegularFileSync(realRoot, candidate);
  return exists ? rel : null;
}

export function readBoundedSafeFileSync(
  realRoot: string,
  filePath: string,
  maxBytes = DEFAULT_MAX_FILE_BYTES,
): string | null {
  if (!isSafeRegularFileSync(realRoot, filePath)) return null;
  try {
    const stat = lstatSync(filePath);
    if (stat.size > maxBytes) return null;
    const raw = readFileSync(filePath, "utf8");
    if (Buffer.byteLength(raw, "utf8") > maxBytes) return null;
    return raw;
  } catch {
    return null;
  }
}

export function tryResolveCandidateBase(
  base: string,
  spec: string,
  realRoot: string,
  fromExt?: string,
  knownFiles?: ReadonlySet<string>,
): string | null {
  for (const candidate of importCandidates(base, spec, fromExt)) {
    const rel = toRelInsideRoot(realRoot, candidate);
    if (!rel) continue;
    const exists = knownFiles ? knownFiles.has(rel) : isSafeRegularFileSync(realRoot, candidate);
    if (exists) return rel;
  }
  return null;
}
