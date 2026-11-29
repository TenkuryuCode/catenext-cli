import type { ReviewChangedFile } from "@catenext/shared";

export const REVIEW_DIFF_CACHE_MAX_ENTRIES = 64;

export interface CachedRawGitDiff {
  realRoot: string;
  baseBranch: string;
  baseRef: string;
  rawFiles: readonly ReviewChangedFile[];
  additions: number;
  deletions: number;
}

const reviewDiffCache = new Map<string, CachedRawGitDiff>();

export function clearReviewContextCache(): void {
  reviewDiffCache.clear();
}

export function getReviewContextCacheSize(): number {
  return reviewDiffCache.size;
}

function makeDiffCacheKey(taskId: string, headSha: string): string {
  return `${taskId}\0${headSha.toLowerCase()}`;
}

export function getCachedRawDiff(
  taskId: string | undefined,
  headSha: string,
  realRoot: string,
  baseBranch: string,
): CachedRawGitDiff | undefined {
  if (!taskId) return undefined;
  const key = makeDiffCacheKey(taskId, headSha);
  const entry = reviewDiffCache.get(key);
  if (!entry) return undefined;
  if (entry.realRoot !== realRoot || entry.baseBranch !== baseBranch) {
    reviewDiffCache.delete(key);
    return undefined;
  }
  // Refresh LRU order.
  reviewDiffCache.delete(key);
  reviewDiffCache.set(key, entry);
  return entry;
}

export function setCachedRawDiff(
  taskId: string | undefined,
  headSha: string,
  entry: CachedRawGitDiff,
): void {
  if (!taskId) return;
  const key = makeDiffCacheKey(taskId, headSha);
  if (reviewDiffCache.has(key)) {
    reviewDiffCache.delete(key);
  } else if (reviewDiffCache.size >= REVIEW_DIFF_CACHE_MAX_ENTRIES) {
    const oldest = reviewDiffCache.keys().next().value;
    if (oldest !== undefined) reviewDiffCache.delete(oldest);
  }
  reviewDiffCache.set(key, entry);
}
