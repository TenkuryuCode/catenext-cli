import {
  briefText,
  REVIEW_CONTEXT_PACK_MAX_BYTES,
  type ReviewContextPack,
  type ReviewDetailPointers,
  type ReviewDiffMeta,
} from "@catenext/shared";
import { scrubText } from "../core/scrubber.js";
import type { LocalProject, LocalReview, LocalTask } from "../core/state.js";
import {
  boundReviewContextPack,
  extractReviewerSyncBoardExcerpt,
  type UnsizedReviewContextPack,
} from "./context-pack.js";
import {
  COMPACT_MAX_CHANGED_FILES,
  collectScopedDiffMeta,
  collectScopedDiffMetaAsync,
  DEFAULT_MAX_CHANGED_FILES,
} from "./diff-collector.js";

const DEFAULT_MAX_DECISIONS = 5;
const COMPACT_MAX_DECISIONS = 3;
const DEFAULT_EXCERPT_LIMIT = 600;
const COMPACT_EXCERPT_LIMIT = 240;

export function isStaleReviewCommit(options: {
  task: LocalTask;
  review: LocalReview;
  expectedHeadSha?: string;
}): boolean {
  const { task, review, expectedHeadSha } = options;
  if (expectedHeadSha !== undefined && expectedHeadSha !== review.ref.head_sha) {
    return true;
  }
  if (
    task.handoff?.last_commit_hash &&
    task.handoff.pull_request &&
    task.handoff.last_commit_hash !== review.ref.head_sha
  ) {
    return true;
  }
  return false;
}

export interface ReviewContextSnapshot {
  taskId: string;
  taskPersona: string | null;
  scopeFiles?: readonly string[];
  taskVerifyCommand?: string | null;
  docRefs?: readonly string[];
  gitBranch?: string;
  headSha: string;
  lastCommitHash: string;
  baseBranch: string;
  handoffFiles: readonly string[];
  handoffDecisions: readonly string[];
  verificationCommand: string | null;
  epicSummaryText?: string;
  syncBoardContent?: string;
  compact: boolean;
  maxBytes: number;
}

