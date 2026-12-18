import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CatenextConfigSchema, EPIC_TEMPLATES, TASK_TEMPLATES } from "@catenext/shared";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SUBAGENT_MARKER } from "../agents/subagents.js";
import { registerEpicCommands } from "../commands/epic.js";
import { registerTaskCommands } from "../commands/task.js";
import { LocalStore } from "../db/store.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { taskBlock, taskRecord, taskReset, taskStart } from "./handlers/orchestrator-lifecycle.js";
import { boardShow, emptyBoardSummary } from "./handlers/planning-board.js";
import {
  draftCreatedMessage,
  PlanningInputError,
  prepare,
  readJsonInput,
} from "./handlers/planning-context.js";
import {
  docArchive,
  docGet,
  docList,
  docRestore,
  docSave,
  searchShow,
} from "./handlers/planning-doc-search.js";
import {
  epicArchiveDone,
  epicCreate,
  epicList,
  epicTemplates,
  epicUpdate,
} from "./handlers/planning-epic.js";
import {
  personaList,
  personaRemove,
  personaSet,
  regenPersonaSubagents,
} from "./handlers/planning-persona.js";
import {
  taskBrief,
  taskCancel,
  taskCreate,
  taskDeps,
  taskTemplates,
  taskUpdate,
} from "./handlers/planning-task.js";

let root: string;
let service: LocalService;

function parseLastLog<T>(logs: string[]): T {
  const last = logs.at(-1);
  if (last === undefined) throw new Error("Expected console.log output");
  return JSON.parse(last) as T;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-planning-"));
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "PlanningTest",
    repo_name: "be",
    platforms: ["cursor"],
  });
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, ".catenext", "config.yaml"), JSON.stringify(config));
  service = new LocalService(root, config);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rmTemp(root);
});

describe("readJsonInput & prepare", () => {
  it("reads JSON from file and stdin ('-') and rejects missing/invalid JSON", async () => {
    const filePath = join(root, "input.json");
    await writeFile(filePath, '{"ok":true,"n":1}');
    await expect(readJsonInput(filePath)).resolves.toEqual({ ok: true, n: 1 });

    await expect(readJsonInput(join(root, "missing.json"))).rejects.toThrow(
      /Tidak bisa membaca .*missing\.json/,
    );

    const badPath = join(root, "bad.json");
    await writeFile(badPath, "{not-json");
    await expect(readJsonInput(badPath)).rejects.toThrow(/bukan JSON yang valid/);

    // Simulate stdin ('-')
    const emitter = new EventEmitter() as EventEmitter & { setEncoding: (enc: string) => void };
    emitter.setEncoding = vi.fn();
    vi.spyOn(process, "stdin", "get").mockReturnValue(emitter as unknown as typeof process.stdin);
    const pending = readJsonInput("-");
    emitter.emit("data", '{"tasks":[');
    emitter.emit("data", "]}");
    emitter.emit("end");
    await expect(pending).resolves.toEqual({ tasks: [] });
  });

  it("prepare scrubs secrets and formats validation errors cleanly", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const schema = z.object({
      title: z.string().min(2),
      lease_id: z.string().uuid(),
    });

    const valid = prepare(
      schema,
      {
        title: "Use Bearer ghp_1234567890abcdefghijklmnopqrstuvwxyz token",
        lease_id: randomUUID(),
      },
      ["lease_id"],
    );
    expect(valid.title).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwxyz");
    expect(errSpy).toHaveBeenCalledTimes(1);

    expect(() => prepare(schema, { title: "x", lease_id: "bad" }, [])).toThrowError(
      PlanningInputError,
    );
    try {
      prepare(schema, { title: "x", lease_id: "bad" }, []);
    } catch (err) {
      expect((err as Error).message).toContain("Input tidak valid");
      expect((err as Error).message).toContain("title:");
    }
  });
});

describe("planning epic handlers", () => {
  it("epicTemplates lists EPIC_TEMPLATES as JSON and text", () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    epicTemplates(true);
    const parsed = parseLastLog<{ templates: typeof EPIC_TEMPLATES }>(logs);
    expect(parsed.templates.map((t) => t.id)).toEqual(EPIC_TEMPLATES.map((t) => t.id));

    logs.length = 0;
    epicTemplates(false);
    expect(logs.join("\n")).toContain("fitur-login");
    expect(logs.join("\n")).toContain("crud-api");
    expect(logs.join("\n")).toContain("rbac-permission");
    expect(logs.join("\n")).toContain("halaman-fitur");
    expect(logs.join("\n")).toContain("migrasi-skema");
  });

  it("epicList handles empty and populated states in text and JSON", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    await epicList(service, false);
    expect(logs.at(-1)).toContain("Belum ada epic");

    await epicCreate(service, "Core API", { description: "Init", json: false });
    expect(logs.join("\n")).toContain('✓ Epic "Core API" dibuat');

    logs.length = 0;
    await epicList(service, false);
    expect(logs.at(-1)).toContain("Core API  (belum ada task)");

    logs.length = 0;
    await epicList(service, true);
    const listJson = parseLastLog<{ epics: Array<{ title: string }> }>(logs);
    expect(listJson.epics.map((e) => e.title)).toContain("Core API");
  });

  it("epicCreate --template creates epic + draft tasks and epicUpdate edits it (JSON and text)", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    await epicCreate(service, undefined, { template: "fitur-login", json: true });
    const created = parseLastLog<{
      epic: { id: string; title: string };
      created: Array<{ ref: string; task_id: string; status: string }>;
    }>(logs);
    expect(created.epic.title).toBe("Fitur login email + password");
    expect(created.created).toHaveLength(3);
    expect(created.created.every((t) => t.status === "DRAFT")).toBe(true);

    // Custom title/description with --template in text mode
    logs.length = 0;
    await epicCreate(service, "Custom CRUD", {
      template: "crud-api",
      description: "Custom crud desc",
      json: false,
    });
    expect(logs.join("\n")).toContain('Epic "Custom CRUD" dibuat dari template "crud-api"');
    expect(logs.at(-1)).toBe(draftCreatedMessage(3));
    expect(logs.at(-1)).toContain("`catenext brief`");
    expect(logs.at(-1)).toContain("`catenext task approve <id> --if-snapshot <approval_snapshot>`");
    expect(logs.join("\n")).not.toMatch(/setujui dengan catenext task approve <id> sebelum/);

    await epicUpdate(service, created.epic.id, {
      title: "Login v2",
      description: "Updated desc",
      json: true,
    });
    const updated = parseLastLog<{ epic: { title: string; description: string } }>(logs);
    expect(updated.epic.title).toBe("Login v2");
    expect(updated.epic.description).toBe("Updated desc");

    logs.length = 0;
    await epicUpdate(service, created.epic.id, { title: "Login v3", json: false });
    expect(logs.at(-1)).toContain('✓ Epic "Login v3" diperbarui');
  });

  it("epicCreate and epicUpdate reject invalid inputs", async () => {
    await expect(epicCreate(service, undefined, { template: "nonexistent" })).rejects.toThrow(
      /Template epic tidak ditemukan/,
    );
    await expect(epicCreate(service, undefined, {})).rejects.toThrow(/Judul epic wajib diisi/);
    await expect(epicUpdate(service, randomUUID(), {})).rejects.toThrow(
      /Berikan minimal --title atau --description/,
    );
  });
});

