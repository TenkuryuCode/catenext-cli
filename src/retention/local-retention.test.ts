import { randomUUID } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CatenextConfigSchema } from "@catenext/shared";
import { expect, it } from "vitest";
import type { LocalEpic, LocalTask } from "../core/state.js";
import { openDatabaseAt } from "../db/open.js";
import { emptyExtendedProject, loadProject, saveProject } from "../db/project-codec.js";
import { EPIC_SUMMARY_FTS_SQL, SCHEMA_SQL } from "../db/schema.js";
import { isConsistent } from "../db/store.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  archiveDoneEpicsInProject,
  archiveEpicInProject,
  filterVisibleTasks,
  gcProject,
  restoreEpicInProject,
  upsertVersionedEpicSummary,
} from "./index.js";

function sidecarBytes(dbPath: string, suffix: "-wal" | "-shm"): number {
  try {
    return statSync(`${dbPath}${suffix}`).size;
  } catch {
    return 0;
  }
}

function walBytes(dbPath: string): number {
  return sidecarBytes(dbPath, "-wal");
}

/** Main file + WAL + SHM, matching how gcProject measures on-disk size. */
function diskBytes(dbPath: string): number {
  return statSync(dbPath).size + walBytes(dbPath) + sidecarBytes(dbPath, "-shm");
}

it("previews without mutation and restores retained records", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(SCHEMA_SQL);
    const p = emptyExtendedProject();
    const epic = { id: randomUUID(), title: "Retention", description: null };
    p.epics.push(epic);
    const t: LocalTask = {
      id: randomUUID(),
      epicId: epic.id,
      title: "test",
      status: "DONE",
      dependencies: [],
      target: null,
      instruction: "test",
      role: null,
      persona: null,
      position: 0,
      requiresApproval: true,
      stale: false,
      revision: 0,
      handoff: {
        files_modified: [],
        key_decisions: ["keep history"],
        notes_for_next_agent: "verified",
        verification_command: null,
        git_branch: "feature",
        last_commit_hash: "1234567",
      },
    };
    p.tasks.push(t);
    saveProject(db, "p", p);
    const before = structuredClone(t);
    db.prepare(
      "INSERT INTO task_events(project_id,task_id,event,actor,created_at) VALUES (?,?,?,?,?)",
    ).run("p", t.id, "approve", "human", new Date().toISOString());
    db.exec("PRAGMA query_only=ON");
    const preview = archiveEpicInProject(db, "p", p, epic.id, { dry_run: true });
    expect(preview.counts.task_count).toBe(1);
    expect(preview.counts).toEqual({ task_count: 1, handoff_count: 1, event_count: 1 });
    expect(t).toEqual(before);
    db.exec("PRAGMA query_only=OFF");
    t.lease = {
      id: randomUUID(),
      repo: "test",
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    expect(() => archiveEpicInProject(db, "p", p, epic.id)).toThrow(/lease/);
    delete t.lease;
    p.tasks.push({
      ...t,
      id: randomUUID(),
      epicId: randomUUID(),
      status: "TODO",
      dependencies: [t.id],
    });
    expect(() => archiveEpicInProject(db, "p", p, epic.id)).toThrow(/lintas-epic/);
    p.tasks.pop();
    t.status = "TODO";
    expect(() => archiveEpicInProject(db, "p", p, epic.id)).toThrow();
    t.status = "DONE";
    const summary = upsertVersionedEpicSummary(epic, p.tasks, {
      overview: "猫".repeat(600),
      outcomes: ["猫".repeat(200)],
    });
    expect(summary.byte_length).toBe(Buffer.byteLength(JSON.stringify(summary)));
    expect(summary.byte_length).toBeLessThanOrEqual(2048);
    archiveEpicInProject(db, "p", p, epic.id);
    saveProject(db, "p", p);
    const loaded = loadProject(db, "p");
    expect(filterVisibleTasks(loaded.tasks, loaded.epics)).toEqual([]);
    restoreEpicInProject(loaded, epic.id);
    expect(db.prepare("SELECT event FROM task_events").all()).toEqual([{ event: "approve" }]);
    expect(loaded.tasks).toEqual([before]);
    expect(loaded.epics[0]?.summary).toEqual(summary);
  } finally {
    db.close();
  }
});

