import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema, findCycle } from "@catenext/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { planFeatureRoadmap } from "./epic.js";
import { LocalService } from "./index.js";
import { handoff } from "./test-helpers.js";

let root: string;
let service: LocalService;
let config: ReturnType<typeof CatenextConfigSchema.parse>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-roadmap-"));
  config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "RoadmapTest",
    repo_name: "web",
    platforms: ["cursor"],
    project_context: {
      schema_version: 1,
      work_style: "balanced",
      platforms: ["cursor"],
      persona_seed: "matched",
      stack: ["nextjs", "node-api"],
      folder_map: [],
      commands: {
        test: ["pnpm", "test"],
      },
      conventions: {
        commit: "conventional",
      },
      docs_index: [],
      confirmed: true,
      detected_at: "2026-12-01T00:00:00Z",
      fingerprint: "0".repeat(64),
    },
  });
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, ".catenext", "config.yaml"), JSON.stringify(config));
  service = new LocalService(root, config);
});

afterEach(async () => {
  await rmTemp(root);
});

describe("planFeatureRoadmap", () => {
  it("decomposes a feature idea into layout, api, state, page, and test DRAFT slices with a valid DAG", () => {
    const plan = planFeatureRoadmap(
      { idea: "User Profile & Preferences" },
      {
        personas: [
          { alias: "backend-dev", role: "backend", rules: [], repos: [] },
          { alias: "frontend-dev", role: "frontend", rules: [], repos: [] },
          { alias: "qa", role: "qa", rules: [], repos: [] },
        ],
      },
      config,
    );

    expect(plan.epic_title).toBe("User Profile & Preferences");
    expect(plan.tasks.map((t) => t.ref)).toEqual(["layout", "api", "state", "page", "test"]);
    expect(plan.tasks.every((t) => t.status === "DRAFT" && t.requiresApproval)).toBe(true);
    expect(plan.tasks.every((t) => t.doc_refs.includes("sync-board"))).toBe(true);
    expect(plan.tasks.every((t) => t.verify_command === "pnpm test")).toBe(true);

    const byRef = new Map(plan.tasks.map((t) => [t.ref, t]));
    expect(byRef.get("layout")?.persona).toBe("frontend-dev");
    expect(byRef.get("api")?.persona).toBe("backend-dev");
    expect(byRef.get("state")?.persona).toBe("frontend-dev");
    expect(byRef.get("page")?.persona).toBe("frontend-dev");
    expect(byRef.get("test")?.persona).toBe("qa");

    expect(byRef.get("state")?.depends_on).toEqual(["api"]);
    expect(byRef.get("page")?.depends_on).toEqual(["layout", "state"]);
    expect(byRef.get("test")?.depends_on).toEqual(["api", "page"]);

    const edges = plan.tasks.flatMap((t) =>
      t.depends_on.map((dependsOn) => ({ task: t.ref, dependsOn })),
    );
    expect(findCycle(edges)).toBeNull();
  });

  it("rejects empty ideas, duplicate refs, missing deps, and cyclic slices", () => {
    expect(() => planFeatureRoadmap({ idea: "ab" }, { personas: [] }, config)).toThrow(
      /minimal 3 karakter/i,
    );

    expect(() =>
      planFeatureRoadmap(
        {
          idea: "Billing",
          slices: [
            { ref: "api", kind: "api", title: "API 1" },
            { ref: "api", kind: "api", title: "API 2" },
          ],
        },
        { personas: [] },
        config,
      ),
    ).toThrow(/duplikat/i);

    expect(() =>
      planFeatureRoadmap(
        {
          idea: "Billing",
          slices: [{ ref: "page", kind: "page", depends_on: ["missing"] }],
        },
        { personas: [] },
        config,
      ),
    ).toThrow(/tidak ditemukan/i);

    expect(() =>
      planFeatureRoadmap(
        {
          idea: "Billing",
          slices: [
            { ref: "a", kind: "api", depends_on: ["b"] },
            { ref: "b", kind: "state", depends_on: ["a"] },
          ],
        },
        { personas: [] },
        config,
      ),
    ).toThrow(/melingkar/i);
  });
});

