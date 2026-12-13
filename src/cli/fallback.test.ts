import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema, HANDOFF_LIMITS } from "@catenext/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabaseAt } from "../db/open.js";
import { insertTaskEvents } from "../db/task-events.js";
import { LocalService } from "../service/index.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  permissionGrant,
  permissionList,
  permissionRevoke,
  permissionSet,
  taskLog,
} from "./handlers/fallback-index.js";
import { buildRecordHandoff } from "./handlers/orchestrator-lifecycle.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rmTemp(dir);
  }
});

async function makeTempGitRepo() {
  const rawDir = await mkdtemp(join(tmpdir(), "catenext-fallback-"));
  const dir = await realpath(rawDir);
  tempDirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  await writeFile(join(dir, ".gitignore"), ".catenext/\n");
  await writeFile(join(dir, "README.md"), "# test\n");
  git("add", ".gitignore", "README.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "init");
  git("checkout", "-b", "feat/work");
  return { dir, git };
}

describe("fallback CLI", () => {
  const base = { decision: [] as string[], file: [] as string[] };

  it("buildRecordHandoff reads branch, HEAD and changed files from git", async () => {
    const { dir, git } = await makeTempGitRepo();
    await writeFile(join(dir, "a.ts"), "a\n");
    git("add", "a.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "feat: a");
    const sha = git("rev-parse", "HEAD");
    const handoff = await buildRecordHandoff({
      ...base,
      cwd: dir,
      base: "main",
      notes: "Siap",
      decision: ["Pakai Hono"],
      verify: "pnpm test: 3 passed",
      pr: "https://github.com/example/repo/pull/1",
      prBase: "main",
    });
    expect(handoff).toMatchObject({
      files_modified: ["a.ts"],
      key_decisions: ["Pakai Hono"],
      notes_for_next_agent: "Siap",
      git_branch: "feat/work",
      last_commit_hash: sha,
      pull_request: { url: "https://github.com/example/repo/pull/1", base_branch: "main" },
    });
    expect(handoff.verification_command).toContain("pnpm test");
  });

  it("buildRecordHandoff rejects missing --notes, half a --pr pair, unknown commits and detached SHAs", async () => {
    const { dir, git } = await makeTempGitRepo();
    await expect(buildRecordHandoff({ ...base, cwd: dir })).rejects.toThrow(/--notes/);
    await expect(
      buildRecordHandoff({ ...base, cwd: dir, notes: "x", pr: "https://x/y/z/pull/1" }),
    ).rejects.toThrow(/--pr/);
    await expect(
      buildRecordHandoff({ ...base, cwd: dir, notes: "x", commit: "deadbeef" }),
    ).rejects.toThrow(/tidak ditemukan/);
    await expect(
      buildRecordHandoff({ ...base, cwd: dir, notes: "x", commit: git("rev-parse", "HEAD") }),
    ).rejects.toThrow(/--branch/);
  });

  it("buildRecordHandoff keeps files up to maxFilesModified and warns when truncating", async () => {
    const { dir } = await makeTempGitRepo();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const atLimit = Array.from(
      { length: HANDOFF_LIMITS.maxFilesModified },
      (_, i) => `src/f${i}.ts`,
    );
    const kept = await buildRecordHandoff({ ...base, cwd: dir, notes: "Siap", file: atLimit });
    expect(kept.files_modified).toHaveLength(HANDOFF_LIMITS.maxFilesModified);
    expect(errSpy).not.toHaveBeenCalled();
    const tooMany = [...atLimit, "x1.ts", "x2.ts"];
    const sliced = await buildRecordHandoff({ ...base, cwd: dir, notes: "Siap", file: tooMany });
    expect(sliced.files_modified).toHaveLength(HANDOFF_LIMITS.maxFilesModified);
    expect(String(errSpy.mock.calls[0]?.[0])).toContain(String(tooMany.length));
  });

  it("taskLog mencetak ringkasan event audit dan mendukung --limit serta --json", async () => {
    const { dir } = await makeTempGitRepo();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: "11111111-2222-4333-8444-555555555555",
      repo_name: "be",
    });
    const service = new LocalService(dir, config);
    const { epic } = await service.callTool("create_epic", { title: "Audit" });
    const { created } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [{ ref: "t1", title: "Audit target", prompt_instruction: "Kerjakan" }],
    });
    const t1 = created[0]?.task_id;
    if (!t1) throw new Error("Expected task");
    await service.callTool("manage_task", { action: "approve_plan", task_id: t1 });
    await service.callTool("manage_task", { action: "start", task_id: t1 });
    await service.callTool("manage_task", { action: "reset", task_id: t1 });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await taskLog(service, t1, { limit: 2, json: true });
    const parsed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      events: Array<{ event: string; task_id: string }>;
    };
    expect(parsed.events.map((e) => e.event)).toEqual(["reset", "start"]);
    expect(parsed.events.every((e) => e.task_id === t1)).toBe(true);

    logSpy.mockClear();
    await taskLog(service, undefined, { limit: 5 });
    const lines = logSpy.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("reset");
    expect(lines[0]).toContain("Audit target");

    logSpy.mockClear();
    await taskLog(service, "99999999-2222-4333-8444-555555555555", {});
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Belum ada event audit"));
  });

  it("filters audit exports and scrubs legacy CSV fields before escaping", async () => {
    const { dir } = await makeTempGitRepo();
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: "11111111-2222-4333-8444-555555555555",
      repo_name: "be",
    });
    const service = new LocalService(dir, config);
    const { epic } = await service.callTool("create_epic", { title: "Export" });
    const {
      created: [task],
    } = await service.callTool("create_tasks", {
      epic_id: epic.id,
      tasks: [{ ref: "a", title: "=Audit", prompt_instruction: "Review export" }],
    });
    if (!task) throw new Error("Expected task");
    const taskId = task.task_id;
    const secret = `ghp_${"X".repeat(24)}`;
    const point = "2026-01-02T00:00:00.000Z";
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-02T00:30:00Z"));
    const event = {
      task_id: taskId,
      event: "handoff",
      actor: "be",
      created_at: point,
      note: `First, "quoted"\r\n${secret}`,
      detail: { nested: [{ password: "fixture", [secret]: "example" }] },
    };
    const db = openDatabaseAt(service.stateFile);
    try {
      insertTaskEvents(db, config.project_id, [
        event,
        { ...event, created_at: "2026-01-01T23:59:59.999Z", note: "too old" },
        { ...event, event: "claim", note: "wrong event" },
        { ...event, actor: "human", note: "wrong actor" },
      ]);
    } finally {
      db.close();
    }

    const query = { event: "handoff", actor: "be", limit: 1 };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await taskLog(service, taskId, { ...query, since: "2026-01-02T01:00:00+01:00", json: true });
    const expectedJson = log.mock.lastCall?.[0];
    expect(JSON.parse(String(expectedJson))).toMatchObject({
      events: [
        {
          event: "handoff",
          actor: "be",
          created_at: point,
          note: 'First, "quoted"\r\n[REDACTED:github_token]',
          detail: {
            nested: [{ password: "[REDACTED:field]", "[REDACTED:github_token]": "example" }],
          },
        },
      ],
    });
    await taskLog(service, taskId, { ...query, since: "30m", format: "json" });
    expect(log.mock.lastCall?.[0]).toBe(expectedJson);
    await taskLog(service, taskId, { event: "handoff", actor: "be", since: "29m", format: "json" });
    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toEqual({ events: [] });

    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await taskLog(service, taskId, { ...query, since: "30m", format: "csv" });
    const csv = String(stdout.mock.lastCall?.[0]);
    expect(csv).toBe(
      [
        "id,project_id,task_id,task_title,event,actor,note,detail,created_at",
        `1,${config.project_id},${taskId},'=Audit,handoff,be,"First, ""quoted""\r\n[REDACTED:github_token]","{""nested"":[{""password"":""[REDACTED:field]"",""[REDACTED:github_token]"":""example""}]}",${point}`,
        "",
      ].join("\r\n"),
    );
    await taskLog(service, taskId, { ...query, since: "29m", format: "csv" });
    expect(stdout.mock.lastCall?.[0]).toBe(`${csv.split("\r\n")[0]}\r\n`);
    stdout.mockRestore();
    await expect(taskLog(service, taskId, { since: "yesterday" })).rejects.toThrow(/--since/);
    await expect(taskLog(service, taskId, { format: "xml" })).rejects.toThrow(/format/);
    await expect(taskLog(service, taskId, { format: "csv", json: true })).rejects.toThrow(/--json/);
  });

  it("mengelola permission lewat permissionList, permissionSet, permissionGrant, dan permissionRevoke", async () => {
    const rawDir = await mkdtemp(join(tmpdir(), "catenext-perm-cli-"));
    tempDirs.push(rawDir);
    const config = CatenextConfigSchema.parse({
      schema_version: 1,
      project_id: "11111111-2222-4333-8444-555555555555",
      repo_name: "be",
    });
    const service = new LocalService(rawDir, config);
    await service.ensureSeed({ personaSeed: "minimal" });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await permissionList(service, true);
    const initial = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      permissions: Array<{ action: string; principal: string }>;
    };
    expect(initial.permissions).toContainEqual({
      action: "upsert_persona",
      principal: "orchestrator",
    });

    logSpy.mockClear();
    await permissionRevoke(service, "upsert_persona", "orchestrator", false);
    expect(logSpy).toHaveBeenCalledWith("✓ Permission upsert_persona: human");

    logSpy.mockClear();
    await permissionGrant(service, "upsert_persona", "orchestrator", false);
    expect(logSpy).toHaveBeenCalledWith("✓ Permission upsert_persona: human, orchestrator");

    logSpy.mockClear();
    await permissionSet(service, "manage_roots", ["human"], true);
    const afterSet = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      permissions: Array<{ action: string; principal: string }>;
    };
    expect(afterSet.permissions.filter((p) => p.action === "manage_roots")).toEqual([
      { action: "manage_roots", principal: "human" },
    ]);

    logSpy.mockClear();
    await permissionList(service, false);
    expect(logSpy.mock.calls.map((c) => String(c[0])).join("\n")).toContain("ACTION");
    expect(logSpy.mock.calls.map((c) => String(c[0])).join("\n")).toContain("PRINCIPALS");

    await expect(permissionSet(service, "approve_plan", ["orchestrator"], false)).rejects.toThrow(
      /human/,
    );
    await expect(permissionSet(service, "unknown_action", ["human"], false)).rejects.toThrow(
      /tidak valid/,
    );
  });
});