function makeDoneTask(epicId: string, title: string): LocalTask {
  return {
    id: randomUUID(),
    epicId,
    title,
    status: "DONE",
    dependencies: [],
    target: null,
    instruction: `Detailed instruction for ${title} ${"x".repeat(200)}`,
    role: null,
    persona: null,
    position: 0,
    requiresApproval: true,
    stale: false,
    revision: 0,
    scope_files: ["apps/cli/src/local-retention.ts"],
    feedback: "Minor nit fixed",
    integrated_commit: {
      sha: "abc1234",
      branch: "catenext/test",
    },
    handoff: {
      files_modified: ["apps/cli/src/local-retention.ts"],
      key_decisions: [`Decision for ${title}`],
      notes_for_next_agent: `Completed ${title} ${"y".repeat(200)}`,
      verification_command: "npx vitest run",
      git_branch: "catenext/test",
      last_commit_hash: "abc1234",
    },
  };
}

it("archiveDoneEpicsInProject keeps newest N eligible DONE epics, skips blocked, and supports dry_run", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(SCHEMA_SQL);
    db.exec(EPIC_SUMMARY_FTS_SQL);
    const p = emptyExtendedProject();
    const epicOldest: LocalEpic = { id: randomUUID(), title: "Oldest Done", description: null };
    const epicMiddle: LocalEpic = { id: randomUUID(), title: "Middle Done", description: null };
    const epicNewest: LocalEpic = { id: randomUUID(), title: "Newest Done", description: null };
    const epicBlocked: LocalEpic = { id: randomUUID(), title: "Blocked Done", description: null };
    const epicActive: LocalEpic = { id: randomUUID(), title: "Active Epic", description: null };
    p.epics.push(epicOldest, epicMiddle, epicNewest, epicBlocked, epicActive);

    const tOldest = makeDoneTask(epicOldest.id, "t-oldest");
    const tMiddle = makeDoneTask(epicMiddle.id, "t-middle");
    const tNewest = makeDoneTask(epicNewest.id, "t-newest");
    const tBlocked = makeDoneTask(epicBlocked.id, "t-blocked");
    const tActive: LocalTask = {
      ...makeDoneTask(epicActive.id, "t-active"),
      status: "TODO",
      dependencies: [tBlocked.id],
    };
    delete tActive.handoff;
    p.tasks.push(tOldest, tMiddle, tNewest, tBlocked, tActive);
    saveProject(db, "p", p);

    const insertEvent = db.prepare(
      "INSERT INTO task_events(project_id,task_id,event,actor,created_at) VALUES (?,?,?,?,?)",
    );
    insertEvent.run("p", tOldest.id, "done", "be", "2026-11-01T00:00:00.000Z");
    insertEvent.run("p", tMiddle.id, "done", "be", "2026-11-10T00:00:00.000Z");
    insertEvent.run("p", tNewest.id, "done", "be", "2026-11-20T00:00:00.000Z");

    db.exec("PRAGMA query_only=ON");
    const dry = archiveDoneEpicsInProject(db, "p", p, { keep: 2, dry_run: true });
    expect(dry.dry_run).toBe(true);
    expect(dry.kept_epic_ids).toEqual([epicNewest.id, epicMiddle.id]);
    expect(dry.archived_epics.map((e) => e.epic_id)).toEqual([epicOldest.id]);
    expect(dry.skipped_epics.map((e) => e.epic_id)).toEqual([epicBlocked.id]);
    expect(epicOldest.archived_at).toBeUndefined();
    db.exec("PRAGMA query_only=OFF");

    const applied = archiveDoneEpicsInProject(db, "p", p, { keep: 2, dry_run: false });
    expect(applied.archived_epics.map((e) => e.epic_id)).toEqual([epicOldest.id]);
    expect(epicOldest.archived_at).toBeTruthy();
    expect(epicOldest.summary).toBeTruthy();
    expect(epicMiddle.archived_at).toBeUndefined();
    expect(epicNewest.archived_at).toBeUndefined();
    expect(epicBlocked.archived_at).toBeUndefined();
    saveProject(db, "p", p);

    const ftsRows = db
      .prepare("SELECT epic_id FROM epic_summary_fts WHERE epic_summary_fts MATCH ?")
      .all("Oldest") as Array<{ epic_id: string }>;
    expect(ftsRows.map((r) => r.epic_id)).toEqual([epicOldest.id]);
  } finally {
    db.close();
  }
});

