import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { taskRecord } from "../cli/handlers/orchestrator-lifecycle.js";
import type { BoardSlice } from "../db/codecs/slices-board.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { formatBoardSlice } from "./board.js";
import { LocalService } from "./index.js";
import { findOutOfScopeFiles } from "./tasks.js";

const ID = "11111111-1111-4111-8111-111111111111";
const EPIC = "22222222-2222-4222-8222-222222222222";
const handoff = {
  git_branch: "feat/x",
  last_commit_hash: "abcdef1",
  files_modified: ["a.ts"],
  key_decisions: ["d"],
  verification_command: "pnpm test",
  notes_for_next_agent: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked",
};
const slice = {
  epics: [{ id: EPIC, title: "E", task_counts: { DONE: 1 } }],
  repos: [],
  personas: [],
  tasks: [
    {
      id: ID,
      epicId: EPIC,
      title: "T",
      status: "DONE",
      role: null,
      target: null,
      persona: null,
      dependencies: [],
      isReady: false,
      stale: false,
      revision: 0,
      handoff,
    },
  ],
} as unknown as BoardSlice;

describe("board handoff", () => {
  it.each([true, false])("includes scrubbed handoff only with task_id (compact=%s)", (compact) => {
    const scoped = formatBoardSlice(slice, { task_id: ID, compact, limit: 50 } as never);
    expect(scoped.tasks[0]?.handoff).toMatchObject({
      git_branch: "feat/x",
      last_commit_hash: "abcdef1",
      files_modified: ["a.ts"],
      verification_command: "pnpm test",
    });
    expect(scoped.tasks[0]?.handoff?.notes_for_next_agent).not.toContain("ghp_");
    const listed = formatBoardSlice(slice, {
      compact,
      limit: 50,
      include_done_epics: true,
    } as never);
    expect(listed.tasks[0]).not.toHaveProperty("handoff");
  });
});

describe("board empty state", () => {
  const persona = { alias: "be", role: "backend", rules: ["r"], repos: ["api"] };
  const directory = {
    epics: [{ id: EPIC, title: "E", task_counts: {} }],
    repos: ["api"],
    personas: [persona],
    tasks: [],
  } as unknown as BoardSlice;

  it("keeps registered repos and personas in compact mode when no task is visible", () => {
    const out = formatBoardSlice(directory, { compact: true, limit: 50 } as never);
    expect(out.tasks).toEqual([]);
    expect(out.personas.map((p) => p.alias)).toEqual(["be"]);
    expect(out.repos).toEqual([{ repo: "api", personas: ["be"] }]);
  });

  it("treats a board whose only tasks sit in hidden DONE epics as empty", () => {
    const out = formatBoardSlice(
      { ...slice, repos: ["api"], personas: [persona] } as never,
      {
        compact: true,
        limit: 50,
      } as never,
    );
    expect(out.tasks).toEqual([]);
    expect(out.done_epic_count).toBe(1);
    expect(out.personas).toHaveLength(1);
  });

  it("stays token-cheap in compact mode when tasks are visible or a filter is set", () => {
    const withTasks = formatBoardSlice(
      { ...slice, repos: ["api"], personas: [persona] } as never,
      {
        compact: true,
        limit: 50,
        include_done_epics: true,
      } as never,
    );
    expect(withTasks.tasks).toHaveLength(1);
    expect(withTasks.repos).toEqual([]);
    expect(withTasks.personas).toEqual([]);
    const filtered = formatBoardSlice(directory, {
      compact: true,
      limit: 50,
      status: ["TODO"],
    } as never);
    expect(filtered.personas).toEqual([]);
    expect(filtered.repos).toEqual([]);
  });
});

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rmTemp(dir);
  }
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commitAll(cwd: string, message: string) {
  git(cwd, "add", "-A");
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
  );
  return git(cwd, "rev-parse", "HEAD").trim();
}

