import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import type { ApprovalTty } from "./shared.js";
import { runUnlock } from "./unlock.js";

const NOW = Date.parse("2026-01-01T00:10:00.000Z");

describe("catenext unlock", () => {
  let dir: string;
  let lockPath: string;
  let out: string[];
  let asked: string[];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-unlock-"));
    lockPath = join(dir, "state.sqlite.lock");
    out = [];
    asked = [];
  });
  afterEach(async () => {
    await rmTemp(dir);
  });

  const tty = (answer: string, extra: Partial<ApprovalTty> = {}): ApprovalTty => ({
    isTTY: true,
    agentHost: () => undefined,
    ask: async (q) => {
      asked.push(q);
      return answer;
    },
    ...extra,
  });
  const write = (extra: Record<string, unknown> = {}) =>
    writeFile(
      lockPath,
      JSON.stringify({ pid: 4242, startedAt: "2026-01-01T00:00:00.000Z", ...extra }),
    );
  const exists = () =>
    stat(lockPath).then(
      () => true,
      () => false,
    );
  const run = (t: ApprovalTty, inspect = {}) =>
    runUnlock(lockPath, { tty: t, out: (l) => out.push(l), inspect: { now: NOW, ...inspect } });

  it("refuses a verified live owner without prompting", async () => {
    await write({ procStart: "T1" });
    await expect(
      run(tty("y"), { isAlive: () => true, processInfo: () => ({ start: "T1", cmd: null }) }),
    ).rejects.toMatchObject({ code: "lock_owner_alive" });
    expect(asked).toEqual([]);
    expect(await exists()).toBe(true);
    expect(out.join("\n")).toContain("PID 4242");
  });

  it("refuses under an agent host", async () => {
    await write();
    await expect(
      run(tty("y", { agentHost: () => "CLAUDECODE" }), { isAlive: () => false }),
    ).rejects.toMatchObject({ code: "approval_requires_human" });
    expect(await exists()).toBe(true);
  });

  it("refuses a non-TTY stdin", async () => {
    await write();
    await expect(run(tty("y", { isTTY: false }), { isAlive: () => false })).rejects.toMatchObject({
      code: "approval_requires_human",
    });
    expect(await exists()).toBe(true);
  });

  it("removes a dead owner's lock after y", async () => {
    await write();
    await expect(run(tty("y"), { isAlive: () => false })).resolves.toBe("removed");
    expect(await exists()).toBe(false);
    expect(out.join("\n")).toContain("owner not running");
  });

  it("keeps the lock when the answer is not y", async () => {
    await write();
    await expect(run(tty(""), { isAlive: () => false })).resolves.toBe("declined");
    expect(await exists()).toBe(true);
  });

  it("re-checks the owner right before removal", async () => {
    await write({ procStart: "T1" });
    let alive = false;
    const t = tty("y", {
      ask: async () => {
        alive = true; // owner came back while the human was deciding
        return "y";
      },
    });
    await expect(
      run(t, { isAlive: () => alive, processInfo: () => ({ start: "T1", cmd: null }) }),
    ).rejects.toMatchObject({ code: "lock_owner_alive" });
    expect(await exists()).toBe(true);
  });

  it("reports no lock when none exists", async () => {
    await expect(run(tty("y"))).resolves.toBe("no_lock");
  });
});