it("gcProject compacts archived DONE tasks, preserves milestones/docs/summaries, purges orphan embeddings, and vacuums", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catenext-gc-"));
  const dbPath = join(dir, "catenext.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec(SCHEMA_SQL);
    const p = emptyExtendedProject();
    const epicArchived = { id: randomUUID(), title: "Archived With Summary", description: null };
    const epicActive = { id: randomUUID(), title: "Active Epic", description: null };
    p.epics.push(epicArchived, epicActive);

    p.documents.push({
      slug: "keep-doc",
      title: "Keep Doc",
      kind: "decision",
      version: 1,
      updated_by: "scribe",
      updated_at: "2026-11-29T00:00:00.000Z",
      size: 12,
      content: "Important doc",
    });

    const tArchived = makeDoneTask(epicArchived.id, "archived-done-task");
    const tActive = makeDoneTask(epicActive.id, "active-done-task");
    p.tasks.push(tArchived, tActive);

    archiveEpicInProject(db, "p", p, epicArchived.id);
    saveProject(db, "p", p);

    const insertEvent = db.prepare(
      "INSERT INTO task_events(project_id,task_id,event,actor,created_at) VALUES (?,?,?,?,?)",
    );
    for (const ev of ["created", "approve", "done", "archived", "claim", "handoff"]) {
      insertEvent.run("p", tArchived.id, ev, "be", "2026-11-29T00:00:00.000Z");
    }
    insertEvent.run("p", tActive.id, "claim", "be", "2026-11-29T00:00:00.000Z");

    db.prepare(
      "INSERT INTO code_search_files(project_id,path,sha256,mtime_ms,content) VALUES (?,?,?,?,?)",
    ).run("p", "src/alive.ts", "sha1", 1, "export const a = 1;");
    const vec = Buffer.from(new Float32Array([0.1, 0.2]).buffer);
    const insertEmb = db.prepare(
      "INSERT INTO embedding_chunks(project_id,source_kind,source_key,sha256,model,dims,vector,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    );
    insertEmb.run("p", "code", "src/alive.ts#0", "s1", "m1", 2, vec, "2026-11-29T00:00:00.000Z");
    insertEmb.run("p", "code", "src/deleted.ts#0", "s2", "m1", 2, vec, "2026-11-29T00:00:00.000Z");
    insertEmb.run("p", "document", "missing-doc", "s3", "m1", 2, vec, "2026-11-29T00:00:00.000Z");
    insertEmb.run("p", "document", "keep-doc", "s4", "m1", 2, vec, "2026-11-29T00:00:00.000Z");
    insertEmb.run(
      "p",
      "code",
      "src/alive.ts#0",
      "s1",
      "old-model",
      2,
      vec,
      "2026-11-29T00:00:00.000Z",
    );

    db.exec("PRAGMA query_only=ON");
    const dry = gcProject(db, "p", {
      dry_run: true,
      compact_history: true,
      active_embedding_model: "m1",
      db_file_path: dbPath,
    });
    expect(dry.compacted_task_count).toBe(1);
    expect(dry.deleted_task_events_count).toBe(2);
    expect(dry.purged_embedding_chunks_count).toBe(3);
    expect(dry.vacuumed).toBe(false);
    expect(dry.reclaimed_bytes).toBe(0);
    expect(dry.estimated_reclaimed_bytes).toBeGreaterThan(0);
    db.exec("PRAGMA query_only=OFF");

    const res = gcProject(db, "p", {
      dry_run: false,
      compact_history: true,
      active_embedding_model: "m1",
      db_file_path: dbPath,
    });
    expect(res.compacted_task_count).toBe(1);
    expect(res.deleted_task_events_count).toBe(2);
    expect(res.purged_embedding_chunks_count).toBe(3);
    expect(res.vacuumed).toBe(true);
    expect(res.before_bytes).toBeGreaterThan(0);
    expect(res.after_bytes).toBeGreaterThan(0);
    // VACUUM in WAL mode must be checkpointed before measuring: otherwise the rebuilt database
    // sits in the -wal sidecar and after_bytes double-counts it (main file + full WAL copy).
    expect(walBytes(dbPath)).toBe(0);
    expect(res.after_bytes).toBe(statSync(dbPath).size);
    // Real run: the estimate field mirrors the measured reclaim.
    expect(res.estimated_reclaimed_bytes).toBe(res.reclaimed_bytes);
    expect(res.reclaimed_bytes).toBe(
      Math.max(0, (res.before_bytes as number) - (res.after_bytes as number)),
    );

    const archivedRow = db
      .prepare(
        "SELECT id, epic_id, title, status, archived_at, instruction, handoff_json, review_json, feedback, scope_files_json, integrated_commit_json FROM tasks WHERE id = ?",
      )
      .get(tArchived.id) as Record<string, unknown>;
    expect(archivedRow.title).toBe("archived-done-task");
    expect(archivedRow.status).toBe("DONE");
    expect(archivedRow.archived_at).toBeTruthy();
    expect(archivedRow.instruction).toBe("");
    expect(archivedRow.handoff_json).toBeNull();
    expect(archivedRow.review_json).toBeNull();
    expect(archivedRow.feedback).toBeNull();
    expect(archivedRow.scope_files_json).toBeNull();
    expect(archivedRow.integrated_commit_json).toBeTruthy();

    const activeRow = db
      .prepare("SELECT instruction, handoff_json FROM tasks WHERE id = ?")
      .get(tActive.id) as { instruction: string; handoff_json: string | null };
    expect(activeRow.instruction).toContain("active-done-task");
    expect(activeRow.handoff_json).toBeTruthy();

    const remainingEvents = (
      db
        .prepare("SELECT event FROM task_events WHERE task_id = ? ORDER BY id")
        .all(tArchived.id) as Array<{ event: string }>
    ).map((r) => r.event);
    expect(remainingEvents).toEqual(["created", "approve", "done", "archived"]);

    const activeEvents = db
      .prepare("SELECT event FROM task_events WHERE task_id = ?")
      .all(tActive.id) as Array<{ event: string }>;
    expect(activeEvents).toEqual([{ event: "claim" }]);

    const remainingChunks = db
      .prepare("SELECT source_kind, source_key, model FROM embedding_chunks ORDER BY source_key")
      .all() as Array<{ source_kind: string; source_key: string; model: string }>;
    expect(remainingChunks).toEqual([
      { source_kind: "document", source_key: "keep-doc", model: "m1" },
      { source_kind: "code", source_key: "src/alive.ts#0", model: "m1" },
    ]);

    // Compacted project must still pass consistency checks when loaded.
    const reloaded = loadProject(db, "p");
    expect(isConsistent(reloaded)).toBe(true);
    expect(reloaded.documents).toHaveLength(1);
    expect(reloaded.epics.find((e) => e.id === epicArchived.id)?.summary).toBeTruthy();
  } finally {
    db.close();
    await rmTemp(dir);
  }
});