describe("catenext epic delete", () => {
  async function runDelete(epicId: string, ...flags: string[]) {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const program = new Command().exitOverride();
    registerEpicCommands(program);
    try {
      await program.parseAsync(["epic", "delete", epicId, ...flags], { from: "user" });
      return process.exitCode;
    } finally {
      cwd.mockRestore();
      process.exitCode = previousExitCode;
    }
  }

  it("deletes an empty epic by exact ID and returns JSON", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((message: string) => logs.push(message));
    const { epic } = await service.callTool("create_epic", { title: "Empty epic" });
    const { epic: other } = await service.callTool("create_epic", { title: "Empty epic" });

    expect(await runDelete(epic.id, "--json")).toBeUndefined();
    expect(parseLastLog(logs)).toEqual({ epic_id: epic.id, title: epic.title, deleted: true });
    const { epics } = await service.callTool("list_epics", { include_archived: true });
    expect(epics.map(({ id }) => id)).toEqual([other.id]);
  });

  it("refuses to delete an epic with a task or a run record", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { epic } = await service.callTool("create_epic", { title: "Epic with tasks" });
    const { epic: completedRun } = await service.callTool("create_epic", {
      title: "Epic with run",
    });
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [{ ref: "draft", title: "Draft task", prompt_instruction: "Retain this task" }],
    });
    const db = new DatabaseSync(service.stateFile);
    try {
      db.prepare(
        `INSERT INTO epic_runs (project_id, epic_id, repo, closed, state_json)
         SELECT project_id, id, 'be', 1, '{}' FROM epics WHERE id = ?`,
      ).run(completedRun.id);
    } finally {
      db.close();
    }

    expect(await runDelete(epic.id)).toBe(1);
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining("[epic_has_tasks]"));
    expect(await runDelete(completedRun.id)).toBe(1);
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining("[epic_has_run]"));
    expect(await runDelete(randomUUID())).toBe(1);
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining("[not_found]"));
    const { epics } = await service.callTool("list_epics", {});
    expect(new Set(epics.map(({ id }) => id))).toEqual(new Set([epic.id, completedRun.id]));
    const { tasks } = await service.callTool("get_project_board", {});
    expect(tasks.map(({ id }) => id)).toEqual(created.map(({ task_id }) => task_id));
  });
});

