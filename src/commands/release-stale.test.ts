import { randomUUID } from "node:crypto";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalService } from "../service/index.js";
import { createServiceContext, plan, start } from "../service/test-helpers.js";
import { forceRelease, registerHandoffCommands, releaseStale } from "./task.js";

const ctx = createServiceContext();
beforeEach(async () => {
  await ctx.setup();
  process.exitCode = undefined;
});
afterEach(async () => {
  process.exitCode = undefined;
  await ctx.teardown();
});

async function staleTask() {
  vi.spyOn(Date, "now").mockReturnValue(start);
  const mono = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
  const { id } = await ctx.draft([plan("cli")], mono);
  await ctx.manage("approve_plan", id("cli"), {}, mono);
  await mono.callTool("claim_task", {
    task_id: id("cli"),
    worktree: { session_id: randomUUID(), branch: "feat/cli" },
  });
  vi.spyOn(Date, "now").mockReturnValue(start + 31 * 60 * 1000);
  return { mono, taskId: id("cli") };
}

const statusOf = async (mono: LocalService, taskId: string) =>
  (await mono.callTool("get_project_board", {})).tasks.find((t) => t.id === taskId)?.status;

describe("catenext release --stale", () => {
  it("A11: --stale bersama --lease ditolak", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const program = new Command().exitOverride();
    registerHandoffCommands(program);
    await program.parseAsync([
      "node",
      "catenext",
      "release",
      randomUUID(),
      "--stale",
      "--lease",
      "abc",
    ]);
    expect(err.mock.calls.join("\n")).toContain("--stale tidak bisa dipakai bersama --lease");
    expect(process.exitCode).toBe(1);
  });

  it("A11: tanpa --yes meminta y/N; jawaban tidak = tidak ada perubahan", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { mono, taskId } = await staleTask();
    const ask = vi.fn(async () => false);
    await releaseStale(mono, taskId, {}, ask);
    expect(ask).toHaveBeenCalledOnce();
    expect(await statusOf(mono, taskId)).toBe("IN_PROGRESS");
  });

  it("jawaban y melepas lease", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { mono, taskId } = await staleTask();
    await releaseStale(mono, taskId, {}, async () => true);
    expect(await statusOf(mono, taskId)).toBe("TODO");
  });

  it("A11: --yes --json melepas tanpa prompt", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { mono, taskId } = await staleTask();
    const ask = vi.fn(async () => false);
    await releaseStale(mono, taskId, { yes: true, json: true }, ask);
    expect(ask).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: "TODO",
      released_lease: { stale_reasons: ["lease_expired"] },
    });
  });
});

async function activeWorktreeTask() {
  vi.spyOn(Date, "now").mockReturnValue(start);
  const mono = new LocalService(ctx.root, { ...ctx.config, layout: "monorepo" });
  const { id } = await ctx.draft([plan("force-wt")], mono);
  await ctx.manage("approve_plan", id("force-wt"), {}, mono);
  await mono.callTool("claim_task", {
    task_id: id("force-wt"),
    worktree: { session_id: randomUUID(), branch: "feat/force-wt" },
  });
  return { mono, taskId: id("force-wt") };
}

async function activePlainTask() {
  vi.spyOn(Date, "now").mockReturnValue(start);
  const { id } = await ctx.draft([plan("force-plain")]);
  await ctx.manage("approve_plan", id("force-plain"));
  await ctx.service.callTool("claim_task", { task_id: id("force-plain") });
  return { service: ctx.service, taskId: id("force-plain") };
}

describe("catenext release --force", () => {
  it("menolak --force bersama --lease atau --stale, dan --yes/--json tanpa --stale/--force", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = (args: string[]) => {
      const program = new Command().exitOverride();
      registerHandoffCommands(program);
      return program.parseAsync(["node", "catenext", ...args]);
    };

    await run(["release", randomUUID(), "--force", "--lease", "abc"]);
    expect(err.mock.calls.join("\n")).toContain("--force tidak bisa dipakai bersama --lease");
    expect(process.exitCode).toBe(1);

    err.mockClear();
    process.exitCode = undefined;
    await run(["release", randomUUID(), "--force", "--stale"]);
    expect(err.mock.calls.join("\n")).toContain("--force tidak bisa dipakai bersama --stale");
    expect(process.exitCode).toBe(1);

    err.mockClear();
    process.exitCode = undefined;
    await run(["release", randomUUID(), "--yes"]);
    expect(err.mock.calls.join("\n")).toContain(
      "--yes dan --json hanya berlaku bersama --stale atau --force",
    );
    expect(process.exitCode).toBe(1);
  });

  it("tanpa --yes meminta y/N; jawaban tidak = batal tanpa mengubah status", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { mono, taskId } = await activeWorktreeTask();
    const ask = vi.fn(async () => false);
    await forceRelease(mono, taskId, {}, ask);
    expect(ask).toHaveBeenCalledWith(`Paksa lepas lease aktif task ${taskId}? [y/N] `);
    expect(process.exitCode).toBe(1);
    expect(await statusOf(mono, taskId)).toBe("IN_PROGRESS");
  });

  it("jawaban y memaksa lepas lease aktif -> TODO", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { mono, taskId } = await activeWorktreeTask();
    await forceRelease(mono, taskId, {}, async () => true);
    expect(await statusOf(mono, taskId)).toBe("TODO");
    expect(log.mock.calls.join("\n")).toContain(`Lease aktif dilepas paksa; task ${taskId}: TODO`);
  });

  it("--yes --json memaksa lepas tanpa prompt dan mencetak JSON valid", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { mono, taskId } = await activeWorktreeTask();
    const ask = vi.fn(async () => false);
    await forceRelease(mono, taskId, { yes: true, json: true }, ask);
    expect(ask).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({
      task_id: taskId,
      status: "TODO",
    });
  });

  it("mendukung lookup dan force_release untuk active non-worktree (plain/inplace) lease", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { service, taskId } = await activePlainTask();
    await forceRelease(service, taskId, { yes: true });
    expect(await statusOf(service, taskId)).toBe("TODO");
  });
});