it("LocalService auto_archive_done and gc work end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catenext-svc-ret-"));
  try {
    const projectId = randomUUID();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: projectId,
      repo_name: "catenext",
      retention: {
        keep_recent_done_epics: 1,
        auto_archive_done: true,
      },
    });
    const service = new LocalService(dir, config, "human");

    const { epic: epic1 } = await service.callTool("create_epic", { title: "Epic One" });
    const { epic: epic2 } = await service.callTool("create_epic", { title: "Epic Two" });
    const e1 = epic1.id;
    const e2 = epic2.id;

    const c1 = await service.callTool("create_tasks", {
      epic_id: e1,
      tasks: [{ ref: "t1", title: "Task 1", prompt_instruction: "Do 1", requires_approval: true }],
    });
    const t1 = c1.created[0]?.task_id ?? "";
    await service.callTool("manage_task", { action: "approve_plan", task_id: t1 });
    const claim1 = await service.callTool("claim_task", { task_id: t1 });
    await service.callTool("complete_handoff", {
      task_id: t1,
      lease_id: claim1.lease_id,
      handoff_summary: {
        files_modified: [],
        key_decisions: ["Auto archived decision"],
        notes_for_next_agent: "Done 1",
        verification_command: "npx vitest run: 6 passed, 0 failed",
        git_branch: "catenext/test",
        last_commit_hash: "abc1234",
      },
    });
    await service.callTool("manage_task", { action: "approve", task_id: t1 });

    // Only 1 DONE epic so far and keep=1 -> still unarchived.
    let epics = await service.callTool("list_epics", { include_archived: false });
    expect(epics.epics.map((e) => e.id)).toContain(e1);

    // Complete second epic -> auto_archive_done should archive e1 while keeping e2!
    const c2 = await service.callTool("create_tasks", {
      epic_id: e2,
      tasks: [{ ref: "t2", title: "Task 2", prompt_instruction: "Do 2", requires_approval: true }],
    });
    const t2 = c2.created[0]?.task_id ?? "";
    await service.callTool("manage_task", { action: "approve_plan", task_id: t2 });
    const claim2 = await service.callTool("claim_task", { task_id: t2 });
    await service.callTool("complete_handoff", {
      task_id: t2,
      lease_id: claim2.lease_id,
      handoff_summary: {
        files_modified: [],
        key_decisions: ["Kept decision"],
        notes_for_next_agent: "Done 2",
        verification_command: "npx vitest run: 6 passed, 0 failed",
        git_branch: "catenext/test",
        last_commit_hash: "def5678",
      },
    });
    await service.callTool("manage_task", { action: "approve", task_id: t2 });

    epics = await service.callTool("list_epics", { include_archived: false });
    expect(epics.epics.map((e) => e.id)).toEqual([e2]);

    const gcRes = await service.gc({ compact_history: true });
    expect(gcRes.vacuumed).toBe(true);
    expect(gcRes.compacted_task_count).toBe(1);
    expect(gcRes.deleted_task_events_count).toBeGreaterThanOrEqual(2);

    const searchRes = await service.callTool("search_context", {
      query: "Auto archived decision",
      sources: ["epic_summary"],
    });
    expect(searchRes.hits.some((r) => r.ref === e1)).toBe(true);
  } finally {
    await rmTemp(dir);
  }
});