describe("taskUpdate scope_files / verify / doc_refs", () => {
  async function makeTask(): Promise<string> {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { epic } = await service.callTool("create_epic", { title: "E" });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => logs.push(String(m)));
    await taskCreate(service, { epic: epic.id, title: "T", prompt: "P", json: true });
    const res = parseLastLog<{ created: Array<{ task_id: string }> }>(logs);
    vi.restoreAllMocks();
    return res.created[0]?.task_id ?? "";
  }

  it("sets, replaces and clears scope_files and doc_refs, and sets/replaces verify (--json)", async () => {
    const id = await makeTask();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => logs.push(String(m)));
    type Out = {
      task: { scope_files?: string[]; verify_command?: string; doc_refs?: string[] };
    };

    await taskUpdate(service, id, {
      scopeFiles: ["a.ts", "b.ts"],
      verify: "pnpm test",
      docRefs: ["doc-1"],
      json: true,
    });
    let out = parseLastLog<Out>(logs);
    expect(out.task.scope_files).toEqual(["a.ts", "b.ts"]);
    expect(out.task.verify_command).toBe("pnpm test");
    expect(out.task.doc_refs).toEqual(["doc-1"]);

    await taskUpdate(service, id, {
      scopeFiles: ["c.ts"],
      verify: "pnpm lint",
      docRefs: ["doc-2", "doc-3"],
      json: true,
    });
    out = parseLastLog<Out>(logs);
    expect(out.task.scope_files).toEqual(["c.ts"]);
    expect(out.task.verify_command).toBe("pnpm lint");
    expect(out.task.doc_refs).toEqual(["doc-2", "doc-3"]);

    await taskUpdate(service, id, { clearScopeFiles: true, json: true });
    out = parseLastLog<Out>(logs);
    expect(out.task.scope_files ?? []).toEqual([]);
    expect(out.task.verify_command).toBe("pnpm lint");
    expect(out.task.doc_refs).toEqual(["doc-2", "doc-3"]);

    await taskUpdate(service, id, { clearDocRefs: true, json: true });
    out = parseLastLog<Out>(logs);
    expect(out.task.doc_refs ?? []).toEqual([]);

    await taskUpdate(service, id, { clearVerify: true, json: true });
    out = parseLastLog<Out>(logs);
    expect(out.task.verify_command).toBeUndefined();
    expect(out.task).not.toHaveProperty("verify_command");
  });

  it("rejects invalid input per field and conflicting clear flags", async () => {
    const id = await makeTask();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      taskUpdate(service, id, { scopeFiles: Array.from({ length: 31 }, (_, i) => `f${i}`) }),
    ).rejects.toThrow(/scope_files/);
    await expect(taskUpdate(service, id, { scopeFiles: [""] })).rejects.toThrow(/scope_files/);
    await expect(taskUpdate(service, id, { verify: "   " })).rejects.toThrow(/verify_command/);
    await expect(taskUpdate(service, id, { verify: "x".repeat(301) })).rejects.toThrow(
      /verify_command/,
    );
    await expect(
      taskUpdate(service, id, { docRefs: Array.from({ length: 11 }, (_, i) => `d${i}`) }),
    ).rejects.toThrow(/doc_refs/);
    await expect(taskUpdate(service, id, { docRefs: ["x".repeat(161)] })).rejects.toThrow(
      /doc_refs/,
    );
    await expect(
      taskUpdate(service, id, { scopeFiles: ["a"], clearScopeFiles: true }),
    ).rejects.toThrow(/--clear-scope-files/);
    await expect(taskUpdate(service, id, { docRefs: ["a"], clearDocRefs: true })).rejects.toThrow(
      /--clear-doc-refs/,
    );
    await expect(taskUpdate(service, id, { verify: "a", clearVerify: true })).rejects.toThrow(
      /--clear-verify/,
    );
    await expect(taskUpdate(service, id, {})).rejects.toThrow(/--clear-verify/);
  });
});

