import type { ReviewChangedFile, ReviewDiffMeta } from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import { getCachedRawDiff, setCachedRawDiff } from "./diff-cache.js";
import {
  buildGitDiffArgs,
  isSafeGitRef,
  isValidHeadSha,
  parseGitDiffZ,
  resolveGitMergeBase,
  resolveGitMergeBaseAsync,
  resolveGitRootAsync,
  resolveGitRootSync,
  runGitReadOnly,
  runGitReadOnlyAsync,
} from "./git-diff.js";
import { evaluateScopeDrift, matchesScopePattern, sanitizeSafeRepoRelPath } from "./scope-drift.js";

export const DEFAULT_MAX_CHANGED_FILES = 15;
export const COMPACT_MAX_CHANGED_FILES = 5;

function finalizeScopedDiffMeta(options: {
  source: ReviewDiffMeta["source"];
  baseRef?: string;
  rawFiles: readonly ReviewChangedFile[];
  additions: number;
  deletions: number;
  handoffFiles: readonly string[];
  scopeFiles?: readonly string[];
  maxFiles: number;
}): ReviewDiffMeta {
  const { source, baseRef, handoffFiles, scopeFiles, maxFiles, additions, deletions } = options;
  let rawFiles = options.rawFiles.map((file) => ({ ...file }));

  const safeHandoffPaths = [
    ...new Set(
      handoffFiles
        .map(sanitizeSafeRepoRelPath)
        .filter((filePath): filePath is string => filePath !== null),
    ),
  ];

  if (source === "handoff_only") {
    rawFiles = safeHandoffPaths.map((path) => ({
      path,
      status: "handoff" as const,
      additions: 0,
      deletions: 0,
    }));
  }

  const allChangedPaths = rawFiles.length > 0 ? rawFiles.map((f) => f.path) : safeHandoffPaths;
  const scopeDrift = evaluateScopeDrift(allChangedPaths, scopeFiles);

  const annotatedFiles = rawFiles.map((file) => {
    if (!scopeFiles || scopeFiles.length === 0) return file;
    const inScope = scopeFiles.some((scope) => matchesScopePattern(file.path, scope));
    return { ...file, in_scope: inScope };
  });

  const filesTruncated = annotatedFiles.length > maxFiles;
  const changedFiles = annotatedFiles.slice(0, maxFiles).map((file) => ({
    ...file,
    path: scrubText(file.path),
    ...(file.previous_path !== undefined ? { previous_path: scrubText(file.previous_path) } : {}),
  }));
  const scrubbedBaseRef = baseRef ? scrubText(baseRef) : undefined;
  const scrubbedScopeDrift = scopeDrift
    ? {
        scope_files: scopeDrift.scope_files.map((entry) => scrubText(entry)),
        in_scope_files: scopeDrift.in_scope_files.map((entry) => scrubText(entry)),
        out_of_scope_files: scopeDrift.out_of_scope_files.map((entry) => scrubText(entry)),
        untouched_scope_files: scopeDrift.untouched_scope_files.map((entry) => scrubText(entry)),
        drift_detected: scopeDrift.drift_detected,
      }
    : undefined;

  return {
    source,
    ...(scrubbedBaseRef ? { base_ref: scrubbedBaseRef } : {}),
    total_files: annotatedFiles.length,
    additions,
    deletions,
    changed_files: changedFiles,
    ...(filesTruncated ? { files_truncated: true } : {}),
    ...(scrubbedScopeDrift ? { scope_drift: scrubbedScopeDrift } : {}),
  };
}