it("recalls archived & GC'd epic context via search_context (epic_summary_fts) and claim_task, and slims get_project_board", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catenext-e2e-recall-"));
  try {
    const projectId = randomUUID();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: projectId,
      repo_name: "catenext",
      retention: {
        keep_recent_done_epics: 0,
        auto_archive_done: false,
      },
    });
    const service = new LocalService(dir, config, "human");

    // Epic 1: will be completed, archived, and GC'd.
    const { epic: archivedEpic } = await service.callTool("create_epic", {
      title: "Archived Recall Epic",
      description: "Stores durable architectural summary",
    });
    const c1 = await service.callTool("create_tasks", {
      epic_id: archivedEpic.id,
      tasks: [
        {
          ref: "t-arch",
          title: "Ship retention schema",
          prompt_instruction: "Implement schema v13",
          requires_approval: true,
        },
      ],
    });
    const tArch = c1.created[0]?.task_id ?? "";
    await service.callTool("manage_task", { action: "approve_plan", task_id: tArch });
    const claimArch = await service.callTool("claim_task", { task_id: tArch });
    await service.callTool("complete_handoff", {
      task_id: tArch,
      lease_id: claimArch.lease_id,
      handoff_summary: {
        files_modified: ["apps/cli/src/db/schema.ts"],
        key_decisions: ["FTS5-EPIC-RECALL-99"],
        notes_for_next_agent: "Schema v13 indexed",
        verification_command: "npx vitest run: 6 passed, 0 failed",
        git_branch: "catenext/arch-recall",
        last_commit_hash: "aaabbb1",
      },
    });
    await service.callTool("manage_task", { action: "approve", task_id: tArch });

    // Epic 2: unarchived 100%-DONE epic to test DONE-epic hiding on get_project_board.
    const { epic: doneVisibleEpic } = await service.callTool("create_epic", {
      title: "Unarchived Done Epic",
    });
    const c2 = await service.callTool("create_tasks", {
      epic_id: doneVisibleEpic.id,
      tasks: [
        {
          ref: "t-done",
          title: "Done task",
          prompt_instruction: "Finish work",
          requires_approval: true,
        },
      ],
    });
    const tDone = c2.created[0]?.task_id ?? "";
    await service.callTool("manage_task", { action: "approve_plan", task_id: tDone });
    const claimDone = await service.callTool("claim_task", { task_id: tDone });
    await service.callTool("complete_handoff", {
      task_id: tDone,
      lease_id: claimDone.lease_id,
      handoff_summary: {
        files_modified: [],
        key_decisions: ["Done epic decision"],
        notes_for_next_agent: "Finished",
        verification_command: "npx vitest run: 6 passed, 0 failed",
        git_branch: "catenext/done-visible",
        last_commit_hash: "cccddd2",
      },
    });
    await service.callTool("manage_task", { action: "approve", task_id: tDone });

    // Epic 3: active epic with a completed dependency and a ready downstream task.
    const { epic: activeEpic } = await service.callTool("create_epic", {
      title: "Active Downstream Epic",
    });
    const c3 = await service.callTool("create_tasks", {
      epic_id: activeEpic.id,
      tasks: [
        {
          ref: "dep",
          title: "Upstream contract",
          prompt_instruction: "Define contract",
          requires_approval: true,
        },
        {
          ref: "next",
          title: "Downstream consumer",
          prompt_instruction: "Consume contract",
          depends_on: ["dep"],
          requires_approval: true,
        },
      ],
    });
    const tDep = c3.created[0]?.task_id ?? "";
    const tNext = c3.created[1]?.task_id ?? "";
    await service.callTool("manage_task", { action: "approve_plan", task_id: tDep });
    await service.callTool("manage_task", { action: "approve_plan", task_id: tNext });
    const claimDep = await service.callTool("claim_task", { task_id: tDep });
    await service.callTool("complete_handoff", {
      task_id: tDep,
      lease_id: claimDep.lease_id,
      handoff_summary: {
        files_modified: ["src/api.ts"],
        key_decisions: ["UPSTREAM-CONTRACT-DECISION"],
        notes_for_next_agent: "Use src/api.ts",
        verification_command: "npx vitest run: 6 passed, 0 failed",
        git_branch: "catenext/upstream",
        last_commit_hash: "eeefff3",
      },
    });
    await service.callTool("manage_task", { action: "approve", task_id: tDep });

    // Verify get_project_board hides DONE epics by default (done_epic_count = 2) and scopes epics[] under task_id/status.
    const defaultBoard = await service.callTool("get_project_board", {});
    expect(defaultBoard.done_epic_count).toBe(2);
    expect(defaultBoard.epics.map((e) => e.id)).toEqual([activeEpic.id]);

    const scopedStatusBoard = await service.callTool("get_project_board", { status: ["TODO"] });
    expect(scopedStatusBoard.epics.map((e) => e.id)).toEqual([activeEpic.id]);

    const scopedTaskBoard = await service.callTool("get_project_board", { task_id: tNext });
    expect(scopedTaskBoard.epics.map((e) => e.id)).toEqual([activeEpic.id]);
    expect(scopedTaskBoard.tasks.map((t) => t.id)).toEqual([tNext]);

    const allBoard = await service.callTool("get_project_board", { include_done_epics: true });
    expect(allBoard.done_epic_count).toBeUndefined();
    expect(allBoard.epics.map((e) => e.id)).toContain(archivedEpic.id);

    // Archive DONE epics and run GC with compact_history: true.
    const archRes = await service.archiveDoneEpics({ keep: 0 });
    expect(archRes.archived_epics.map((e) => e.epic_id)).toContain(archivedEpic.id);
    const gcRes = await service.gc({ compact_history: true });
    expect(gcRes.compacted_task_count).toBe(2);
    expect(gcRes.vacuumed).toBe(true);

    // Verify epic_summary_fts has the archived epic row and default search_context recalls it.
    const db = openDatabaseAt(join(dir, ".catenext/catenext.sqlite"));
    try {
      const ftsRow = db
        .prepare("SELECT epic_id FROM epic_summary_fts WHERE project_id = ? AND epic_id = ?")
        .get(projectId, archivedEpic.id) as { epic_id: string } | undefined;
      expect(ftsRow?.epic_id).toBe(archivedEpic.id);
    } finally {
      db.close();
    }

    const defaultSearch = await service.callTool("search_context", {
      query: "FTS5-EPIC-RECALL-99",
    });
    expect(
      defaultSearch.hits.some((h) => h.source === "epic_summary" && h.ref === archivedEpic.id),
    ).toBe(true);

    // Claim downstream task with include_context: true and verify epic_summary & dependency_handoffs recall.
    const claimNext = await service.callTool("claim_task", {
      task_id: tNext,
      include_context: true,
    });
    expect(claimNext.context_pack?.epic_summary).toContain("Active Downstream Epic");
    expect(claimNext.dependencies[0]?.task_id).toBe(tDep);
    const depHandoff = claimNext.dependencies[0];
    expect(
      depHandoff && "compact_handoff" in depHandoff
        ? (depHandoff.compact_handoff?.key_decisions ?? [])
        : [],
    ).toContain("UPSTREAM-CONTRACT-DECISION");
  } finally {
    await rmTemp(dir);
  }
});