describe("planning task handlers", () => {
  it("taskCreate supports inline flags, { tasks: [...] } file, array file, taskUpdate, taskDeps, and taskCancel", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    await service.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["be"] });
    const { epic } = await service.callTool("create_epic", { title: "API" });

    // Inline create #1 with explicit flags
    await taskCreate(service, {
      epic: epic.id,
      title: "Setup DB",
      prompt: "Create schema",
      ref: "db",
      persona: "be",
      role: "backend",
      repo: "be",
      requiresApproval: true,
      json: true,
    });
    const t1Res = parseLastLog<{ created: Array<{ ref: string; task_id: string }> }>(logs);
    const t1 = t1Res.created[0];
    expect(t1?.ref).toBe("db");
    const t1Id = t1?.task_id ?? "";

    // Inline create #2 with default ref ("t1") and dependsOn, text mode
    logs.length = 0;
    await taskCreate(service, {
      epic: epic.id,
      title: "Add route",
      prompt: "Create /items",
      dependsOn: [t1Id],
      json: false,
    });
    expect(logs.join("\n")).toContain("+ t1");
    expect(logs.join("\n")).toContain("1 task diajukan sebagai DRAFT");
    expect(logs.at(-1)).toBe(
      "\n✓ 1 task diajukan sebagai DRAFT. Tinjau kartu persetujuan lewat `catenext brief`, lalu setujui sendiri di terminal Anda dengan `catenext task approve <id> --if-snapshot <approval_snapshot>` sebelum agen bisa mengambilnya.",
    );
    const boardAfter2 = await service.callTool("get_project_board", { epic_id: epic.id });
    const t2Id = boardAfter2.tasks.find((t) => t.title === "Add route")?.id ?? "";

    // --file with array payload
    const arrayFile = join(root, "plan-array.json");
    await writeFile(
      arrayFile,
      JSON.stringify([{ ref: "tests", title: "Tests", prompt_instruction: "Write tests" }]),
    );
    await taskCreate(service, { epic: epic.id, file: arrayFile, json: true });
    const t3Res = parseLastLog<{ created: Array<{ ref: string; task_id: string }> }>(logs);
    const t3Id = t3Res.created[0]?.task_id ?? "";

    // --file with { tasks: [...] } object payload
    const objFile = join(root, "plan-obj.json");
    await writeFile(
      objFile,
      JSON.stringify({
        tasks: [{ ref: "docs", title: "Docs", prompt_instruction: "Write API docs" }],
      }),
    );
    await taskCreate(service, { epic: epic.id, file: objFile, json: true });
    const t4Res = parseLastLog<{ created: Array<{ ref: string; task_id: string }> }>(logs);
    expect(t4Res.created[0]?.ref).toBe("docs");

    // taskUpdate JSON + clearStale
    const updateSpy = vi.spyOn(service, "updateTask");
    await taskUpdate(service, t2Id, {
      title: "Add CRUD route",
      prompt: "Create /items CRUD",
      persona: "be",
      role: "backend",
      repo: "be",
      clearStale: true,
      json: true,
    });
    expect(updateSpy).toHaveBeenCalledWith(
      t2Id,
      expect.objectContaining({ is_stale: false, role: "backend", target_repo: "be" }),
    );
    const upd = parseLastLog<{ task: { title: string; persona: string; stale?: boolean } }>(logs);
    expect(upd.task.title).toBe("Add CRUD route");
    expect(upd.task.persona).toBe("be");
    expect(upd.task.stale).toBeFalsy();

    // taskUpdate text mode
    logs.length = 0;
    await taskUpdate(service, t2Id, { title: "Add CRUD route v2", json: false });
    expect(logs.at(-1)).toContain('✓ Task "Add CRUD route v2" diperbarui');

    // taskDeps JSON + text + clear deps
    await taskDeps(service, t3Id, [t2Id], { json: true });
    const deps = parseLastLog<{ task_id: string; depends_on: string[] }>(logs);
    expect(deps.depends_on).toEqual([t2Id]);

    logs.length = 0;
    await taskDeps(service, t3Id, [], { json: false });
    expect(logs.at(-1)).toContain(`✓ Dependensi task ${t3Id} diperbarui (0 dependensi).`);

    // taskCancel JSON + text
    await taskCancel(service, t3Id, { json: true });
    const cancelled = parseLastLog<{ task_id: string; cancelled: boolean }>(logs);
    expect(cancelled).toEqual({
      task_id: t3Id,
      title: "Tests",
      previous_status: "DRAFT",
      cancelled: true,
    });

    const t4Id = t4Res.created[0]?.task_id ?? "";
    logs.length = 0;
    await taskCancel(service, t4Id, { json: false });
    expect(logs.at(-1)).toContain('✓ Task "Docs"');
    expect(logs.at(-1)).toContain("dibatalkan (status sebelumnya: DRAFT)");
  });

  it("taskCreate and taskUpdate reject invalid option combinations and missing fields", async () => {
    const epicId = randomUUID();
    const taskId = randomUUID();

    await expect(
      taskCreate(service, { epic: epicId, file: "plan.json", title: "Mix" }),
    ).rejects.toThrow(/Jangan gabungkan --file dengan flag inline/);

    await expect(
      taskCreate(service, { epic: epicId, file: "plan.json", dependsOn: [randomUUID()] }),
    ).rejects.toThrow(/Jangan gabungkan --file dengan flag inline/);

    await expect(taskCreate(service, { epic: epicId, title: "Only title" })).rejects.toThrow(
      /Wajib isi --file <path>, --template <nama>, atau mode inline/,
    );

    await expect(taskCreate(service, { epic: epicId })).rejects.toThrow(
      /Wajib isi --file <path>, --template <nama>, atau mode inline/,
    );

    await expect(taskUpdate(service, taskId, {})).rejects.toThrow(
      /Berikan minimal satu field untuk diperbarui/,
    );

    await expect(
      taskCreate(service, { epic: epicId, file: "plan.json", template: "migration" }),
    ).rejects.toThrow(/Jangan gabungkan --file dengan flag inline\/template/);

    await expect(taskCreate(service, { epic: epicId, template: "tidak-ada" })).rejects.toThrow(
      /Template task tidak ditemukan/,
    );

    await expect(taskDeps(service, taskId, ["not-a-uuid"], {})).rejects.toThrowError(
      PlanningInputError,
    );
  });

  it("taskTemplates lists TASK_TEMPLATES in JSON and text", () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    taskTemplates(true);
    const parsed = parseLastLog<{ templates: Array<{ id: string }> }>(logs);
    expect(parsed.templates.map((t) => t.id)).toEqual(TASK_TEMPLATES.map((t) => t.id));

    logs.length = 0;
    taskTemplates(false);
    const text = logs.join("\n");
    expect(text).toContain("migration");
    expect(text).toContain("crud-endpoint");
    expect(text).toContain("permission");
    expect(text).toContain("page-component");
  });

  it("taskCreate --template creates complete DRAFT with stack-specific scope_files, verify_command, and prompt_instruction", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    const goConfig = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: randomUUID(),
      repo_name: "be",
      stack: ["go"],
      project_context: {
        schema_version: 1,
        work_style: "balanced",
        platforms: ["claude-code"],
        persona_seed: "matched",
        stack: ["go"],
        folder_map: [],
        conventions: { commit: "conventional" },
        commands: {
          test_scoped: ["go", "test", "./internal/..."],
        },
        docs_index: [],
        confirmed: true,
        detected_at: "2026-12-01T00:00:00Z",
        fingerprint: "a".repeat(64),
      },
    });
    const goService = new LocalService(root, goConfig);
    await goService.callTool("upsert_persona", { alias: "be", role: "backend", repos: ["be"] });
    const { epic } = await goService.callTool("create_epic", { title: "Go API" });

    await taskCreate(goService, {
      epic: epic.id,
      template: "crud-endpoint",
      title: "CRUD endpoint invoices",
      json: true,
    });
    const created = parseLastLog<{
      created: Array<{ ref: string; task_id: string; status: string }>;
    }>(logs);
    expect(created.created[0]?.status).toBe("DRAFT");
    expect(created.created[0]?.ref).toBe("crud-endpoint");

    const detail = await new LocalStore(goService.stateFile).read(goConfig.project_id, (p) =>
      p.tasks.find((t) => t.id === created.created[0]?.task_id),
    );
    expect(detail?.status).toBe("DRAFT");
    expect(detail?.title).toBe("CRUD endpoint invoices");
    expect(detail?.role).toBe("backend");
    expect(detail?.scope_files).toEqual([
      "internal/handler/",
      "internal/service/",
      "internal/repository/",
    ]);
    expect(detail?.verify_command).toBe("go test ./internal/...");
    expect(detail?.instruction).toContain("handler");
  });

  it("catenext task create --template auto-detects stack when config.stack is empty", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "web", dependencies: { next: "15.0.0", react: "19.0.0" } }),
    );
    await writeFile(
      join(root, ".catenext", "config.yaml"),
      [
        "schema_version: 1",
        `project_id: ${service.getConfig().project_id}`,
        "repo_name: be",
        "stack: []",
      ].join("\n"),
    );

    const { epic } = await service.callTool("create_epic", { title: "UI" });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const program = new Command().exitOverride();
    registerTaskCommands(program);
    try {
      await program.parseAsync(
        ["task", "create", "--epic", epic.id, "--template", "page-component", "--json"],
        { from: "user" },
      );
    } finally {
      cwd.mockRestore();
    }

    const created = parseLastLog<{
      created: Array<{ ref: string; task_id: string; status: string }>;
    }>(logs);
    expect(created.created[0]?.status).toBe("DRAFT");
    const detail = await new LocalStore(service.stateFile).read(
      service.getConfig().project_id,
      (p) => p.tasks.find((t) => t.id === created.created[0]?.task_id),
    );
    expect(detail?.role).toBe("ui");
    expect(detail?.scope_files).toEqual(["app/", "src/components/", "src/lib/"]);
    expect(detail?.verify_command).toBe("npm test");
    expect(detail?.instruction).toContain("App Router");
  });
});