async function inplaceHandoffFixture(mode: "inplace" | "task" = "inplace") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "catenext-handoff-scope-")));
  tempDirs.push(dir);
  const root = join(dir, "repo");
  await mkdir(root);
  git(root, "init", "-b", "main");
  git(root, "config", "core.autocrlf", "false");
  await writeFile(join(root, ".gitignore"), ".catenext/\n");
  const head = commitAll(root, "fixture");
  const config = CatenextConfigSchema.parse({
    schema_version: 2,
    project_id: randomUUID(),
    repo_name: "be",
    layout: "polyrepo",
    isolation: { mode },
  });
  await mkdir(join(root, ".catenext"));
  await writeFile(join(root, ".catenext/config.yaml"), JSON.stringify(config));
  const service = new LocalService(root, config);
  await service.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["be"] });
  const { epic } = await service.callTool("create_epic", { title: "Scope warnings" });

  async function createApprovedTask(ref: string, scopeFiles?: string[]) {
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        {
          ref,
          title: ref,
          prompt_instruction: "Synthetic task",
          persona: "be",
          ...(scopeFiles !== undefined ? { scope_files: scopeFiles } : {}),
        },
      ],
    });
    const taskId = created[0]?.task_id;
    if (!taskId) throw new Error("Missing task");
    await service.callTool("manage_task", { task_id: taskId, action: "approve_plan" });
    return taskId;
  }

  return { root, head, service, epic, createApprovedTask };
}