export function snapshotReviewContext(options: {
  project: LocalProject;
  task: LocalTask;
  review: LocalReview;
  compact?: boolean;
  maxBytes?: number;
}): ReviewContextSnapshot {
  const {
    project,
    task,
    review,
    compact = false,
    maxBytes = REVIEW_CONTEXT_PACK_MAX_BYTES,
  } = options;
  const headSha = review.ref.head_sha;
  const epic = project.epics.find((e) => e.id === task.epicId);
  const syncDoc = project.documents.find((d) => d.slug === "sync-board" && !d.archived_at);
  const gitBranch = task.handoff?.git_branch ?? task.branch?.name;

  return {
    taskId: task.id,
    taskPersona: task.persona,
    ...(task.scope_files ? { scopeFiles: [...task.scope_files] } : {}),
    ...(task.verify_command !== undefined ? { taskVerifyCommand: task.verify_command } : {}),
    ...(task.doc_refs?.length ? { docRefs: [...task.doc_refs] } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    headSha,
    lastCommitHash: task.handoff?.last_commit_hash ?? headSha,
    baseBranch: review.ref.base_branch,
    handoffFiles: [...(task.handoff?.files_modified ?? [])],
    handoffDecisions: [...(task.handoff?.key_decisions ?? [])],
    verificationCommand: task.handoff?.verification_command ?? null,
    ...(epic
      ? { epicSummaryText: `${epic.title}${epic.description ? `: ${epic.description}` : ""}` }
      : {}),
    ...(syncDoc ? { syncBoardContent: syncDoc.content } : {}),
    compact,
    maxBytes,
  };
}

function assembleReviewContextPack(
  snapshot: ReviewContextSnapshot,
  diffMeta: ReviewDiffMeta,
): ReviewContextPack {
  const {
    taskId,
    taskPersona,
    taskVerifyCommand: rawTaskVerifyCommand,
    docRefs,
    gitBranch: rawGitBranch,
    headSha,
    lastCommitHash,
    baseBranch,
    handoffDecisions: rawHandoffDecisions,
    verificationCommand: rawVerificationCommand,
    epicSummaryText,
    syncBoardContent,
    compact,
    maxBytes,
  } = snapshot;

  const rawDecisions = rawHandoffDecisions.map((d) => briefText(scrubText(d), compact ? 120 : 150));
  const maxDecisions = compact ? COMPACT_MAX_DECISIONS : DEFAULT_MAX_DECISIONS;
  const decisionsTruncated = rawDecisions.length > maxDecisions;
  const handoffDecisions = rawDecisions.slice(0, maxDecisions);

  const verificationCommand =
    rawVerificationCommand != null ? scrubText(rawVerificationCommand) : null;
  const taskVerifyCommand =
    rawTaskVerifyCommand !== undefined
      ? rawTaskVerifyCommand === null
        ? null
        : scrubText(rawTaskVerifyCommand)
      : undefined;

  const epicSummaryExcerpt = epicSummaryText
    ? briefText(scrubText(epicSummaryText), compact ? 140 : 240)
    : undefined;

  const syncBoardExcerpt = syncBoardContent
    ? extractReviewerSyncBoardExcerpt(
        syncBoardContent,
        taskId,
        taskPersona,
        compact ? COMPACT_EXCERPT_LIMIT : DEFAULT_EXCERPT_LIMIT,
      )
    : undefined;

  const gitBranch = rawGitBranch ? scrubText(rawGitBranch) : undefined;
  const safeBaseBranch = scrubText(baseBranch);
  const diffBaseRef = diffMeta.base_ref ? scrubText(diffMeta.base_ref) : safeBaseBranch;

  const detailPointers: ReviewDetailPointers = {
    git_diff_command: `git diff ${diffBaseRef}...${headSha} --`,
    git_show_stat_command: `git show --stat ${headSha}`,
    ...(docRefs?.length ? { doc_refs: docRefs.map((ref) => scrubText(ref)) } : {}),
    mcp_tools: compact
      ? ["get_document (section)", "search_context (code)"]
      : [
          "get_document (outline_only: true or section)",
          'search_context (sources: ["code", "document"])',
          "graph_neighbors (paths)",
        ],
  };

  const unsized: UnsizedReviewContextPack = {
    task_id: taskId,
    reviewed_commit_sha: headSha,
    head_sha: headSha,
    last_commit_hash: lastCommitHash,
    base_branch: safeBaseBranch,
    ...(gitBranch ? { git_branch: gitBranch } : {}),
    diff_meta: diffMeta,
    handoff_decisions: handoffDecisions,
    verification_command: verificationCommand,
    ...(taskVerifyCommand !== undefined ? { task_verify_command: taskVerifyCommand } : {}),
    ...(epicSummaryExcerpt ? { epic_summary_excerpt: epicSummaryExcerpt } : {}),
    ...(syncBoardExcerpt ? { sync_board_excerpt: syncBoardExcerpt } : {}),
    detail_pointers: detailPointers,
    ...(diffMeta.files_truncated || decisionsTruncated ? { truncated: true as const } : {}),
  };

  return boundReviewContextPack(unsized, maxBytes);
}

export async function buildReviewContextPackFromSnapshot(
  snapshot: ReviewContextSnapshot,
  repoRoot: string,
): Promise<ReviewContextPack> {
  const diffMeta = await collectScopedDiffMetaAsync({
    repoRoot,
    baseBranch: snapshot.baseBranch,
    headSha: snapshot.headSha,
    handoffFiles: snapshot.handoffFiles,
    scopeFiles: snapshot.scopeFiles,
    maxFiles: snapshot.compact ? COMPACT_MAX_CHANGED_FILES : DEFAULT_MAX_CHANGED_FILES,
    taskId: snapshot.taskId,
  });
  return assembleReviewContextPack(snapshot, diffMeta);
}

export function buildReviewContextPackFromSnapshotSync(
  snapshot: ReviewContextSnapshot,
  repoRoot: string,
): ReviewContextPack {
  const diffMeta = collectScopedDiffMeta({
    repoRoot,
    baseBranch: snapshot.baseBranch,
    headSha: snapshot.headSha,
    handoffFiles: snapshot.handoffFiles,
    scopeFiles: snapshot.scopeFiles,
    maxFiles: snapshot.compact ? COMPACT_MAX_CHANGED_FILES : DEFAULT_MAX_CHANGED_FILES,
    taskId: snapshot.taskId,
  });
  return assembleReviewContextPack(snapshot, diffMeta);
}

export function buildReviewContextPack(options: {
  repoRoot: string;
  project: LocalProject;
  task: LocalTask;
  review: LocalReview;
  compact?: boolean;
  maxBytes?: number;
}): ReviewContextPack {
  return buildReviewContextPackFromSnapshotSync(snapshotReviewContext(options), options.repoRoot);
}