describe("persona, board, doc, and search handlers", () => {
  it("handles personaList, personaSet, boardShow, docList, docGet, docSave, and searchShow errors", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    await personaList(service, false);
    expect(logs.at(-1)).toContain("Belum ada persona");

    await personaSet(service, "be", "backend", ["Write tests"], false, ["be"]);
    expect(logs.at(-1)).toContain('✓ Persona "be" (backend) dibuat');

    logs.length = 0;
    await regenPersonaSubagents(root, service, { platforms: ["cursor"] });
    const stubPath = join(root, ".cursor", "agents", "be.md");
    expect(existsSync(stubPath)).toBe(true);
    await expect(readFile(stubPath, "utf8")).resolves.toContain(SUBAGENT_MARKER);
    expect(logs.join("\n")).toContain("Mulai ulang klien MCP/IDE");

    logs.length = 0;
    await personaRemove(service, "be", false);
    expect(logs.at(-1)).toContain('✓ Persona "be" dihapus');

    logs.length = 0;
    await regenPersonaSubagents(root, service, { platforms: ["cursor"] });
    expect(existsSync(stubPath)).toBe(false);

    await personaSet(service, "be", "backend", ["Write tests"], false, ["be"]);

    logs.length = 0;
    await personaList(service, false);
    expect(logs.join("\n")).toContain("be (backend, repo be, proyek)");
    expect(logs.join("\n")).toContain("- Write tests");

    const { epic } = await service.callTool("create_epic", { title: "BoardEpic" });
    await taskCreate(service, {
      epic: epic.id,
      title: "BoardTask",
      prompt: "Do work",
      persona: "be",
    });

    logs.length = 0;
    await boardShow(service, { epic: epic.id, status: ["DRAFT"], json: false });
    expect(logs.join("\n")).toContain("# BoardEpic");
    expect(logs.join("\n")).toContain("STATUS");
    expect(logs.join("\n")).toContain("DRAFT");
    expect(logs.join("\n")).toContain("BoardTask");
    expect(logs.join("\n")).not.toContain("\u001b[");

    logs.length = 0;
    await docList(service, { json: false });
    expect(logs.at(-1)).toContain("Belum ada dokumen proyek");

    const docFile = join(root, "blueprint.md");
    await writeFile(docFile, "# Blueprint\nDetails\n\n## Scope\n\nNarrow.\n");
    await docSave(service, "blueprint", {
      file: docFile,
      title: "Blueprint",
      kind: "blueprint",
      json: false,
    });
    expect(logs.at(-1)).toContain('✓ Dokumen "blueprint" dibuat (v1)');

    logs.length = 0;
    await docGet(service, "blueprint", { json: false });
    expect(logs.join("\n")).toContain("<!-- blueprint v1 (blueprint) -->");
    expect(logs.join("\n")).toContain("# Blueprint");

    logs.length = 0;
    await docGet(service, "blueprint", { json: false, outline: true });
    expect(logs.join("\n")).toContain("· outline");
    expect(logs.join("\n")).toContain("# Blueprint");
    expect(logs.join("\n")).toContain("## Scope");

    logs.length = 0;
    await docGet(service, "blueprint", { json: false, section: "Scope" });
    expect(logs.join("\n")).toContain("· bagian: Scope");
    expect(logs.join("\n")).toContain("Narrow.");

    await expect(
      docGet(service, "blueprint", { json: false, outline: true, section: "Scope" }),
    ).rejects.toThrow(/Jangan gabungkan --outline dengan --section/);

    await docArchive(service, "blueprint", false);
    expect(logs.at(-1)).toContain('✓ Dokumen "blueprint" diarsipkan');

    logs.length = 0;
    await docList(service, { json: false });
    expect(logs.join("\n")).not.toContain("blueprint");

    await docList(service, { json: false, includeArchived: true });
    expect(logs.join("\n")).toContain("blueprint");
    expect(logs.join("\n")).toContain("[arsip]");

    await docRestore(service, "blueprint", false);
    expect(logs.at(-1)).toContain('✓ Dokumen "blueprint" dipulihkan');

    await expect(searchShow("auth", { source: ["bogus"] })).rejects.toThrow(
      /Sumber pencarian tidak valid: bogus/,
    );
  });

  it("boardShow defaults to active epics + compact single-line JSON, supports --all/--pretty, and epicArchiveDone", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    await personaSet(service, "be", "backend", ["Write tests"], false, ["be"]);
    const { epic: activeEpic } = await service.callTool("create_epic", { title: "ActiveEpic" });
    await taskCreate(service, {
      epic: activeEpic.id,
      title: "ActiveTask",
      prompt: "Still TODO",
      persona: "be",
    });

    const { epic: doneEpic } = await service.callTool("create_epic", { title: "CompletedEpic" });
    const created = await service.callTool("create_tasks", {
      epic_id: doneEpic.id,
      tasks: [{ ref: "t1", title: "DoneTask", prompt_instruction: "Finish it" }],
    });
    const doneTaskId = created.created[0]?.task_id ?? "";
    expect(doneTaskId).not.toBe("");
    const planCard = (await service.callTool("session_brief", {})).pending_approvals.find(
      (a) => a.task_id === doneTaskId,
    );
    await service.callTool(
      "manage_task",
      { action: "approve_plan", task_id: doneTaskId },
      { approvalSnapshot: planCard?.approval_snapshot },
    );
    await service.callTool("manage_task", {
      action: "start",
      task_id: doneTaskId,
      agent_alias: "be",
    });
    await service.callTool("manage_task", {
      action: "record",
      task_id: doneTaskId,
      handoff_summary: {
        files_modified: [],
        key_decisions: [],
        notes_for_next_agent: "Done",
        verification_command: "true: 1 passed, 0 failed",
        git_branch: "main",
        last_commit_hash: "0000000000000000000000000000000000000000",
      },
    });
    const revCard = (await service.callTool("session_brief", {})).pending_approvals.find(
      (a) => a.task_id === doneTaskId,
    );
    await service.callTool(
      "manage_task",
      { action: "approve", task_id: doneTaskId },
      { approvalSnapshot: revCard?.approval_snapshot },
    );

    // Default boardShow omits DONE epic and prints footer
    logs.length = 0;
    await boardShow(service, { json: false });
    const defaultText = logs.join("\n");
    expect(defaultText).toContain("ActiveEpic");
    expect(defaultText).not.toContain("CompletedEpic");
    expect(defaultText).toContain("+ 1 completed epics (use --all or catenext epic list)");

    // --all includes DONE epic
    logs.length = 0;
    await boardShow(service, { all: true, json: false });
    expect(logs.join("\n")).toContain("CompletedEpic");

    // --json is single-line compact; --pretty is multi-line
    logs.length = 0;
    await boardShow(service, { json: true });
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("\n");
    expect(JSON.parse(logs[0] ?? "{}").done_epic_count).toBe(1);

    logs.length = 0;
    await boardShow(service, { json: true, pretty: true });
    expect(logs[0]).toContain("\n");

    // epicArchiveDone dry-run then apply
    logs.length = 0;
    await epicArchiveDone(service, { keep: 0, dryRun: true, json: true });
    const dryRes = JSON.parse(logs[0] ?? "{}");
    expect(dryRes.dry_run).toBe(true);
    expect(dryRes.archived_epics).toHaveLength(1);

    logs.length = 0;
    await epicArchiveDone(service, { keep: 0, dryRun: false, json: false });
    expect(logs.join("\n")).toContain("Diarsipkan 1 epic DONE");
  });

  it("boardShow keeps registered personas and repos visible on a board with 0 tasks", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => logs.push(String(msg)));

    await boardShow(service, { json: false });
    expect(logs.join("\n")).toContain("0 task · 0 persona · langkah berikut: tambahkan persona");

    await personaSet(service, "be", "backend", ["Write tests"], false, ["api"]);
    await personaSet(service, "dx", "dx", ["CLI UX"], false, []);
    logs.length = 0;
    await boardShow(service, { json: false });
    let text = logs.join("\n");
    expect(text).toContain("@be");
    expect(text).toContain("(backend · api)");
    expect(text).toContain("@dx");
    expect(text).toContain("0 task · 2 persona · langkah berikut: buat epic");

    const { epic } = await service.callTool("create_epic", { title: "EmptyEpic" });
    logs.length = 0;
    await boardShow(service, { json: true });
    const json = JSON.parse(logs[0] ?? "{}");
    expect(json.personas.map((p: { alias: string }) => p.alias)).toEqual(["be", "dx"]);
    expect(json.repos).toEqual(expect.arrayContaining([{ repo: "api", personas: ["be"] }]));

    logs.length = 0;
    await boardShow(service, { json: false });
    text = logs.join("\n");
    expect(text).toContain("EmptyEpic");
    expect(text).toContain("0 task · 2 persona · langkah berikut: ajukan task DRAFT");

    await taskCreate(service, { epic: epic.id, title: "First", prompt: "Do it", persona: "be" });
    logs.length = 0;
    await boardShow(service, { json: false });
    expect(logs.join("\n")).not.toContain("0 task ·");
    logs.length = 0;
    await boardShow(service, { json: true });
    expect(JSON.parse(logs[0] ?? "{}").personas).toEqual([]);
  });

  it("emptyBoardSummary picks the next step from personas and epics", () => {
    const persona = { alias: "be", role: "backend" as const, rules: [], repos: [] };
    const epic = { id: randomUUID(), title: "E", counts: {} };
    expect(emptyBoardSummary({ personas: [], epics: [] })).toMatch(/0 persona .*persona set/);
    expect(emptyBoardSummary({ personas: [persona], epics: [] })).toMatch(
      /1 persona .*epic create/,
    );
    expect(emptyBoardSummary({ personas: [persona], epics: [epic] })).toMatch(/task create --epic/);
  });
});

