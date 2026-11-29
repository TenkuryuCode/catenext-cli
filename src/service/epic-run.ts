import type { McpToolOutput } from "@catenext/shared";
import type { z } from "zod";
import { scrubText } from "../core/scrubber.js";
import { allowsRepo, type LocalTask } from "../core/state.js";
import { localCommit } from "../epic-run/git.js";
import {
  assertIntegration,
  type EpicRun,
  integrationBranch,
  previewRun,
  readRun,
  runBranch,
  runIssue,
  runTaskChanges,
} from "../epic-run/index.js";
import { reviseTask } from "../review/workflow.js";
import { claimable } from "./lease.js";
import { findPersona } from "./personas.js";
import {
  fail,
  LocalServiceError,
  type Parsed,
  requireEpicRunField,
  type WorkflowContext,
} from "./types.js";

function pauseRun(run: EpicRun, reason: string) {
  run.status = "PAUSED";
  run.reason = reason;
  delete run.ready_head;
}

export function startEpicRun(
  wf: WorkflowContext,
  plan: EpicRun["plan"],
  snapshot: string,
  approvePlan: (taskId: string) => void,
): EpicRun {
  for (const { id } of plan.tasks) {
    const task = wf.tasks.get(id) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
    if (task.status === "DRAFT") approvePlan(id);
    wf.recordEvent({
      task_id: id,
      event: "epic_run_start",
      actor: "human",
      detail: { epic_id: plan.epic_id, snapshot },
    });
  }
  return {
    plan,
    snapshot,
    authorized_at: wf.iso,
    status: "RUNNING",
    reviews: [],
    verification: [],
  };
}

export function advanceEpicRun(
  wf: WorkflowContext,
  run: EpicRun,
  options: Exclude<
    z.output<typeof import("../epic-run/index.js").epicRunAction>,
    { action: "preview" | "start" }
  >,
) {
  if (options.action === "close") {
    if (run.plan.tasks.some(({ id }) => wf.tasks.get(id)?.lease))
      fail("run_state", "Release held task leases before closing the run.");
    run.status = "CLOSED";
    return;
  }
  if (run.status === "CLOSED") return;
  if (options.action === "pause") {
    pauseRun(run, options.reason);
    return;
  }
  const issue = runIssue(run, wf.project, wf.db, wf.config.project_id);
  if (issue) {
    pauseRun(run, issue);
    return;
  }
  if (run.status === "READY_FOR_PR") {
    try {
      if (localCommit(wf.root, integrationBranch(run.plan.epic_id)) !== run.ready_head) {
        pauseRun(run, "Verified integration branch moved.");
      }
    } catch {
      pauseRun(run, "Verified integration branch is missing or unreadable.");
    }
    return;
  }
  if (options.action === "resume") return;
  if (options.action === "verify") {
    if (run.verification.some(({ attempt }) => attempt === options.attempt)) return;
    try {
      assertIntegration(wf.root, run, wf.project, options.path, options.head);
    } catch (error) {
      if (!(error instanceof LocalServiceError) || !["run_scope", "run_risk"].includes(error.code))
        throw error;
      pauseRun(run, error.message);
      return;
    }
    run.verification.push({
      attempt: options.attempt,
      head: options.head,
      result: options.result,
      at: wf.iso,
    });
    if (options.result === "pass") {
      run.status = "READY_FOR_PR";
      run.ready_head = options.head;
    } else if (run.verification.filter(({ result }) => result === "fail").length >= 2) {
      pauseRun(run, "Integration verification failed twice.");
    }
    return;
  }
  const task =
    wf.tasks.get(options.task) ?? fail("not_found", "Task tidak ditemukan di proyek ini.");
  if (!run.plan.tasks.some(({ id }) => id === task.id))
    fail("run_scope", "Task is outside run scope.");
  const reviewer = findPersona(wf.project, options.reviewer);
  if (
    reviewer.role !== "reviewer" ||
    reviewer.alias === task.persona ||
    !allowsRepo(reviewer, wf.repo)
  ) {
    fail("reviewer_required", "An independent reviewer persona for this repo is required.");
  }
  const previous = run.reviews.findLast(({ task: id }) => id === task.id);
  if (
    previous?.head === options.head &&
    previous.decision === options.decision &&
    previous.feedback === options.feedback &&
    previous.reviewer === options.reviewer &&
    (previous.revision === task.revision ||
      (previous.decision === "request_changes" && previous.revision + 1 === task.revision))
  )
    return;
  if (task.status !== "NEEDS_REVIEW" || task.handoff?.last_commit_hash !== options.head) {
    fail("run_review", "Review must target current NEEDS_REVIEW handoff and its exact commit.");
  }
  try {
    runTaskChanges(wf.root, run, wf.project, task, options.head);
  } catch (error) {
    if (!(error instanceof LocalServiceError) || !["run_scope", "run_risk"].includes(error.code))
      throw error;
    pauseRun(run, error.message);
    return;
  }
  const revision = task.revision;
  if (options.decision === "request_changes") {
    if (revision >= 2) pauseRun(run, `Task ${task.id} reached its two-revision limit.`);
    else reviseTask(task, wf.tasks.values(), options.feedback, wf.iso);
  } else if (previous?.revision === revision && previous.head === options.head) {
    fail(
      "run_review",
      "Acceptance is already recorded for this handoff. Request changes to supersede it.",
    );
  }
  run.reviews.push({
    task: task.id,
    head: options.head,
    reviewer: options.reviewer,
    decision: options.decision,
    feedback: options.feedback,
    revision,
    at: wf.iso,
  });
  wf.dirty();
  wf.recordEvent({
    task_id: task.id,
    event: "epic_run_review",
    actor: options.reviewer,
    note: options.feedback,
    detail: {
      source: "delegated_review",
      decision: options.decision,
      head: options.head,
      revision,
      to: task.status,
    },
  });
}