it("gcProject before_bytes ignores stale WAL frames and counts match actual changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catenext-gc-wal-"));
  const dbPath = join(dir, "catenext.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec("PRAGMA wal_autocheckpoint=0;");
    db.exec(SCHEMA_SQL);
    const p = emptyExtendedProject();
    const epic = { id: randomUUID(), title: "Arch", description: null };
    p.epics.push(epic);
    const task = makeDoneTask(epic.id, "wal-task");
    p.tasks.push(task);
    archiveEpicInProject(db, "p", p, epic.id);
    saveProject(db, "p", p);
    const insertEvent = db.prepare(
      "INSERT INTO task_events(project_id,task_id,event,actor,note,created_at) VALUES (?,?,?,?,?,?)",
    );
    for (const ev of ["created", "done", "claim", "handoff"]) {
      insertEvent.run("p", task.id, ev, "be", "x".repeat(2000), "2026-11-29T00:00:00.000Z");
    }

    // Un-checkpointed WAL inflates the on-disk total well above the main file.
    expect(walBytes(dbPath)).toBeGreaterThan(0);
    const inflated = diskBytes(dbPath);

    db.exec("PRAGMA query_only=ON");
    const dry = gcProject(db, "p", { dry_run: true, compact_history: true, db_file_path: dbPath });
    db.exec("PRAGMA query_only=OFF");
    expect(dry.before_bytes).toBeLessThan(inflated);
    expect(dry.before_bytes).toBe(statSync(dbPath).size);
    expect(dry.compacted_task_count).toBe(1);
    expect(dry.deleted_task_events_count).toBe(2);
    expect(dry.estimated_reclaimed_bytes).toBeGreaterThanOrEqual(4000);

    const res = gcProject(db, "p", { compact_history: true, db_file_path: dbPath });
    expect(res.compacted_task_count).toBe(1);
    expect(res.deleted_task_events_count).toBe(2);

    // Second run is a no-op: counts come from .changes, not a stale pre-count.
    const again = gcProject(db, "p", { compact_history: true, db_file_path: dbPath });
    expect(again.compacted_task_count).toBe(0);
    expect(again.deleted_task_events_count).toBe(0);
  } finally {
    db.close();
    await rmTemp(dir);
  }
});