describe("createRoadmapFromIdea & updateRoadmapOnScopeChange", () => {
  it("creates an epic + DRAFT tasks awaiting approval and persists ## ROADMAP to sync-board", async () => {
    await service.ensureSeed({ stack: ["nextjs", "node-api"] });

    const created = await service.createRoadmapFromIdea({
      idea: "Team Invitations",
      description: "Invite team members via email with role selection.",
    });

    expect(created.epic.title).toBe("Team Invitations");
    expect(created.epic.task_counts).toEqual({ DRAFT: 5 });
    expect(created.tasks).toHaveLength(5);
    expect(created.tasks.every((t) => t.status === "DRAFT" && t.requiresApproval)).toBe(true);
    expect(created.tasks.every((t) => t.doc_refs?.includes("sync-board"))).toBe(true);

    const edges = created.tasks.flatMap((t) =>
      t.dependencies.map((dependsOn) => ({ task: t.id, dependsOn })),
    );
    expect(findCycle(edges)).toBeNull();

    // All DRAFT tasks await human approval on session_brief.
    const brief = await service.callTool("session_brief", {});
    expect(brief.pending_approvals).toHaveLength(5);
    expect(brief.pending_approvals.every((card) => card.status === "DRAFT")).toBe(true);

    // sync-board retains seeded sections and includes ## ROADMAP.
    const syncBoard = await service.callTool("get_document", { slug: "sync-board" });
    expect(syncBoard.content).toContain("## DECISIONS");
    expect(syncBoard.content).toContain("## ROADMAP");
    expect(syncBoard.content).toContain("Team Invitations");
    expect(syncBoard.content).toContain("[DRAFT]");
  });

  it("creates sync-board when absent and updates ## ROADMAP when scope changes", async () => {
    const created = await service.createRoadmapFromIdea({
      idea: "Notification Center",
    });

    expect(created.sync_board.created).toBe(true);
    const layoutTask = created.tasks[0];
    const apiTask = created.tasks[1];
    const stateTask = created.tasks[2];
    const testTask = created.tasks[4];
    expect(layoutTask && apiTask && stateTask && testTask).toBeTruthy();
    if (!layoutTask || !apiTask || !stateTask || !testTask) return;

    const updated = await service.updateRoadmapOnScopeChange({
      epic_id: created.epic.id,
      epic_title: "Notification Center v2",
      description: "In-app notifications plus email digest.",
      reason: "Added email digest preference and dropped separate layout shell.",
      remove_task_ids: [layoutTask.id],
      update_tasks: [
        {
          task_id: apiTask.id,
          title: "API & digest preferences: Notification Center v2",
          scope_files: ["src/api/notifications.ts"],
        },
      ],
      add_tasks: [
        {
          ref: "digest-worker",
          kind: "api",
          title: "Email digest background job",
          depends_on: [apiTask.id],
          scope_files: ["src/jobs/digest.ts"],
        },
      ],
    });

    expect(updated.epic.title).toBe("Notification Center v2");
    expect(updated.removed_task_ids).toEqual([layoutTask.id]);
    expect(updated.updated_task_ids).toEqual([apiTask.id]);
    expect(updated.added_task_ids).toHaveLength(1);
    expect(updated.tasks).toHaveLength(5);
    expect(updated.tasks.every((t) => t.status === "DRAFT")).toBe(true);

    const edges = updated.tasks.flatMap((t) =>
      t.dependencies.map((dependsOn) => ({ task: t.id, dependsOn })),
    );
    expect(findCycle(edges)).toBeNull();

    const syncBoard = await service.callTool("get_document", { slug: "sync-board" });
    expect(syncBoard.content).toContain("Notification Center v2");
    expect(syncBoard.content).toContain("Email digest background job");
    expect(syncBoard.content).toContain("Added email digest preference");
    expect(syncBoard.content).not.toContain(layoutTask.id.slice(0, 8));
  });

  it("rejects cyclic scope updates atomically and blocks mutating non-DRAFT tasks", async () => {
    const created = await service.createRoadmapFromIdea({
      idea: "Audit Log",
    });
    const apiTask = created.tasks[1];
    const stateTask = created.tasks[2];
    expect(apiTask && stateTask).toBeTruthy();
    if (!apiTask || !stateTask) return;

    // Attempting to make apiTask depend on stateTask (which already depends on apiTask) must fail.
    await expect(
      service.updateRoadmapOnScopeChange({
        epic_id: created.epic.id,
        update_tasks: [{ task_id: apiTask.id, depends_on: [stateTask.id] }],
      }),
    ).rejects.toThrow(/melingkar/i);

    // Approve apiTask to TODO and verify scope change refuses to remove or update it.
    const brief = await service.callTool("session_brief", {});
    const card = brief.pending_approvals.find((c) => c.task_id === apiTask.id);
    expect(card).toBeTruthy();
    if (!card) return;
    await service.callTool(
      "manage_task",
      { action: "approve_plan", task_id: apiTask.id },
      { approvalSnapshot: card.approval_snapshot },
    );

    await expect(
      service.updateRoadmapOnScopeChange({
        epic_id: created.epic.id,
        remove_task_ids: [apiTask.id],
      }),
    ).rejects.toThrow(/Hanya task DRAFT/);
  });

  it("rejects updateEpic on an archived epic with already_archived", async () => {
    const { epic } = await service.callTool("create_epic", { title: "Completed Epic" });
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        {
          ref: "only",
          title: "Only task",
          prompt_instruction: "Complete the task and hand off.",
          depends_on: [],
          requires_approval: true,
        },
      ],
    });
    const taskId = created[0]?.task_id;
    expect(taskId).toBeTruthy();
    if (!taskId) return;
    await service.callTool("manage_task", { action: "approve_plan", task_id: taskId });
    await service.callTool("manage_task", { action: "start", task_id: taskId });
    await service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: handoff(),
    });
    await service.callTool("manage_task", { action: "approve", task_id: taskId });
    await service.archiveEpic(epic.id);

    await expect(service.updateEpic(epic.id, { title: "New Title" })).rejects.toMatchObject({
      code: "already_archived",
    });
  });
});
