import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatenextConfig, CatenextConfigSchema } from "@catenext/shared";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerUiCommand } from "../commands/ui.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import { LocalStore } from "../db/store.js";
import { insertTaskEvents, type TaskEventRecord } from "../db/task-events.js";
import { listMcpToolCatalogSummary } from "../mcp/catalog.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  buildUiSnapshot,
  isLoopbackHost,
  renderDashboardHtml,
  runUi,
  startUiServer,
} from "./index.js";
import { formatConfigValidationHints, isAllowedHost, isAllowedOrigin } from "./server.js";

const NOW = Date.parse("2026-01-01T09:00:00.000Z");
const EPIC_1 = "11111111-1111-4111-8111-111111111111";
const EPIC_2 = "22222222-2222-4222-8222-222222222222";
const TASK_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TASK_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TASK_3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function makeTask(
  partial: Partial<LocalTask> & Pick<LocalTask, "id" | "epicId" | "title">,
): LocalTask {
  return {
    instruction: "Implement feature safely.",
    status: "TODO",
    dependencies: [],
    target: "cli",
    role: "dx",
    persona: "dx",
    position: 0,
    requiresApproval: true,
    revision: 0,
    stale: false,
    ...partial,
  };
}

function makeProject(overrides: Partial<LocalProject> = {}): LocalProject {
  return {
    repos: ["cli"],
    epics: [
      { id: EPIC_1, title: "Epic Satu", description: null },
      { id: EPIC_2, title: "Epic Dua", description: null },
    ],
    personas: [
      { alias: "dx", role: "dx", repos: ["cli"], rules: [] },
      { alias: "be", role: "backend", repos: ["cli"], rules: [] },
    ],
    tasks: [],
    permissions: [],
    documents: [],
    workspace_roots: [],
    session_prefs: {},
    platform_setup: [],
    ...overrides,
  };
}

const PROJECT_ID = "33333333-3333-4333-8333-333333333333";

function makeConfig(projectId = PROJECT_ID): CatenextConfig {
  return CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: projectId,
    repo_name: "cli",
    state_file: ".catenext/catenext.sqlite",
  });
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rmTemp(dir);
  }
});

describe("buildUiSnapshot & renderDashboardHtml", () => {
  it("builds read-only snapshot, filters by epic, and scrubs secrets", () => {
    const project = makeProject({
      epics: [
        { id: EPIC_1, title: "Epic Satu", description: "Active epic" },
        { id: EPIC_2, title: "Epic Dua", description: null },
        {
          id: "33333333-3333-4333-8333-333333333334",
          title: "Epic Arsip",
          description: "Old epic",
          archived_at: new Date(NOW - 10_000).toISOString(),
        },
      ],
      personas: [
        { alias: "dx", role: "dx", repos: ["cli"], rules: ["Keep CLI UX clean"] },
        { alias: "be", role: "backend", repos: ["cli"], rules: ["Validate inputs"] },
      ],
      documents: [
        {
          slug: "architecture",
          title: "Architecture",
          kind: "architecture",
          content: "# Architecture\n\nSecret ghp_1234567890abcdefghij1234567890abcdef",
          version: 2,
          updated_by: "scribe",
          updated_at: new Date(NOW).toISOString(),
          size: 64,
        },
        {
          slug: "old-runbook",
          title: "Old Runbook",
          kind: "runbook",
          content: "Archived steps",
          version: 1,
          updated_by: "dx",
          updated_at: new Date(NOW - 5000).toISOString(),
          size: 14,
          archived_at: new Date(NOW - 1000).toISOString(),
        },
      ],
      tasks: [
        makeTask({
          id: TASK_1,
          epicId: EPIC_1,
          title: "Draft task",
          status: "DRAFT",
          instruction: "Check token ghp_1234567890abcdefghij1234567890abcdef",
        }),
        makeTask({
          id: TASK_2,
          epicId: EPIC_1,
          title: "In progress task",
          status: "IN_PROGRESS",
          position: 1,
          delegation: {
            repo: "cli",
            alias: "dx",
            startedAt: new Date(NOW - 60_000).toISOString(),
          },
        }),
        makeTask({
          id: TASK_3,
          epicId: EPIC_2,
          title: "Needs review",
          status: "NEEDS_REVIEW",
          handoff: {
            files_modified: ["apps/cli/src/web/server.ts"],
            key_decisions: [],
            verification_command: "pnpm test",
            notes_for_next_agent: "Ready for review",
            git_branch: "catenext/task",
            last_commit_hash: "1234567",
          },
        }),
      ],
    });

    const events: TaskEventRecord[] = [
      {
        id: 1,
        project_id: "proj",
        task_id: TASK_2,
        task_title: "In progress task",
        event: "task_claimed",
        actor: "dx",
        note: "Claimed with ghp_1234567890abcdefghij1234567890abcdef",
        detail: null,
        created_at: new Date(NOW).toISOString(),
      },
      {
        id: 2,
        project_id: "proj",
        task_id: TASK_3,
        task_title: "Needs review",
        event: "task_done",
        actor: "be",
        note: "Done",
        detail: null,
        created_at: new Date(NOW + 1000).toISOString(),
      },
    ];

    const full = buildUiSnapshot("proj", project, events, { now: NOW });
    expect(full.read_only).toBe(false);
    expect(full.project.repos).toEqual(["cli"]);
    expect(full.tasks).toHaveLength(3);
    expect(full.leases).toHaveLength(1);
    expect(full.approvals).toHaveLength(2);
    expect(full.documents).toHaveLength(1);
    expect(full.documents[0]?.slug).toBe("architecture");
    expect(full.documents[0]?.excerpt).not.toContain("ghp_");
    expect(full.archived_documents).toHaveLength(1);
    expect(full.archived_documents[0]?.slug).toBe("old-runbook");
    expect(full.archived_epics).toHaveLength(1);
    expect(full.archived_epics[0]?.title).toBe("Epic Arsip");
    expect(full.personas[0]?.rules.length).toBeGreaterThan(0);
    expect(full.tasks[0]?.instruction).not.toContain("ghp_");
    expect(full.events[0]?.note).not.toContain("ghp_");

    const filtered = buildUiSnapshot("proj", project, events, { now: NOW, epic: EPIC_1 });
    expect(filtered.epic_filter).toBe(EPIC_1);
    expect(filtered.tasks).toHaveLength(2);
    expect(filtered.epics).toHaveLength(1);
    expect(filtered.events).toHaveLength(1);
  });

  it("renders multi-menu accessible dashboard HTML with native dialogs, light-dark, and CSRF bootstrap", () => {
    const html = renderDashboardHtml({
      projectId: "proj-1",
      initialEpic: EPIC_1,
      csrfToken: "tok-123",
    });
    expect(html).toContain("Catenext Dashboard");
    expect(html).toContain("Rangkuman");
    expect(html).toContain("Board Kanban");
    expect(html).toContain("Persetujuan");
    expect(html).toContain("Dokumen");
    expect(html).toContain("Arsip");
    expect(html).toContain("Tim &amp; Persona");
    expect(html).toContain("Log Aktivitas");
    expect(html).toContain("Pengaturan &amp; Health");
    expect(html).toContain("/api/settings");
    expect(html).toContain("Pratinjau Perubahan");
    expect(html).toContain("Simpan ke config.yaml");
    expect(html).toContain("CatenextConfigSchema");
    expect(html).toContain("/api/documents/");
    expect(html).toContain("Pending Approvals");
    expect(html).toContain("1 / 2 / 3");
    expect(html).toContain("color-scheme: light dark");
    expect(html).toContain("overscroll-behavior: contain");
    expect(html).toContain('<dialog id="detail-modal" aria-labelledby="detail-title">');
    expect(html).toContain('<dialog id="revise-modal" aria-labelledby="revise-title">');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal="true"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("X-Catenext-Token");
    expect(html).toContain("tok-123");
    // Beginner-friendly Settings UX: Pengaturan Utama, Pengaturan Lanjutan, work_style, visual MCP tool picker
    expect(html).toContain("Pengaturan Utama");
    expect(html).toContain("Pengaturan Lanjutan (Opsional)");
    expect(html).toContain('<details id="settings-advanced"');
    expect(html).toContain('id="set-work-style"');
    expect(html).toContain("catenext sync");
    expect(html).toContain('id="mcp-tool-picker"');
    expect(html).toContain('id="mcp-tool-search"');
    expect(html).toContain('id="mcp-tool-module-filter"');
    expect(html).toContain("Aktif dari profil");
    expect(html).toContain("Ditambah manual");
    expect(html).toContain("Dimatikan");
    expect(html).toContain("Nonaktif");
    expect(html).not.toContain('id="set-mcp-include"');
    expect(html).not.toContain('id="set-mcp-exclude"');
  });

  it("listMcpToolCatalogSummary exposes read-only metadata with owning modules and default profiles", () => {
    const summary = listMcpToolCatalogSummary();
    expect(summary.length).toBe(29);
    const withCrud = listMcpToolCatalogSummary({ includeCrud: true });
    expect(withCrud.length).toBe(33);

    const graphImpact = summary.find((t) => t.name === "graph_impact");
    expect(graphImpact).toBeDefined();
    expect(graphImpact?.module).toBe("graph");
    expect(graphImpact?.default_profiles).toEqual(["standard", "full", "code-intel"]);
    expect(graphImpact?.read_only).toBe(true);
    expect(graphImpact?.description.length).toBeGreaterThan(0);

    const sessionBrief = summary.find((t) => t.name === "session_brief");
    expect(sessionBrief?.module).toBe("core");
    expect(sessionBrief?.default_profiles).toEqual(["minimal", "standard", "full", "code-intel"]);

    const reviewTool = summary.find((t) => t.name === "review_pull_request");
    expect(reviewTool?.module).toBe("review");
    expect(reviewTool?.default_profiles).toContain("minimal");
  });
});