export function runView(wf: WorkflowContext, run: EpicRun) {
  const readyByDeps = (task: LocalTask) =>
    claimable(task) && task.dependencies.every((id) => wf.tasks.get(id)?.status === "DONE");
  const tasks = run.plan.tasks.map(({ id }) => wf.tasks.get(id));
  const busy = tasks.filter((task) => task?.lease).length;
  const slots = Math.max(0, 2 - busy);
  const eligible =
    run.status === "RUNNING"
      ? tasks.flatMap((task) => (task && readyByDeps(task) ? [task.id] : [])).slice(0, slots)
      : [];
  return {
    ...run,
    integration_branch: integrationBranch(run.plan.epic_id),
    host_mode: "stepped" as const,
    unattended_supported: false,
    eligible,
    tasks: run.plan.tasks.map(({ id }, index) => ({
      id,
      status: tasks[index]?.status ?? null,
      revision: tasks[index]?.revision ?? null,
      branch: runBranch(run.plan.epic_id, id),
      head: tasks[index]?.handoff?.last_commit_hash ?? null,
    })),
  };
}

export function handleEpicRun(
  wf: WorkflowContext,
  input: Parsed<"epic_run">,
  approvePlan: (taskId: string) => void,
): McpToolOutput<"epic_run"> {
  if (input.action === "preview") {
    const base = requireEpicRunField(input.base, "preview butuh base branch.");
    const check = requireEpicRunField(input.check, "preview butuh check command.");
    if (scrubText(check) !== check) {
      fail("invalid_input", "Verification command must not contain credentials.");
    }
    return previewRun(wf.root, wf.config, wf.project, wf.db, input.epic_id, {
      base,
      check,
    });
  }

  let run = readRun(wf.db, wf.config.project_id, input.epic_id);
  if (run && run.plan.repo !== wf.config.repo_name) {
    fail("wrong_repo", "Run belongs to another repo.");
  }

  if (input.action === "start") {
    const base = requireEpicRunField(input.base, "start butuh base branch.");
    const check = requireEpicRunField(input.check, "start butuh check command.");
    const snapshot = requireEpicRunField(input.snapshot, "start butuh snapshot dari preview.");
    if (scrubText(check) !== check) {
      fail("invalid_input", "Verification command must not contain credentials.");
    }
    if (run) {
      if (
        run.snapshot === snapshot &&
        run.plan.base === base &&
        run.plan.check === check &&
        run.status !== "CLOSED"
      ) {
        return runView(wf, run);
      }
      fail("run_state", "Epic already has a local run. Start a new epic for a new authorization.");
    }
    if (
      wf.db
        .prepare("SELECT 1 FROM epic_runs WHERE project_id = ? AND repo = ? AND closed = 0")
        .get(wf.config.project_id, wf.config.repo_name)
    ) {
      fail("run_state", "Close the existing local run before starting another in this repo.");
    }
    const preview = previewRun(wf.root, wf.config, wf.project, wf.db, input.epic_id, {
      base,
      check,
    });
    if (snapshot !== preview.snapshot) {
      fail("stale_approval", "Plan changed since preview. Request fresh confirmation.");
    }
    run = startEpicRun(wf, preview.plan, preview.snapshot, approvePlan);
    wf.pushRun(run);
    return runView(wf, run);
  }

  if (!run) fail("not_found", "No local run for this epic.");
  const before = JSON.stringify(run);
  if (input.action === "pause") {
    const reason = requireEpicRunField(input.reason, "pause butuh reason.");
    advanceEpicRun(wf, run, { action: "pause", reason: scrubText(reason) });
  } else if (input.action === "resume") {
    advanceEpicRun(wf, run, { action: "resume" });
  } else {
    advanceEpicRun(wf, run, { action: "close" });
  }
  if (before !== JSON.stringify(run)) wf.pushRun(run);
  return runView(wf, run);
}