describe("inplace handoff scope_files warnings", () => {
  it("normalizes POSIX/Windows paths and checks exact and directory-prefix matches", () => {
    expect(
      findOutOfScopeFiles(
        ["./src\\api\\users.ts", "src/service/tasks.ts", "src/api-v2/users.ts", "README.md"],
        ["./src/api/", "src\\service\\tasks.ts"],
      ),
    ).toEqual(["src/api-v2/users.ts", "README.md"]);
  });

  it("succeeds (NEEDS_REVIEW) and returns warnings when files_modified is outside scope_files", async () => {
    const { head, service, epic, createApprovedTask } = await inplaceHandoffFixture("inplace");
    const taskId = await createApprovedTask("t-outside-modified", ["src/service/tasks.ts"]);
    await service.callTool("manage_task", {
      action: "start",
      task_id: taskId,
      agent_alias: "be",
    });

    const done = await service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: {
        files_modified: ["./src/service/tasks.ts", "src\\other\\extra.ts"],
        key_decisions: [],
        notes_for_next_agent: "Completed with an out-of-scope file",
        verification_command: "pnpm test: 2 passed, 0 failed",
        git_branch: `catenext/epic-${epic.id.slice(0, 8)}`,
        last_commit_hash: head,
      },
    });

    expect(done.status).toBe("NEEDS_REVIEW");
    expect(done.warnings).toEqual(["Changed file(s) outside scope_files: src/other/extra.ts"]);
  });

  it("warns on out-of-scope changes detected from Git commit and working tree", async () => {
    const { root, service, epic, createApprovedTask } = await inplaceHandoffFixture("inplace");
    const taskId = await createApprovedTask("t-outside-git", ["src/in-scope"]);
    await service.callTool("manage_task", {
      action: "start",
      task_id: taskId,
      agent_alias: "be",
    });

    await mkdir(join(root, "src", "in-scope"), { recursive: true });
    await mkdir(join(root, "src", "outside"), { recursive: true });
    await writeFile(join(root, "src", "in-scope", "ok.ts"), "export const ok = 1;\n");
    await writeFile(join(root, "src", "outside", "committed.ts"), "export const extra = 1;\n");
    const commitSha = commitAll(root, "feat: add files");
    await writeFile(join(root, "src", "outside", "dirty.ts"), "export const dirty = 1;\n");

    const done = await service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: {
        files_modified: ["src/in-scope/ok.ts"],
        key_decisions: [],
        notes_for_next_agent: "Committed and left dirty file",
        verification_command: "pnpm test: 2 passed, 0 failed",
        git_branch: `catenext/epic-${epic.id.slice(0, 8)}`,
        last_commit_hash: commitSha,
      },
    });

    expect(done.status).toBe("NEEDS_REVIEW");
    expect(done.warnings).toHaveLength(1);
    expect(done.warnings?.[0]).toContain("src/outside/committed.ts");
    expect(done.warnings?.[0]).toContain("src/outside/dirty.ts");
    expect(done.warnings?.[0]).not.toContain("src/in-scope/ok.ts");
  });

  it("omits warnings when all changes match scope_files (exact match and directory prefix)", async () => {
    const { root, service, epic, createApprovedTask } = await inplaceHandoffFixture("inplace");
    const taskId = await createApprovedTask("t-in-scope", [
      "src/service/tasks.ts",
      "src/handlers/",
    ]);
    await service.callTool("manage_task", {
      action: "start",
      task_id: taskId,
      agent_alias: "be",
    });

    await mkdir(join(root, "src", "service"), { recursive: true });
    await mkdir(join(root, "src", "handlers", "nested"), { recursive: true });
    await writeFile(join(root, "src", "service", "tasks.ts"), "export const a = 1;\n");
    await writeFile(join(root, "src", "handlers", "nested", "done.ts"), "export const b = 2;\n");
    const commitSha = commitAll(root, "feat: scoped work");

    const done = await service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: {
        files_modified: ["./src/service/tasks.ts", "src\\handlers\\nested\\done.ts"],
        key_decisions: [],
        notes_for_next_agent: "All within scope",
        verification_command: "pnpm test: 3 passed, 0 failed",
        git_branch: `catenext/epic-${epic.id.slice(0, 8)}`,
        last_commit_hash: commitSha,
      },
    });

    expect(done.status).toBe("NEEDS_REVIEW");
    expect(done.warnings).toBeUndefined();
  });

  it("omits warnings when scope_files is empty", async () => {
    const { head, service, epic, createApprovedTask } = await inplaceHandoffFixture("inplace");
    const taskId = await createApprovedTask("t-no-scope");
    await service.callTool("manage_task", {
      action: "start",
      task_id: taskId,
      agent_alias: "be",
    });

    const done = await service.callTool("manage_task", {
      action: "record",
      task_id: taskId,
      handoff_summary: {
        files_modified: ["anywhere/file.ts"],
        key_decisions: [],
        notes_for_next_agent: "Unscoped task",
        verification_command: "pnpm test: 1 passed, 0 failed",
        git_branch: `catenext/epic-${epic.id.slice(0, 8)}`,
        last_commit_hash: head,
      },
    });

    expect(done.status).toBe("NEEDS_REVIEW");
    expect(done.warnings).toBeUndefined();
  });

  it("displays scope warnings in CLI task record text and JSON modes without failing", async () => {
    const { root, service, createApprovedTask } = await inplaceHandoffFixture("inplace");

    // Text mode
    const textTask = await createApprovedTask("t-cli-text", ["src/allowed.ts"]);
    await service.callTool("manage_task", {
      action: "start",
      task_id: textTask,
      agent_alias: "be",
    });
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "other.ts"), "export const x = 1;\n");
    commitAll(root, "feat: out of scope text");

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await taskRecord(service, textTask, {
      notes: "CLI text handoff",
      decision: [],
      file: ["src/other.ts"],
      verify: "pnpm test: 1 passed, 0 failed",
      cwd: root,
    });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("NEEDS_REVIEW"));
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Changed file(s) outside scope_files: src/other.ts"),
    );

    // JSON mode
    const jsonTask = await createApprovedTask("t-cli-json", ["src/allowed.ts"]);
    await service.callTool("manage_task", {
      action: "start",
      task_id: jsonTask,
      agent_alias: "be",
    });
    logSpy.mockClear();
    errSpy.mockClear();
    await taskRecord(service, jsonTask, {
      notes: "CLI json handoff",
      decision: [],
      file: ["src/other.ts"],
      verify: "pnpm test: 1 passed, 0 failed",
      json: true,
      cwd: root,
    });
    const parsed = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as {
      status: string;
      warnings?: string[];
    };
    expect(parsed.status).toBe("NEEDS_REVIEW");
    expect(parsed.warnings).toEqual(["Changed file(s) outside scope_files: src/other.ts"]);
  });
});