describe("HTTP server (read-only enforcement & endpoints)", () => {
  async function setupSqliteFixture() {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-test-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".catenext"), { recursive: true });
    const config = makeConfig(PROJECT_ID);
    writeFileSync(
      join(dir, ".catenext/config.yaml"),
      `schema_version: 1\nproject_id: ${PROJECT_ID}\nrepo_name: cli\n`,
    );

    const store = new LocalStore(join(dir, ".catenext/catenext.sqlite"));
    await store.transaction(config.project_id, "cli", (project, dirty, _db, afterSave) => {
      project.repos = ["cli"];
      project.epics = [{ id: EPIC_1, title: "Epic UI", description: null }];
      project.personas = [
        { alias: "dx", role: "dx", repos: ["cli"], rules: ["Keep UI accessible"] },
      ];
      project.documents = [
        {
          slug: "blueprint",
          title: "Blueprint",
          kind: "blueprint",
          content: "# Blueprint\n\nToken ghp_1234567890abcdefghij1234567890abcdef",
          version: 1,
          updated_by: "scribe",
          updated_at: new Date(NOW).toISOString(),
          size: 56,
        },
      ];
      project.tasks = [
        makeTask({
          id: TASK_1,
          epicId: EPIC_1,
          title: "Kanban task",
          status: "NEEDS_REVIEW",
          scope_files: ["apps/cli/src/web/server.ts"],
          verify_command: "pnpm test",
          handoff: {
            files_modified: ["apps/cli/src/web/server.ts"],
            key_decisions: [],
            verification_command: "pnpm test",
            notes_for_next_agent: "Ready for review",
            git_branch: "catenext/task",
            last_commit_hash: "1234567",
          },
        }),
      ];
      dirty();
      afterSave((saveDb) => {
        insertTaskEvents(saveDb, config.project_id, [
          {
            task_id: TASK_1,
            event: "task_done",
            actor: "dx",
            note: "Handoff ready",
            created_at: new Date(NOW).toISOString(),
          },
        ]);
      });
      return project;
    });

    return { dir, config };
  }

  it("validates loopback hosts and rejects non-loopback bind", async () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.50")).toBe(false);

    const { dir, config } = await setupSqliteFixture();
    await expect(startUiServer({ root: dir, config, host: "0.0.0.0", port: 0 })).rejects.toThrow(
      /loopback/i,
    );
  });

  it("serves GET board/task/events/SSE, blocks non-GET with 405, and creates no .lock", async () => {
    const { dir, config } = await setupSqliteFixture();
    const running = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
      intervalMs: 250,
    });

    try {
      const homeRes = await fetch(`${running.url}/`);
      expect(homeRes.status).toBe(200);
      expect(homeRes.headers.get("content-type")).toContain("text/html");
      expect(homeRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(homeRes.headers.get("x-frame-options")).toBe("DENY");
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain("Catenext Dashboard");
      expect(homeHtml).toContain("Pending Approvals");
      expect(homeHtml).toContain(running.csrfToken);

      const healthRes = await fetch(`${running.url}/api/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        read_only: false,
        approvals_enabled: true,
        project_id: PROJECT_ID,
      });

      const boardRes = await fetch(`${running.url}/api/board`);
      expect(boardRes.status).toBe(200);
      const boardJson = (await boardRes.json()) as {
        read_only: boolean;
        tasks: Array<{ id: string }>;
        events: Array<{ event: string }>;
      };
      expect(boardJson.read_only).toBe(false);
      expect(boardJson.tasks.map((t) => t.id)).toEqual([TASK_1]);
      expect(boardJson.events[0]?.event).toBe("task_done");

      const taskRes = await fetch(`${running.url}/api/tasks/${TASK_1}`);
      expect(taskRes.status).toBe(200);
      const taskJson = (await taskRes.json()) as {
        read_only: boolean;
        task: { id: string; scope_files: string[] };
        events: Array<{ actor: string }>;
      };
      expect(taskJson.read_only).toBe(false);
      expect(taskJson.task.id).toBe(TASK_1);
      expect(taskJson.task.scope_files).toEqual(["apps/cli/src/web/server.ts"]);
      expect(taskJson.events[0]?.actor).toBe("dx");

      const missingTaskRes = await fetch(`${running.url}/api/tasks/does-not-exist`);
      expect(missingTaskRes.status).toBe(404);

      const docRes = await fetch(`${running.url}/api/documents/blueprint`);
      expect(docRes.status).toBe(200);
      const docJson = (await docRes.json()) as { slug: string; content: string };
      expect(docJson.slug).toBe("blueprint");
      expect(docJson.content).toContain("# Blueprint");
      expect(docJson.content).not.toContain("ghp_");

      const missingDocRes = await fetch(`${running.url}/api/documents/does-not-exist`);
      expect(missingDocRes.status).toBe(404);

      const eventsRes = await fetch(`${running.url}/api/events?actor=dx`);
      expect(eventsRes.status).toBe(200);
      const eventsJson = (await eventsRes.json()) as { read_only: boolean; events: unknown[] };
      expect(eventsJson.read_only).toBe(false);
      expect(eventsJson.events).toHaveLength(1);

      // Non-GET methods must be rejected with 405 Allow: GET
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const mutRes = await fetch(`${running.url}/api/board`, { method });
        expect(mutRes.status).toBe(405);
        expect(mutRes.headers.get("allow")).toBe("GET");
        const approveMut = await fetch(`${running.url}/api/approve`, { method });
        expect(approveMut.status).toBe(405);
      }

      // Unknown GET routes return 404 (including any hypothetical /api/approve)
      expect((await fetch(`${running.url}/api/approve`)).status).toBe(404);
      expect((await fetch(`${running.url}/unknown`)).status).toBe(404);

      // SSE /api/stream emits initial snapshot event
      const sseController = new AbortController();
      const sseRes = await fetch(`${running.url}/api/stream`, { signal: sseController.signal });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body?.getReader();
      expect(reader).toBeDefined();
      const chunk = await reader?.read();
      const text = new TextDecoder().decode(chunk?.value);
      expect(text).toContain("event: snapshot");
      expect(text).toContain(TASK_1);
      sseController.abort();

      // Strictly read-only: no .lock file created
      expect(existsSync(join(dir, ".catenext/catenext.sqlite.lock"))).toBe(false);
    } finally {
      await running.close();
    }
  });

  it("runUi prints URL and stops cleanly on AbortSignal", async () => {
    const { dir, config } = await setupSqliteFixture();
    const controller = new AbortController();
    const lines: string[] = [];
    const runPromise = runUi({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
      signal: controller.signal,
      write: (text) => lines.push(text),
    });

    // Wait briefly until URL is printed, then abort
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await runPromise;

    const output = lines.join("");
    expect(output).toContain("Catenext UI: http://127.0.0.1:");
    expect(output).toContain("1/2/3");
  });

  it("handles POST /api/tasks/:id/approve (DRAFT -> TODO and NEEDS_REVIEW -> DONE), revise, 403 CSRF/Origin, and 409 snapshot_changed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-approve-test-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".catenext"), { recursive: true });
    const config = makeConfig(PROJECT_ID);
    writeFileSync(
      join(dir, ".catenext/config.yaml"),
      `schema_version: 1\nproject_id: ${PROJECT_ID}\nrepo_name: cli\n`,
    );

    const store = new LocalStore(join(dir, ".catenext/catenext.sqlite"));
    await store.transaction(config.project_id, "cli", (project, dirty) => {
      project.repos = ["cli"];
      project.epics = [{ id: EPIC_1, title: "Epic Approvals", description: null }];
      project.personas = [
        { alias: "dx", role: "dx", repos: ["cli"], rules: ["Keep UI accessible"] },
      ];
      project.documents = [
        {
          slug: "blueprint",
          title: "Blueprint",
          kind: "blueprint",
          content: "# Blueprint\n\nToken ghp_1234567890abcdefghij1234567890abcdef",
          version: 1,
          updated_by: "scribe",
          updated_at: new Date(NOW).toISOString(),
          size: 56,
        },
      ];
      project.tasks = [
        makeTask({
          id: TASK_1,
          epicId: EPIC_1,
          title: "Draft task",
          status: "DRAFT",
        }),
        makeTask({
          id: TASK_2,
          epicId: EPIC_1,
          title: "Review task",
          status: "NEEDS_REVIEW",
          handoff: {
            files_modified: ["apps/cli/src/web/html.ts"],
            key_decisions: [],
            verification_command: "pnpm test",
            notes_for_next_agent: "Ready",
            git_branch: "catenext/task-2",
            last_commit_hash: "abcdef1",
          },
        }),
        makeTask({
          id: TASK_3,
          epicId: EPIC_1,
          title: "Revise task",
          status: "NEEDS_REVIEW",
          handoff: {
            files_modified: ["apps/cli/src/web/html.ts"],
            key_decisions: [],
            verification_command: "pnpm test",
            notes_for_next_agent: "Needs polish",
            git_branch: "catenext/task-3",
            last_commit_hash: "abcdef2",
          },
        }),
      ];
      dirty();
      return project;
    });

    const running = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
    });

    try {
      const boardRes = await fetch(`${running.url}/api/board`);
      const board = (await boardRes.json()) as {
        approvals: Array<{
          task_id: string;
          status: string;
          action: string;
          approval_snapshot: string;
        }>;
      };
      const snap1 = board.approvals.find((a) => a.task_id === TASK_1)?.approval_snapshot ?? "";
      const snap2 = board.approvals.find((a) => a.task_id === TASK_2)?.approval_snapshot ?? "";
      const snap3 = board.approvals.find((a) => a.task_id === TASK_3)?.approval_snapshot ?? "";
      expect(snap1).toMatch(/^[0-9a-f]{64}$/);

      // 403 when X-Catenext-Token is missing or wrong
      const missingTokRes = await fetch(`${running.url}/api/tasks/${TASK_1}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ if_snapshot: snap1, action: "approve_plan" }),
      });
      expect(missingTokRes.status).toBe(403);

      const wrongTokRes = await fetch(`${running.url}/api/tasks/${TASK_1}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": "wrong-token",
        },
        body: JSON.stringify({ if_snapshot: snap1, action: "approve_plan" }),
      });
      expect(wrongTokRes.status).toBe(403);

      // 403 when Origin is non-loopback
      const badOriginRes = await fetch(`${running.url}/api/tasks/${TASK_1}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ if_snapshot: snap1, action: "approve_plan" }),
      });
      expect(badOriginRes.status).toBe(403);

      // 409 snapshot_changed when if_snapshot is stale
      const staleRes = await fetch(`${running.url}/api/tasks/${TASK_1}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({ if_snapshot: "0".repeat(64), action: "approve_plan" }),
      });
      expect(staleRes.status).toBe(409);
      const staleJson = (await staleRes.json()) as { error: { code: string } };
      expect(staleJson.error.code).toBe("snapshot_changed");

      // Approve DRAFT -> TODO
      const approveDraftRes = await fetch(`${running.url}/api/tasks/${TASK_1}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({ if_snapshot: snap1, action: "approve_plan" }),
      });
      expect(approveDraftRes.status).toBe(200);

      // Approve NEEDS_REVIEW -> DONE (with Sec-Fetch-Site: same-origin and no Origin)
      const approveReviewRes = await fetch(`${running.url}/api/tasks/${TASK_2}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ if_snapshot: snap2, action: "approve" }),
      });
      expect(approveReviewRes.status).toBe(200);

      // Revise NEEDS_REVIEW -> TODO with feedback
      const reviseRes = await fetch(`${running.url}/api/tasks/${TASK_3}/revise`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({
          if_snapshot: snap3,
          action: "approve",
          feedback: "Tambahkan validasi input dan test kasus edge.",
        }),
      });
      expect(reviseRes.status).toBe(200);

      // Verify resulting statuses on board
      const afterRes = await fetch(`${running.url}/api/board`);
      const afterBoard = (await afterRes.json()) as {
        tasks: Array<{ id: string; status: string; revision_count: number }>;
      };
      expect(afterBoard.tasks.find((t) => t.id === TASK_1)?.status).toBe("TODO");
      expect(afterBoard.tasks.find((t) => t.id === TASK_2)?.status).toBe("DONE");
      const revisedTask = afterBoard.tasks.find((t) => t.id === TASK_3);
      expect(revisedTask?.status).toBe("REVISION_REQUESTED");
      expect(revisedTask?.revision_count).toBe(1);
    } finally {
      await running.close();
    }
  });

  it("serves GET /api/settings, validates preview/save via CatenextConfigSchema with hints, and enforces CSRF", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-settings-test-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".catenext"), { recursive: true });
    const config = makeConfig(PROJECT_ID);
    writeFileSync(
      join(dir, ".catenext/config.yaml"),
      [
        "# human-owned config comment",
        "schema_version: 2",
        `project_id: ${PROJECT_ID}`,
        "repo_name: cli",
        "isolation:",
        "  mode: inplace",
        "  max_parallel: 2",
        "  epic_branch: true",
        "",
      ].join("\n"),
    );

    const running = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
    });

    try {
      // GET /api/settings returns effective mcp/isolation/approval, 3 presets, and health
      const getRes = await fetch(`${running.url}/api/settings`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        ok: boolean;
        settings: {
          mcp: { profile: string; root_strategy: string; compact: string };
          isolation: { mode: string; max_parallel: number };
          approval: { mode: string };
        };
        presets: Array<{ id: string }>;
        health: { config_exists: boolean; config_valid: boolean; status: string };
      };
      expect(getJson.ok).toBe(true);
      expect(getJson.settings.mcp.profile).toBe("standard");
      expect(getJson.settings.isolation.mode).toBe("inplace");
      expect(getJson.settings.approval.mode).toBe("terminal");
      expect(getJson.presets.map((p) => p.id)).toEqual(["solo", "team", "strict"]);
      expect(getJson.health.config_exists).toBe(true);
      expect(getJson.health.config_valid).toBe(true);

      // 403 without CSRF token or with non-loopback origin
      const noTokenRes = await fetch(`${running.url}/api/settings/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approval: { mode: "chat" } }),
      });
      expect(noTokenRes.status).toBe(403);

      const badOriginRes = await fetch(`${running.url}/api/settings/save`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ approval: { mode: "chat" } }),
      });
      expect(badOriginRes.status).toBe(403);

      // Invalid settings return 400 with plain-language hints and never write to disk
      const invalidRes = await fetch(`${running.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({
          mcp: { profile: "ultra", include_tools: ["Bad-Tool"] },
          isolation: { mode: "inplace", max_parallel: 99 },
          approval: { mode: "auto" },
        }),
      });
      expect(invalidRes.status).toBe(400);
      const invalidJson = (await invalidRes.json()) as {
        valid: boolean;
        errors: Array<{ path: string; hint: string }>;
      };
      expect(invalidJson.valid).toBe(false);
      expect(
        invalidJson.errors.some((e) => e.path === "mcp.profile" && e.hint.includes("code-intel")),
      ).toBe(true);
      expect(
        invalidJson.errors.some(
          (e) => e.path.startsWith("mcp.include_tools") && e.hint.includes("snake_case"),
        ),
      ).toBe(true);
      expect(
        invalidJson.errors.some(
          (e) => e.path === "isolation.max_parallel" && e.hint.includes("1 sampai 8"),
        ),
      ).toBe(true);
      expect(
        invalidJson.errors.some((e) => e.path === "approval.mode" && e.hint.includes("terminal")),
      ).toBe(true);

      // Valid preview returns diff without modifying config.yaml on disk
      const beforeDisk = readFileSync(join(dir, ".catenext/config.yaml"), "utf8");
      const validPayload = {
        mcp: {
          profile: "minimal",
          root_strategy: "auto",
          compact: "auto",
          include_tools: ["session_brief"],
          exclude_tools: ["session_brief"],
        },
        isolation: {
          mode: "epic",
          max_worktrees: 3,
          max_parallel: 2,
          epic_branch: true,
        },
        approval: {
          mode: "chat",
        },
      };
      const previewRes = await fetch(`${running.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify(validPayload),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as {
        valid: boolean;
        changed: boolean;
        diff: string;
        warnings: string[];
      };
      expect(previewJson.valid).toBe(true);
      expect(previewJson.changed).toBe(true);
      expect(previewJson.diff).toContain("profile: minimal");
      expect(previewJson.warnings.some((w) => w.includes("session_brief"))).toBe(true);
      expect(readFileSync(join(dir, ".catenext/config.yaml"), "utf8")).toBe(beforeDisk);

      // Save writes validated config preserving comments
      const saveRes = await fetch(`${running.url}/api/settings/save`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify(validPayload),
      });
      expect(saveRes.status).toBe(200);
      const savedDisk = readFileSync(join(dir, ".catenext/config.yaml"), "utf8");
      expect(savedDisk).toContain("# human-owned config comment");
      expect(savedDisk).toContain("profile: minimal");
      expect(savedDisk).toContain("mode: epic");
      expect(savedDisk).toContain("mode: chat");

      // Subsequent GET /api/settings reflects saved config
      const afterRes = await fetch(`${running.url}/api/settings`);
      const afterJson = (await afterRes.json()) as {
        settings: {
          mcp: { profile: string };
          isolation: { mode: string };
          approval: { mode: string };
        };
      };
      expect(afterJson.settings.mcp.profile).toBe("minimal");
      expect(afterJson.settings.isolation.mode).toBe("epic");
      expect(afterJson.settings.approval.mode).toBe("chat");
    } finally {
      await running.close();
    }
  });

  it("exposes tool_catalog in GET /api/settings and safely handles work_style preview/save with or without project_context", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-workstyle-test-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".catenext"), { recursive: true });
    const config = makeConfig(PROJECT_ID);
    const configFile = join(dir, ".catenext/config.yaml");

    // 1. Start without project_context
    writeFileSync(
      configFile,
      ["schema_version: 2", `project_id: ${PROJECT_ID}`, "repo_name: cli", ""].join("\n"),
    );

    const runningNoCtx = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const getRes = await fetch(`${runningNoCtx.url}/api/settings`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        settings: { work_style: { value: string | null; available: boolean } };
        tool_catalog: Array<{ name: string; module: string; default_profiles: string[] }>;
      };
      expect(getJson.settings.work_style).toEqual({ value: null, available: false });
      expect(getJson.tool_catalog.length).toBeGreaterThanOrEqual(29);
      expect(
        getJson.tool_catalog.some((t) => t.name === "graph_impact" && t.module === "graph"),
      ).toBe(true);

      // Attempting to set work_style when project_context is absent returns 400 with clear hint
      const missingCtxRes = await fetch(`${runningNoCtx.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": runningNoCtx.csrfToken,
          Origin: runningNoCtx.url,
        },
        body: JSON.stringify({ work_style: "thorough" }),
      });
      expect(missingCtxRes.status).toBe(400);
      const missingCtxJson = (await missingCtxRes.json()) as {
        valid: boolean;
        errors: Array<{ path: string; hint: string }>;
      };
      expect(missingCtxJson.valid).toBe(false);
      expect(missingCtxJson.errors[0]?.path).toBe("project_context.work_style");
      expect(missingCtxJson.errors[0]?.hint).toContain("catenext init --reconfigure");
    } finally {
      await runningNoCtx.close();
    }

    // 2. Now test with valid project_context and YAML comments
    const fingerprint = "a".repeat(64);
    writeFileSync(
      configFile,
      [
        "# top-level comment",
        "schema_version: 2",
        `project_id: ${PROJECT_ID}`,
        "repo_name: cli",
        "project_context:",
        "  # keep this project_context comment",
        "  schema_version: 2",
        "  work_style: lean",
        "  platforms:",
        "    - claude-code",
        "  persona_seed: matched",
        "  stack:",
        "    - typescript",
        "  commands:",
        "    test:",
        "      - pnpm",
        "      - test",
        "  folder_map: []",
        "  conventions:",
        "    commit: conventional",
        "  docs_index: []",
        "  confirmed: true",
        "  detected_at: 2026-01-01T00:00:00.000Z",
        `  fingerprint: ${fingerprint}`,
        "",
      ].join("\n"),
    );

    const runningWithCtx = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const getRes = await fetch(`${runningWithCtx.url}/api/settings`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        settings: { work_style: { value: string | null; available: boolean } };
      };
      expect(getJson.settings.work_style).toEqual({ value: "lean", available: true });

      // Invalid work_style returns 400 with plain-language hint
      const badWsRes = await fetch(`${runningWithCtx.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": runningWithCtx.csrfToken,
          Origin: runningWithCtx.url,
        },
        body: JSON.stringify({ work_style: "turbo" }),
      });
      expect(badWsRes.status).toBe(400);
      const badWsJson = (await badWsRes.json()) as {
        valid: boolean;
        errors: Array<{ path: string; hint: string }>;
      };
      expect(badWsJson.valid).toBe(false);
      expect(badWsJson.errors[0]?.path).toBe("project_context.work_style");
      expect(badWsJson.errors[0]?.hint).toContain("thorough");

      // Valid preview shows diff + catenext sync warning without writing to disk
      const beforeDisk = readFileSync(configFile, "utf8");
      const previewRes = await fetch(`${runningWithCtx.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": runningWithCtx.csrfToken,
          Origin: runningWithCtx.url,
        },
        body: JSON.stringify({ work_style: "thorough" }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as {
        valid: boolean;
        changed: boolean;
        diff: string;
        warnings: string[];
        settings: { work_style: { value: string | null; available: boolean } };
      };
      expect(previewJson.valid).toBe(true);
      expect(previewJson.changed).toBe(true);
      expect(previewJson.diff).toContain("work_style: thorough");
      expect(previewJson.warnings.some((w) => w.includes("catenext sync"))).toBe(true);
      expect(previewJson.settings.work_style).toEqual({ value: "thorough", available: true });
      expect(readFileSync(configFile, "utf8")).toBe(beforeDisk);

      // Save updates work_style while preserving comments and existing project_context fields
      const saveRes = await fetch(`${runningWithCtx.url}/api/settings/save`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": runningWithCtx.csrfToken,
          Origin: runningWithCtx.url,
        },
        body: JSON.stringify({ work_style: "thorough" }),
      });
      expect(saveRes.status).toBe(200);
      const savedDisk = readFileSync(configFile, "utf8");
      expect(savedDisk).toContain("# top-level comment");
      expect(savedDisk).toContain("# keep this project_context comment");
      expect(savedDisk).toContain("work_style: thorough");
      expect(savedDisk).toContain(`fingerprint: ${fingerprint}`);
      expect(savedDisk).toContain("- typescript");

      const afterRes = await fetch(`${runningWithCtx.url}/api/settings`);
      const afterJson = (await afterRes.json()) as {
        settings: { work_style: { value: string | null; available: boolean } };
      };
      expect(afterJson.settings.work_style).toEqual({ value: "thorough", available: true });
    } finally {
      await runningWithCtx.close();
    }
  });

  it("formats actionable plain-language hints for common config validation errors", () => {
    const hints = formatConfigValidationHints([
      { path: ["mcp", "root_strategy"], message: "Invalid enum" },
      { path: ["isolation", "mode"], message: "Invalid enum" },
      { path: ["project_context", "work_style"], message: "Invalid enum" },
      { path: ["mcp"], message: "Unrecognized key(s)", code: "unrecognized_keys" },
    ]);
    expect(hints[0]?.hint).toContain("client_roots");
    expect(hints[1]?.hint).toContain("inplace");
    expect(hints[2]?.hint).toContain("balanced");
    expect(hints[3]?.hint).toContain("key tidak dikenal");
  });

  it("enforces exact bound loopback port and Sec-Fetch-Site in isAllowedOrigin", () => {
    const fakeReq = (headers: Record<string, string | undefined>) =>
      ({ headers }) as unknown as import("node:http").IncomingMessage;

    // Exact bound loopback port allowed
    expect(isAllowedOrigin(fakeReq({ origin: "http://127.0.0.1:4173" }), 4173)).toBe(true);
    expect(isAllowedOrigin(fakeReq({ origin: "http://localhost:4173" }), 4173)).toBe(true);
    expect(isAllowedOrigin(fakeReq({ origin: "http://[::1]:4173" }), 4173)).toBe(true);
    expect(
      isAllowedOrigin(
        fakeReq({ origin: "http://127.0.0.1:4173", "sec-fetch-site": "same-origin" }),
        4173,
      ),
    ).toBe(true);

    // Other local ports, non-http, non-loopback, or null boundPort rejected
    expect(isAllowedOrigin(fakeReq({ origin: "http://127.0.0.1:4174" }), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ origin: "http://localhost:3000" }), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ origin: "https://127.0.0.1:4173" }), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ origin: "http://evil.example:4173" }), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ origin: "null" }), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ origin: "http://127.0.0.1:4173" }), null)).toBe(false);

    // Missing Origin requires Sec-Fetch-Site: same-origin
    expect(isAllowedOrigin(fakeReq({ "sec-fetch-site": "same-origin" }), 4173)).toBe(true);
    expect(isAllowedOrigin(fakeReq({}), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ "sec-fetch-site": "cross-site" }), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ "sec-fetch-site": "same-site" }), 4173)).toBe(false);
    expect(isAllowedOrigin(fakeReq({ "sec-fetch-site": "none" }), 4173)).toBe(false);

    // Conflicting Sec-Fetch-Site overrides valid Origin
    expect(
      isAllowedOrigin(
        fakeReq({ origin: "http://127.0.0.1:4173", "sec-fetch-site": "cross-site" }),
        4173,
      ),
    ).toBe(false);
  });

  it("sets strict CSP headers with per-request script nonce and enforces Origin/Sec-Fetch-Site over HTTP", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-csp-"));
    dirs.push(dir);
    const config = makeConfig();
    const running = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
    });

    try {
      // GET / sets strict CSP with nonce matching the rendered <script nonce="...">
      const htmlRes1 = await fetch(`${running.url}/`);
      expect(htmlRes1.status).toBe(200);
      const csp1 = htmlRes1.headers.get("content-security-policy") ?? "";
      expect(csp1).toContain("default-src 'none'");
      expect(csp1).toContain("connect-src 'self'");
      expect(csp1).toContain("frame-src 'none'");
      expect(csp1).toContain("frame-ancestors 'none'");
      expect(csp1).toContain("object-src 'none'");
      expect(csp1).toContain("base-uri 'none'");
      const nonceMatch1 = csp1.match(/script-src 'nonce-([^']+)'/);
      expect(nonceMatch1?.[1]).toBeTruthy();
      const html1 = await htmlRes1.text();
      expect(html1).toContain(`<script nonce="${nonceMatch1?.[1]}">`);

      // Subsequent GET / rotates CSP nonce
      const htmlRes2 = await fetch(`${running.url}/`);
      const csp2 = htmlRes2.headers.get("content-security-policy") ?? "";
      const nonceMatch2 = csp2.match(/script-src 'nonce-([^']+)'/);
      expect(nonceMatch2?.[1]).toBeTruthy();
      expect(nonceMatch2?.[1]).not.toBe(nonceMatch1?.[1]);

      // JSON endpoints also carry strict default CSP
      const healthRes = await fetch(`${running.url}/api/health`);
      const healthCsp = healthRes.headers.get("content-security-policy") ?? "";
      expect(healthCsp).toContain("default-src 'none'");
      expect(healthCsp).toContain("object-src 'none'");
      expect(healthCsp).toContain("base-uri 'none'");

      // POST with wrong local port Origin -> 403
      const otherPort = running.port === 65535 ? 65534 : running.port + 1;
      const wrongPortRes = await fetch(`${running.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: `http://127.0.0.1:${otherPort}`,
        },
        body: JSON.stringify({ approval: { mode: "terminal" } }),
      });
      expect(wrongPortRes.status).toBe(403);

      // POST without Origin and without Sec-Fetch-Site -> 403
      const noOriginRes = await fetch(`${running.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
        },
        body: JSON.stringify({ approval: { mode: "terminal" } }),
      });
      expect(noOriginRes.status).toBe(403);

      // POST without Origin but with Sec-Fetch-Site: same-origin -> 200
      const sameOriginFetchRes = await fetch(`${running.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ approval: { mode: "terminal" } }),
      });
      expect(sameOriginFetchRes.status).toBe(200);
    } finally {
      await running.close();
    }
  });

  it("propagates updated currentConfig to all endpoints after /api/settings/save", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-live-config-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".catenext"), { recursive: true });
    const config = makeConfig();
    const seen = {
      board: [] as CatenextConfig[],
      events: [] as CatenextConfig[],
      task: [] as CatenextConfig[],
      doc: [] as CatenextConfig[],
      stream: [] as CatenextConfig[],
    };

    const emptySnap = buildUiSnapshot(dir, makeProject(), []);

    const running = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
      intervalMs: 250,
      collectSnapshot: async (_root, cfg, opts) => {
        if (opts?.eventLimit === 50 && opts?.includeArchived === undefined) {
          seen.stream.push(cfg);
        } else {
          seen.board.push(cfg);
        }
        return emptySnap;
      },
      collectEvents: async (_root, cfg) => {
        seen.events.push(cfg);
        return [];
      },
      collectTask: async (_root, cfg) => {
        seen.task.push(cfg);
        return null;
      },
      collectDocument: async (_root, cfg) => {
        seen.doc.push(cfg);
        return null;
      },
    });

    try {
      const saveRes = await fetch(`${running.url}/api/settings/save`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({
          mcp: { profile: "minimal", root_strategy: "fixed", compact: "always" },
          isolation: { mode: "epic", max_parallel: 1, max_worktrees: 4, epic_branch: false },
          approval: { mode: "chat" },
        }),
      });
      expect(saveRes.status).toBe(200);

      await fetch(`${running.url}/api/board`);
      await fetch(`${running.url}/api/events`);
      await fetch(`${running.url}/api/tasks/${TASK_1}`);
      await fetch(`${running.url}/api/documents/sync-board`);
      await fetch(`${running.url}/api/tasks/${TASK_1}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({ if_snapshot: "0".repeat(64), action: "approve_plan" }),
      });

      const sseAbort = new AbortController();
      const sseRes = await fetch(`${running.url}/api/stream`, { signal: sseAbort.signal });
      const reader = sseRes.body?.getReader();
      if (reader) {
        await reader.read();
        sseAbort.abort();
        await reader.cancel().catch(() => {});
      }

      expect(seen.board.at(-1)?.mcp?.profile).toBe("minimal");
      expect(seen.board.at(-1)?.isolation?.mode).toBe("epic");
      expect(seen.events.at(-1)?.mcp?.profile).toBe("minimal");
      expect(seen.doc.at(-1)?.mcp?.profile).toBe("minimal");
      expect(seen.stream.at(-1)?.mcp?.profile).toBe("minimal");
      // collectTask called both by GET /api/tasks/:id and POST /api/tasks/:id/approve
      expect(seen.task.length).toBe(2);
      expect(
        seen.task.every((c) => c.mcp?.profile === "minimal" && c.isolation?.mode === "epic"),
      ).toBe(true);
    } finally {
      await running.close();
    }
  });

  it("exposes work_style on presets, resets stale manual overrides, preserves inline YAML comments, and writes atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-presets-"));
    dirs.push(dir);
    const catenextDir = join(dir, ".catenext");
    mkdirSync(catenextDir, { recursive: true });
    const configFile = join(catenextDir, "config.yaml");
    const fingerprint = "b".repeat(64);
    writeFileSync(
      configFile,
      [
        "schema_version: 2",
        `project_id: ${PROJECT_ID}`,
        "repo_name: cli",
        "mcp:",
        "  profile: standard # keep profile inline comment",
        "  root_strategy: auto",
        "  compact: auto",
        "  modules:",
        "    review: false",
        "  include_tools:",
        "    - graph_impact",
        "  exclude_tools:",
        "    - list_personas",
        "isolation:",
        "  mode: task # keep isolation inline comment",
        "  max_parallel: 3",
        "  max_worktrees: 4",
        "  epic_branch: true",
        "approval:",
        "  mode: terminal",
        "project_context:",
        "  schema_version: 2",
        "  work_style: thorough # keep work_style inline comment",
        "  platforms:",
        "    - claude-code",
        "  persona_seed: matched",
        "  stack:",
        "    - typescript",
        "  commands:",
        "    test:",
        "      - pnpm",
        "      - test",
        "  folder_map: []",
        "  conventions:",
        "    commit: conventional",
        "  docs_index: []",
        "  confirmed: true",
        "  detected_at: 2026-01-01T00:00:00.000Z",
        `  fingerprint: ${fingerprint}`,
        "",
      ].join("\n"),
    );

    const running = await startUiServer({
      root: dir,
      config: makeConfig(),
      host: "127.0.0.1",
      port: 0,
    });

    try {
      const getRes = await fetch(`${running.url}/api/settings`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        presets: Array<{
          id: string;
          work_style: string;
          mcp: { profile: string; root_strategy: string; compact: string };
          isolation: {
            mode: string;
            max_parallel: number;
            max_worktrees: number;
            epic_branch: boolean;
          };
          approval: { mode: string };
        }>;
      };
      expect(getJson.presets.length).toBeGreaterThan(0);
      for (const preset of getJson.presets) {
        expect(["lean", "balanced", "thorough"]).toContain(preset.work_style);
      }

      // Check rendered HTML resets modules/include_tools/exclude_tools and applies work_style on preset click
      const html = renderDashboardHtml({ projectId: PROJECT_ID, csrfToken: "tok" });
      expect(html).toContain("found.work_style");
      expect(html).toContain("modules: {}");
      expect(html).toContain("include_tools: []");
      expect(html).toContain("exclude_tools: []");

      // Apply first preset via /api/settings/save (omitting manual modules/include_tools/exclude_tools)
      const preset = getJson.presets[0];
      expect(preset).toBeDefined();
      const saveRes = await fetch(`${running.url}/api/settings/save`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({
          mcp: {
            profile: preset?.mcp.profile,
            root_strategy: preset?.mcp.root_strategy,
            compact: preset?.mcp.compact,
          },
          isolation: preset?.isolation,
          approval: preset?.approval,
          work_style: preset?.work_style,
        }),
      });
      expect(saveRes.status).toBe(200);

      const savedText = readFileSync(configFile, "utf8");
      // Inline YAML comments preserved
      expect(savedText).toContain("# keep profile inline comment");
      expect(savedText).toContain("# keep isolation inline comment");
      expect(savedText).toContain("# keep work_style inline comment");
      // Prior manual overrides removed instead of leaked
      expect(savedText).not.toContain("include_tools");
      expect(savedText).not.toContain("exclude_tools");
      expect(savedText).not.toContain("review: false");
      // Atomic save leaves no temporary files behind
      const filesInCatenext = readdirSync(catenextDir);
      expect(filesInCatenext.some((f) => f.includes(".tmp-"))).toBe(false);
    } finally {
      await running.close();
    }
  });

  it("returns HTTP 400 on malformed URL percent-encoding in task and document routes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-bad-url-"));
    dirs.push(dir);
    const running = await startUiServer({
      root: dir,
      config: makeConfig(),
      host: "127.0.0.1",
      port: 0,
    });

    try {
      const badTaskGet = await fetch(`${running.url}/api/tasks/%E0%A4%A`);
      expect(badTaskGet.status).toBe(400);

      const badDocGet = await fetch(`${running.url}/api/documents/%E0%A4%A`);
      expect(badDocGet.status).toBe(400);

      const badTaskPost = await fetch(`${running.url}/api/tasks/%E0%A4%A/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": running.csrfToken,
          Origin: running.url,
        },
        body: JSON.stringify({ if_snapshot: "0".repeat(64), action: "approve_plan" }),
      });
      expect(badTaskPost.status).toBe(400);
    } finally {
      await running.close();
    }
  });

  it("shares a single SSE snapshot broadcaster across clients and returns 503 when maxSseClients is exceeded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-sse-broadcast-"));
    dirs.push(dir);
    const config = makeConfig();
    let collectCount = 0;
    let taskTitle = "Initial SSE task";
    const mockCollectSnapshot: NonNullable<
      Parameters<typeof startUiServer>[0]["collectSnapshot"]
    > = async () => {
      collectCount += 1;
      return buildUiSnapshot(
        config.project_id,
        makeProject({
          tasks: [
            makeTask({
              id: TASK_1,
              epicId: EPIC_1,
              title: taskTitle,
              status: "TODO",
            }),
          ],
        }),
        [],
        { now: NOW + collectCount * 1000 },
      );
    };

    const running = await startUiServer({
      root: dir,
      config,
      host: "127.0.0.1",
      port: 0,
      intervalMs: 250,
      maxSseClients: 2,
      collectSnapshot: mockCollectSnapshot,
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    try {
      const res1 = await fetch(`${running.url}/api/stream`, { signal: c1.signal });
      expect(res1.status).toBe(200);
      const reader1 = res1.body?.getReader();
      expect(reader1).toBeDefined();
      const firstChunk1 = new TextDecoder().decode((await reader1?.read())?.value);
      expect(firstChunk1).toContain("event: snapshot");
      expect(firstChunk1).toContain("Initial SSE task");
      expect(collectCount).toBe(1);

      // Second client immediately receives cached serialized frame without triggering another collectSnapshot
      const res2 = await fetch(`${running.url}/api/stream`, { signal: c2.signal });
      expect(res2.status).toBe(200);
      const reader2 = res2.body?.getReader();
      expect(reader2).toBeDefined();
      const firstChunk2 = new TextDecoder().decode((await reader2?.read())?.value);
      expect(firstChunk2).toContain("event: snapshot");
      expect(firstChunk2).toContain("Initial SSE task");
      expect(collectCount).toBe(1);

      // Third concurrent client exceeds maxSseClients=2 and gets HTTP 503
      const res3 = await fetch(`${running.url}/api/stream`);
      expect(res3.status).toBe(503);
      expect(res3.headers.get("retry-after")).toBe("5");
      const errJson = (await res3.json()) as { error: string };
      expect(errJson.error).toBe("service_unavailable");

      // Mutate snapshot and wait for the single shared interval tick to broadcast to both clients
      taskTitle = "Updated SSE task";
      const [next1, next2] = await Promise.all([reader1?.read(), reader2?.read()]);
      const text1 = new TextDecoder().decode(next1?.value);
      const text2 = new TextDecoder().decode(next2?.value);
      expect(text1).toContain("Updated SSE task");
      expect(text2).toContain("Updated SSE task");
      expect(collectCount).toBe(2);

      // Disconnecting one client frees a slot for a new SSE connection
      c1.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const res4 = await fetch(`${running.url}/api/stream`, { signal: c3.signal });
      expect(res4.status).toBe(200);
    } finally {
      c1.abort();
      c2.abort();
      c3.abort();
      await running.close();
    }
  });

  it("rejects non-loopback or mismatched Host headers, non-ASCII CSRF tokens, and masks HTTP 500 messages", async () => {
    const fakeReq = (host?: string) =>
      ({
        headers: host === undefined ? {} : { host },
      }) as unknown as import("node:http").IncomingMessage;
    expect(isAllowedHost(fakeReq("127.0.0.1:4173"), 4173)).toBe(true);
    expect(isAllowedHost(fakeReq("localhost:4173"), 4173)).toBe(true);
    expect(isAllowedHost(fakeReq("[::1]:4173"), 4173)).toBe(true);
    expect(isAllowedHost(fakeReq(undefined), 4173)).toBe(false);
    expect(isAllowedHost(fakeReq("127.0.0.1"), 4173)).toBe(false);
    expect(isAllowedHost(fakeReq("127.0.0.1:9999"), 4173)).toBe(false);
    expect(isAllowedHost(fakeReq("evil.example:4173"), 4173)).toBe(false);

    const dir = await mkdtemp(join(tmpdir(), "catenext-ui-sec-"));
    dirs.push(dir);
    const running = await startUiServer({
      root: dir,
      config: makeConfig(),
      host: "127.0.0.1",
      port: 0,
      collectSnapshot: async () => {
        throw new Error("sensitive-internal-detail");
      },
    });

    try {
      const sendWithHost = (path: string, hostHeader: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: running.port,
              path,
              method: "GET",
              headers: { Host: hostHeader },
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                body += chunk;
              });
              res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
            },
          );
          req.on("error", reject);
          req.end();
        });

      const evilRes = await sendWithHost("/", `evil.example:${running.port}`);
      expect(evilRes.status).toBe(403);
      expect(evilRes.body).not.toContain(running.csrfToken);

      const wrongPortRes = await sendWithHost("/api/health", `127.0.0.1:${running.port + 1}`);
      expect(wrongPortRes.status).toBe(403);

      const nonAsciiToken = `${"a".repeat(63)}\u00e9`;
      expect(nonAsciiToken.length).toBe(64);
      const tokenRes = await fetch(`${running.url}/api/settings/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Catenext-Token": nonAsciiToken,
          Origin: running.url,
        },
        body: JSON.stringify({ approval: { mode: "terminal" } }),
      });
      expect(tokenRes.status).toBe(403);

      const errRes = await fetch(`${running.url}/api/board`);
      expect(errRes.status).toBe(500);
      expect(await errRes.json()).toEqual({
        error: "internal_error",
        message: "Internal server error",
      });
    } finally {
      await running.close();
    }
  });
});

describe("CLI registration: catenext ui", () => {
  it("registers ui command with ergonomic flags and validates host/port/interval", async () => {
    const program = new Command();
    program.exitOverride();
    registerUiCommand(program);

    const uiCmd = program.commands.find((cmd) => cmd.name() === "ui");
    expect(uiCmd).toBeDefined();
    const optionFlags = uiCmd?.options.map((o) => o.long) ?? [];
    expect(optionFlags).toEqual(
      expect.arrayContaining(["--port", "--host", "--interval", "--epic", "--open", "--no-open"]),
    );

    await expect(
      program.parseAsync(["node", "catenext", "ui", "--host", "0.0.0.0"], { from: "node" }),
    ).rejects.toThrow(/loopback/);

    await expect(
      program.parseAsync(["node", "catenext", "ui", "--port", "99999"], { from: "node" }),
    ).rejects.toThrow(/0\.\.65535/);

    await expect(
      program.parseAsync(["node", "catenext", "ui", "--interval", "100"], { from: "node" }),
    ).rejects.toThrow(/250/);
  });
});