describe("taskBrief budget", () => {
  async function seedTask(withDoc: boolean, instruction = "Do the thing.") {
    await service.callTool("upsert_persona", {
      alias: "be",
      role: "backend",
      rules: ["Persona rule alpha for boilerplate", "Persona rule beta for boilerplate"],
    });
    if (withDoc) {
      await service.callTool("save_document", {
        slug: "api-spec",
        title: "API Spec",
        kind: "api_contract",
        content: `# Endpoints\n${"GET /health returns 200. ".repeat(20)}\n`,
      });
    }
    const { epic } = await service.callTool("create_epic", { title: "Brief" });
    const created = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [
        {
          ref: "t",
          title: "Budget task",
          prompt_instruction: instruction,
          persona: "be",
          scope_files: ["src/a.ts"],
          verify_command: "pnpm test",
          ...(withDoc ? { doc_refs: ["api-spec#Endpoints"] } : {}),
        },
      ],
    });
    return created.created[0]?.task_id ?? "";
  }

  async function brief(
    id: string,
    opts: { json?: boolean; pretty?: boolean; maxBytes?: number; delta?: boolean },
  ) {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => logs.push(String(m)));
    await taskBrief(
      root,
      CatenextConfigSchema.parse(
        JSON.parse(await readFile(join(root, ".catenext", "config.yaml"), "utf8")),
      ),
      id,
      opts,
    );
    return logs.at(-1) ?? "";
  }

  async function reviseTask(id: string, feedback: string) {
    const plan = (await service.callTool("session_brief", {})).pending_approvals.find(
      (a) => a.task_id === id,
    );
    await service.callTool(
      "manage_task",
      { action: "approve_plan", task_id: id },
      { approvalSnapshot: plan?.approval_snapshot },
    );
    await service.callTool("manage_task", { action: "start", task_id: id, agent_alias: "be" });
    await service.callTool("manage_task", {
      action: "record",
      task_id: id,
      handoff_summary: {
        files_modified: [],
        key_decisions: [],
        notes_for_next_agent: "Done",
        verification_command: "true: 1 passed, 0 failed",
        git_branch: "feat/x",
        last_commit_hash: "abcdef1234567890abcdef1234567890abcdef12",
      },
    });
    await service.callTool("manage_task", { action: "request_revision", task_id: id, feedback });
  }

  it("--delta errors without revision feedback", async () => {
    const id = await seedTask(false);
    await expect(brief(id, { delta: true })).rejects.toThrow(
      /No revision feedback.*task brief <id>/,
    );
  });

  it("--delta renders a compact revision brief (text and json)", async () => {
    const id = await seedTask(true, "Implement the feature across modules. ".repeat(30));
    await reviseTask(id, "Handle the empty case.");
    const full = await brief(id, {});
    const delta = await brief(id, { delta: true });
    const lines = delta.split("\n");
    expect(lines[0]).toMatch(new RegExp(`^TASK_ID: ${id} \\(\\w+, @be, revision 1\\)$`));
    expect(lines[1]).toBe("BASE: feat/x @ abcdef1");
    expect(lines[2]).toBe("FEEDBACK: Handle the empty case.");
    expect(lines[3]).toBe("VERIFY: pnpm test");
    expect(lines[4]).toBe("DONE WHEN: feedback applied on BASE branch; VERIFY passes; new commit.");
    expect(delta).toContain("REPORT:");
    expect(delta).toContain("ASK: <persona> · NEED: <one line> · BLOCKS: <task_id>");
    for (const absent of ["GOAL:", "FILES:", "CONTRACTS", "GRAPH_HINTS", "RULES:", "CONSTRAINTS"]) {
      expect(lines.some((l) => l.startsWith(absent))).toBe(false);
    }
    expect(Buffer.byteLength(delta, "utf8")).toBeLessThan(Buffer.byteLength(full, "utf8") * 0.25);
    const deltaJsonRaw = await brief(id, { delta: true, json: true });
    expect(deltaJsonRaw).not.toContain("\n");
    const json = JSON.parse(deltaJsonRaw);
    expect(json).toMatchObject({
      task_id: id,
      revision: 1,
      base: "feat/x @ abcdef1",
      feedback: "Handle the empty case.",
      verify: "pnpm test",
    });
  });

  it("omits empty sections and has no WORKTREE line", async () => {
    const id = await seedTask(false);
    const text = await brief(id, {});
    expect(text).not.toContain("CONTRACTS");
    expect(text).not.toContain("(none)\nGRAPH");
    expect(text).not.toMatch(/^GRAPH_HINTS: \(none\)/m);
    expect(text).not.toContain("WORKTREE");
    expect(text).not.toContain("Repo slice");
    expect(text).toContain("Persona rule alpha");
  });

  it("cuts boilerplate constraints first, then contracts, never the core sections", async () => {
    const id = await seedTask(true);
    const full = await brief(id, {});
    expect(full).toContain("CONTRACTS:");
    expect(full).toContain("GRAPH_HINTS:");
    const size = (t: string) => Buffer.byteLength(t, "utf8");

    // Just under full: only persona boilerplate goes.
    const step1 = await brief(id, { maxBytes: size(full) - 5 });
    expect(step1).not.toContain("Persona rule alpha");
    expect(step1).toContain("CONTRACTS:");
    expect(step1).toContain("doc api-spec");
    expect(step1).toContain("GRAPH_HINTS:");
    expect(step1).toContain("Self-contained brief: execute immediately");

    // Both persona rules removed exactly: contracts still intact.
    const ruleBytes = [
      "Persona rule alpha for boilerplate",
      "Persona rule beta for boilerplate",
    ].reduce((n, r) => n + 4 + r.length + 1, 0);
    const rulesGone = await brief(id, { maxBytes: size(full) - ruleBytes });
    expect(rulesGone).not.toContain("Persona rule");
    expect(rulesGone).toContain("doc api-spec");

    // One byte tighter: contracts are cut next, graph note survives.
    const step2 = await brief(id, { maxBytes: size(full) - ruleBytes - 1 });
    expect(step2).not.toContain("doc api-spec");
    expect(step2).toContain("CONTRACTS: (trimmed for --max-bytes)");
    expect(step2).toContain("GRAPH_HINTS: Graph not indexed");

    // Tiny: everything optional goes, core stays.
    const tiny = await brief(id, { maxBytes: 10 });
    for (const keep of [
      `TASK_ID: ${id}`,
      "GOAL:",
      "FILES:",
      "VERIFY: pnpm test",
      "RULES:",
      "DONE WHEN:",
      "REPORT:",
    ]) {
      expect(tiny).toContain(keep);
    }
    expect(tiny).toContain("Self-contained brief: execute immediately");
    expect(tiny).not.toContain("GRAPH_HINTS: Graph not indexed");
  });

  describe("WORKDIR", () => {
    let extParent: string;

    async function seedRepoTask(repo: string | undefined) {
      const { epic } = await service.callTool("create_epic", { title: "Wd" });
      const created = await service.callTool("create_tasks", {
        epic_id: epic.id,
        tasks: [
          {
            ref: "w",
            title: "Workdir task",
            prompt_instruction: "Do it.",
            scope_files: ["src/a.ts"],
            verify_command: "pnpm test",
            ...(repo ? { target_repo: repo } : {}),
          },
        ],
      });
      return created.created[0]?.task_id ?? "";
    }

    beforeEach(async () => {
      extParent = await mkdtemp(join(tmpdir(), "catenext-ext-"));
    });
    afterEach(async () => {
      await rmTemp(extParent);
    });

    it("prints WORKDIR after TASK_ID for a multi-root task with target_repo", async () => {
      const apiDir = join(extParent, "api");
      await mkdir(join(apiDir, ".git"), { recursive: true });
      await service.callTool("manage_roots", { action: "add", path: apiDir });
      const id = await seedRepoTask("api");
      const lines = (await brief(id, {})).split("\n");
      expect(lines[0]).toContain(`TASK_ID: ${id}`);
      expect(lines[1]).toMatch(/^WORKDIR: .*api$/);
      const json = JSON.parse(await brief(id, { json: true })) as { workdir: string | null };
      expect(json.workdir).toMatch(/api$/);
      // never cut by the byte budget
      expect(await brief(id, { maxBytes: 10 })).toContain("WORKDIR:");
    });

    it("omits WORKDIR with a single root or without target_repo", async () => {
      const id = await seedRepoTask("api");
      expect(await brief(id, {})).not.toContain("WORKDIR");
      expect(
        (JSON.parse(await brief(id, { json: true })) as { workdir: unknown }).workdir,
      ).toBeNull();

      const apiDir = join(extParent, "api");
      await mkdir(join(apiDir, ".git"), { recursive: true });
      await service.callTool("manage_roots", { action: "add", path: apiDir });
      const noRepo = await seedRepoTask(undefined);
      expect(await brief(noRepo, {})).not.toContain("WORKDIR");
    });
  });

  it("applies the budget to --json with a trimmed list and minifies by default", async () => {
    const id = await seedTask(true);
    const fullRaw = await brief(id, { json: true });
    expect(fullRaw).not.toContain("\n");
    const full = JSON.parse(fullRaw) as { trimmed?: string[] };
    expect(full.trimmed).toBeUndefined();
    expect(await brief(id, { json: true, pretty: true })).toContain("\n");
    const out = JSON.parse(await brief(id, { json: true, maxBytes: 10 })) as {
      trimmed?: string[];
      constraints: string[];
      contracts: { doc_hints?: unknown[] };
      graph_hints: { note?: string };
      files: { scope_files: string[] };
    };
    expect(out.trimmed).toEqual(["constraints", "contracts", "graph_hints"]);
    expect(out.constraints).toHaveLength(3);
    expect(out.contracts.doc_hints ?? []).toHaveLength(0);
    expect(out.graph_hints.note).toBeUndefined();
    expect(out.files.scope_files).toEqual(["src/a.ts"]);
  });

  it("emits concise English lifecycle outputs and minified JSON by default", async () => {
    const id = await seedTask(false);
    const plan = (await service.callTool("session_brief", {})).pending_approvals.find(
      (a) => a.task_id === id,
    );
    await service.callTool(
      "manage_task",
      { action: "approve_plan", task_id: id },
      { approvalSnapshot: plan?.approval_snapshot },
    );

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => logs.push(String(m)));

    await taskStart(service, id, { as: "be" });
    expect(logs.at(-1)).toBe(
      `OK STARTED ${id} @be | NEXT: run \`catenext task brief ${id}\` and send verbatim to @be`,
    );

    await taskReset(service, id, {});
    expect(logs.at(-1)).toBe(`OK RESET ${id} (TODO)`);

    await taskStart(service, id, { as: "be", json: true });
    expect(logs.at(-1)).not.toContain("\n");
    expect(JSON.parse(logs.at(-1) ?? "{}").status).toBe("IN_PROGRESS");

    await taskBlock(service, id, {
      category: "ambiguous_requirement",
      reason: "Need API endpoint spec",
    });
    expect(logs.at(-1)).toBe(
      `OK BLOCKED ${id} (BLOCKED) | NEXT: run \`catenext unblock ${id}\` once resolved`,
    );

    await service.callTool("manage_task", { action: "unblock", task_id: id });
    await taskStart(service, id, { as: "be" });
    const handoffFile = join(root, "handoff.json");
    await writeFile(
      handoffFile,
      JSON.stringify({
        files_modified: ["src/a.ts"],
        key_decisions: [],
        notes_for_next_agent: "Done",
        verification_command: "pnpm test: 1 passed",
        git_branch: "feat/x",
        last_commit_hash: "a".repeat(40),
      }),
    );
    await taskRecord(service, id, { handoff: handoffFile, decision: [], file: [] });
    expect(logs.at(-1)).toBe(
      `OK RECORDED ${id} (NEEDS_REVIEW) | NEXT: show APPROVAL NEEDED card from \`catenext brief\` to human`,
    );
  });
});