export function collectScopedDiffMeta(options: {
  repoRoot: string;
  baseBranch: string;
  headSha: string;
  handoffFiles: readonly string[];
  scopeFiles?: readonly string[];
  maxFiles?: number;
  taskId?: string;
}): ReviewDiffMeta {
  const {
    repoRoot,
    baseBranch,
    headSha,
    handoffFiles,
    scopeFiles,
    maxFiles = DEFAULT_MAX_CHANGED_FILES,
    taskId,
  } = options;

  let rawFiles: readonly ReviewChangedFile[] = [];
  let source: ReviewDiffMeta["source"] = "handoff_only";
  let baseRef: string | undefined;
  let additions = 0;
  let deletions = 0;

  const realRoot = isValidHeadSha(headSha) ? resolveGitRootSync(repoRoot) : null;
  if (realRoot) {
    const cached = getCachedRawDiff(taskId, headSha, realRoot, baseBranch);
    if (cached) {
      rawFiles = cached.rawFiles;
      additions = cached.additions;
      deletions = cached.deletions;
      source = "git_diff";
      baseRef = cached.baseRef;
    } else if (isSafeGitRef(baseBranch)) {
      const mergeBase = resolveGitMergeBase(realRoot, baseBranch, headSha);
      const diffOut = runGitReadOnly(realRoot, buildGitDiffArgs(mergeBase, headSha));
      if (diffOut !== null) {
        const parsed = parseGitDiffZ(diffOut, realRoot);
        rawFiles = parsed.files;
        additions = parsed.additions;
        deletions = parsed.deletions;
        source = "git_diff";
        baseRef = mergeBase ?? baseBranch;
        setCachedRawDiff(taskId, headSha, {
          realRoot,
          baseBranch,
          baseRef,
          rawFiles: parsed.files.map((f) => ({ ...f })),
          additions,
          deletions,
        });
      }
    }
  }

  return finalizeScopedDiffMeta({
    source,
    baseRef,
    rawFiles,
    additions,
    deletions,
    handoffFiles,
    scopeFiles,
    maxFiles,
  });
}

export async function collectScopedDiffMetaAsync(options: {
  repoRoot: string;
  baseBranch: string;
  headSha: string;
  handoffFiles: readonly string[];
  scopeFiles?: readonly string[];
  maxFiles?: number;
  taskId?: string;
}): Promise<ReviewDiffMeta> {
  const {
    repoRoot,
    baseBranch,
    headSha,
    handoffFiles,
    scopeFiles,
    maxFiles = DEFAULT_MAX_CHANGED_FILES,
    taskId,
  } = options;

  let rawFiles: readonly ReviewChangedFile[] = [];
  let source: ReviewDiffMeta["source"] = "handoff_only";
  let baseRef: string | undefined;
  let additions = 0;
  let deletions = 0;

  const realRoot = isValidHeadSha(headSha) ? await resolveGitRootAsync(repoRoot) : null;
  if (realRoot) {
    const cached = getCachedRawDiff(taskId, headSha, realRoot, baseBranch);
    if (cached) {
      rawFiles = cached.rawFiles;
      additions = cached.additions;
      deletions = cached.deletions;
      source = "git_diff";
      baseRef = cached.baseRef;
    } else if (isSafeGitRef(baseBranch)) {
      const mergeBase = await resolveGitMergeBaseAsync(realRoot, baseBranch, headSha);
      const diffOut = await runGitReadOnlyAsync(realRoot, buildGitDiffArgs(mergeBase, headSha));
      if (diffOut !== null) {
        const parsed = parseGitDiffZ(diffOut, realRoot);
        rawFiles = parsed.files;
        additions = parsed.additions;
        deletions = parsed.deletions;
        source = "git_diff";
        baseRef = mergeBase ?? baseBranch;
        setCachedRawDiff(taskId, headSha, {
          realRoot,
          baseBranch,
          baseRef,
          rawFiles: parsed.files.map((f) => ({ ...f })),
          additions,
          deletions,
        });
      }
    }
  }

  return finalizeScopedDiffMeta({
    source,
    baseRef,
    rawFiles,
    additions,
    deletions,
    handoffFiles,
    scopeFiles,
    maxFiles,
  });
}
