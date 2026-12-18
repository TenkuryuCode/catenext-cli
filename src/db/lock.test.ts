import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  acquireLock,
  clearWin32ProbeCache,
  formatLockAge,
  inspectLock,
  parseProcStatStartTicks,
  releaseLock,
  runSqlTransaction,
  win32PidQueryScript,
  win32ProcessInfo,
  withFileLock,
} from "./lock.js";

describe("lock owner process start time (PID reuse)", () => {
  let dir: string;
  let lockPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-lock-"));
    lockPath = join(dir, "state.sqlite.lock");
  });
  afterEach(async () => {
    await rmTemp(dir);
  });

  const writeLock = (extra: Record<string, unknown>) =>
    writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: "2020-01-01T00:00:00.000Z", ...extra }),
    );

  it("records the owner start time in the lock file", async () => {
    const owner = await acquireLock(lockPath, 200, 30_000, () => ({
      start: "Mon Jan  1 00:00:00 2024",
      cmd: "c1",
    }));
    const onDisk = JSON.parse(await readFile(lockPath, "utf8")) as { procStart?: string };
    expect(onDisk.procStart).toBe("Mon Jan  1 00:00:00 2024");
    await releaseLock(lockPath, owner);
  });

  it("keeps a live PID with matching start time (not stale)", async () => {
    await writeLock({ procStart: "T1" });
    await expect(
      acquireLock(lockPath, 100, 1, () => ({ start: "T1", cmd: null })),
    ).rejects.toMatchObject({
      code: "state_busy",
    });
  });

  it("treats a live PID with a different start time as stale (PID reused)", async () => {
    await writeLock({ procStart: "T-old" });
    const owner = await acquireLock(lockPath, 500, 30_000, () => ({ start: "T-new", cmd: null }));
    expect(owner.pid).toBe(process.pid);
    await releaseLock(lockPath, owner);
  });

  it("keeps legacy locks without procStart on the PID-only rule", async () => {
    await writeLock({});
    await expect(
      acquireLock(lockPath, 100, 1, () => ({ start: "anything", cmd: "x" })),
    ).rejects.toMatchObject({
      code: "state_busy",
    });
  });

  it("treats unknown current start time as live", async () => {
    await writeLock({ procStart: "T1" });
    await expect(acquireLock(lockPath, 100, 1, () => null)).rejects.toMatchObject({
      code: "state_busy",
    });
  });

  it("records the owner command hash in the lock file", async () => {
    const owner = await acquireLock(lockPath, 200, 30_000, () => ({ start: "S", cmd: "cmdA" }));
    const onDisk = JSON.parse(await readFile(lockPath, "utf8")) as { procCmd?: string };
    expect(onDisk.procCmd).toBe("cmdA");
    await releaseLock(lockPath, owner);
  });

  it("same start second but different command is stale (PID reused in same second)", async () => {
    await writeLock({ procStart: "Mon Jan  1 00:00:00 2024", procCmd: "cmdOld" });
    const owner = await acquireLock(lockPath, 500, 30_000, () => ({
      start: "Mon Jan  1 00:00:00 2024",
      cmd: "cmdNew",
    }));
    expect(owner.pid).toBe(process.pid);
    await releaseLock(lockPath, owner);
  });

  it("same start second and same command is live", async () => {
    await writeLock({ procStart: "Mon Jan  1 00:00:00 2024", procCmd: "cmdSame" });
    await expect(
      acquireLock(lockPath, 100, 1, () => ({ start: "Mon Jan  1 00:00:00 2024", cmd: "cmdSame" })),
    ).rejects.toMatchObject({ code: "state_busy" });
  });

  it("linux start-tick mismatch is stale even when command matches", async () => {
    await writeLock({ procStart: "ticks:1000", procCmd: "cmdSame" });
    const owner = await acquireLock(lockPath, 500, 30_000, () => ({
      start: "ticks:2000",
      cmd: "cmdSame",
    }));
    expect(owner.pid).toBe(process.pid);
    await releaseLock(lockPath, owner);
  });

  it("parses /proc stat starttime past a comm with spaces and parens", () => {
    const fields = Array.from({ length: 30 }, (_, i) => String(i + 3));
    // fields[0] is field 3; field 22 is fields[19] = "22".
    const stat = `123 (we ird) name) ${fields.join(" ")}`;
    expect(parseProcStatStartTicks(stat)).toBe("22");
    expect(parseProcStatStartTicks("garbage")).toBeNull();
  });

  it("withFileLock still serializes critical sections", async () => {
    const order: string[] = [];
    await Promise.all(
      ["a", "b"].map((n) =>
        withFileLock(lockPath, 2000, 30_000, async () => {
          order.push(`${n}+`);
          await new Promise((r) => setTimeout(r, 30));
          order.push(`${n}-`);
        }),
      ),
    );
    expect(order[0]?.[0]).toBe(order[1]?.[0]);
    expect(order[2]?.[0]).toBe(order[3]?.[0]);
  });
});

describe("win32 lock owner identity", () => {
  const env = { SystemRoot: "C:\\Windows" } as NodeJS.ProcessEnv;
  type Call = { file: string; args: readonly string[] };
  /** Injected exec answering like the single-PID query: only the requested PID is "running". */
  const execFor = (rows: Record<number, number | null>, calls: Call[] = []) => {
    const exec = (file: string, args: readonly string[]) => {
      calls.push({ file, args });
      const script = Buffer.from(args[args.length - 1] ?? "", "base64").toString("utf16le");
      const pid = Number(/ProcessId=(\d+)"/.exec(script)?.[1]);
      const c = rows[pid];
      return { status: 0, stdout: c === undefined || c === null ? "" : String(c) };
    };
    return exec;
  };
  beforeEach(() => clearWin32ProbeCache());

  it("reads the CreationDate of the target pid as the start identity", () => {
    expect(win32ProcessInfo(4242, execFor({ 4242: 111, 7: 5 }), env)).toEqual({
      start: "win:111",
      cmd: null,
    });
  });

  it("queries exactly one PID with a fixed, shell-free, absolute powershell command line", () => {
    const calls: Call[] = [];
    win32ProcessInfo(4242, execFor({ 4242: 111 }, calls), env);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    const script = Buffer.from(calls[0]?.args.at(-1) ?? "", "base64").toString("utf16le");
    expect(script).toBe(win32PidQueryScript(4242));
    expect(script).toContain('Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=4242"');
    expect(script).toContain("-Property ProcessId,CreationDate");
    // No full-table enumeration and no pipeline over every process.
    expect(script).not.toMatch(/ForEach-Object|ParentProcessId|ExecutablePath/);
  });

  it("rejects non-integer pids instead of interpolating them", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => win32PidQueryScript(bad)).toThrow(RangeError);
      expect(win32ProcessInfo(bad, execFor({}), env)).toBeNull();
    }
  });

  it("caches per PID (success and failure) so waiters do not respawn the probe", () => {
    const calls: Call[] = [];
    const exec = execFor({ 4242: 111 }, calls);
    win32ProcessInfo(4242, exec, env, 1000);
    win32ProcessInfo(4242, exec, env, 1500);
    expect(calls).toHaveLength(1);
    win32ProcessInfo(99, exec, env, 1000);
    win32ProcessInfo(99, exec, env, 1100);
    expect(calls).toHaveLength(2);
    win32ProcessInfo(4242, exec, env, 1000 + 11_000);
    expect(calls).toHaveLength(3);
  });

  it("returns null (never throws) when the probe fails, times out, or pid is absent", () => {
    expect(win32ProcessInfo(4242, () => ({ status: 1, stdout: "" }), env)).toBeNull();
    clearWin32ProbeCache();
    expect(
      win32ProcessInfo(4242, () => ({ status: null, error: new Error("ETIMEDOUT") }), env),
    ).toBeNull();
    clearWin32ProbeCache();
    expect(
      win32ProcessInfo(
        4242,
        () => {
          throw new Error("spawn failed");
        },
        env,
      ),
    ).toBeNull();
    clearWin32ProbeCache();
    expect(win32ProcessInfo(4242, execFor({ 7: 5 }), env)).toBeNull();
    clearWin32ProbeCache();
    expect(win32ProcessInfo(7, execFor({ 7: null }), env)).toBeNull();
    clearWin32ProbeCache();
    expect(win32ProcessInfo(7, () => ({ status: 0, stdout: "not-a-number" }), env)).toBeNull();
    clearWin32ProbeCache();
    expect(
      win32ProcessInfo(7, () => ({ status: 0, stdout: "5" }), { SystemRoot: "..\\x" }),
    ).toBeNull();
  });

  describe("lock behavior with win32-style identity", () => {
    let dir: string;
    let lockPath: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "catenext-lock-win-"));
      lockPath = join(dir, "state.sqlite.lock");
    });
    afterEach(async () => {
      await rmTemp(dir);
    });
    const writeLock = (procStart?: string) =>
      writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          startedAt: "2020-01-01T00:00:00.000Z",
          ...(procStart ? { procStart } : {}),
        }),
      );
    const probe = (rows: Record<number, number | null>) => (pid: number) =>
      win32ProcessInfo(pid, execFor(rows), env);

    it("reclaims a stale lock whose PID was reused (different creation time)", async () => {
      await writeLock("win:100");
      const owner = await acquireLock(lockPath, 500, 30_000, probe({ [process.pid]: 200 }));
      expect(JSON.parse(await readFile(lockPath, "utf8")).procStart).toBe("win:200");
      await releaseLock(lockPath, owner);
    });

    it("keeps a live owner (same creation time)", async () => {
      await writeLock("win:100");
      await expect(
        acquireLock(lockPath, 100, 1, probe({ [process.pid]: 100 })),
      ).rejects.toMatchObject({ code: "state_busy" });
    });

    it("a slow waiter does not re-probe: one probe per PID across the wait loop", async () => {
      await writeLock("win:100");
      const calls: Call[] = [];
      const exec = execFor({ [process.pid]: 100 }, calls);
      await expect(
        acquireLock(lockPath, 300, 1, (pid) => win32ProcessInfo(pid, exec, env)),
      ).rejects.toMatchObject({ code: "state_busy" });
      expect(calls).toHaveLength(1);
    });

    it("does not probe at all while waiting on a freshly created lock", async () => {
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          procStart: "win:100",
        }),
      );
      const spy = vi.fn((pid: number) => win32ProcessInfo(pid, execFor({ [pid]: 999 }), env));
      // A different start would mean "reused" if probed; fresh lock must stay busy instead.
      await expect(acquireLock(lockPath, 100, 30_000, spy)).rejects.toMatchObject({
        code: "state_busy",
      });
      // Only the final owner-description inspection may probe (once, cached), never the wait loop.
      expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it("does not steal the lock when the identity probe fails", async () => {
      await writeLock("win:100");
      await expect(
        acquireLock(lockPath, 100, 1, (pid) =>
          win32ProcessInfo(pid, () => ({ status: 1, stdout: "" }), env),
        ),
      ).rejects.toMatchObject({ code: "state_busy" });
    });
  });
});

describe("state_busy message and inspectLock", () => {
  let dir: string;
  let lockPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-lock-busy-"));
    lockPath = join(dir, "state.sqlite.lock");
  });
  afterEach(async () => {
    await rmTemp(dir);
  });

  const now = Date.parse("2026-01-01T00:10:00.000Z");
  const write = (extra: Record<string, unknown>) =>
    writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z", ...extra }),
    );

  it("names owner PID, age and verified identity and points to doctor", async () => {
    await write({ procStart: "T1" });
    const err = await acquireLock(lockPath, 50, 1, () => ({ start: "T1", cmd: null })).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: "state_busy" });
    const { message } = err as Error;
    expect(message).toContain(`PID ${process.pid}`);
    expect(message).toContain("owner alive and verified");
    expect(message).toMatch(/held for \d/);
    expect(message).toContain("catenext doctor");
    expect(message).toContain("wait for it to finish");
  });

  it("reports an alive-but-unverifiable owner and suggests catenext unlock", async () => {
    await write({});
    const err = (await acquireLock(lockPath, 50, 1, () => null).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("owner alive but unverifiable");
    expect(err.message).toContain("catenext unlock");
  });

  it("inspectLock classifies identity states", async () => {
    await write({ procStart: "T1" });
    const base = { now, processInfo: () => ({ start: "T1", cmd: null }) };
    expect(await inspectLock(lockPath, base)).toMatchObject({
      state: "held",
      identity: "verified",
      ageMs: 600_000,
    });
    expect(await inspectLock(lockPath, { ...base, isAlive: () => false })).toMatchObject({
      identity: "not_running",
      pidReused: false,
    });
    expect(
      await inspectLock(lockPath, { ...base, processInfo: () => ({ start: "T2", cmd: null }) }),
    ).toMatchObject({ identity: "not_running", pidReused: true });
    expect(await inspectLock(lockPath, { ...base, processInfo: () => null })).toMatchObject({
      identity: "unverifiable",
    });
  });

  it("inspectLock handles missing and corrupt locks", async () => {
    expect(await inspectLock(lockPath)).toEqual({ state: "missing" });
    await writeFile(lockPath, "garbage");
    expect(await inspectLock(lockPath)).toEqual({ state: "corrupt" });
  });

  it("formats lock age", () => {
    expect(formatLockAge(5000)).toBe("5s");
    expect(formatLockAge(125_000)).toBe("2m 5s");
    expect(formatLockAge(3_700_000)).toBe("1h 1m");
  });
});

describe("stale lock recovery lock and rollback error preservation", () => {
  let dir: string;
  let lockPath: string;
  let recoverPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-lock-recover-"));
    lockPath = join(dir, "state.sqlite.lock");
    recoverPath = `${lockPath}.recover`;
  });
  afterEach(async () => {
    await rmTemp(dir);
  });

  const stalePayload = JSON.stringify({
    pid: process.pid,
    startedAt: "2020-01-01T00:00:00.000Z",
    procStart: "T-dead",
  });

  it("defers stale lock recovery while a live .recover lock is held and does not remove the lock file", async () => {
    await writeFile(lockPath, stalePayload);
    await writeFile(
      recoverPath,
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        procStart: "T-live-recover",
      }),
    );

    await expect(
      acquireLock(lockPath, 100, 30_000, () => ({ start: "T-live-recover", cmd: null })),
    ).rejects.toMatchObject({ code: "state_busy" });
    expect(await readFile(lockPath, "utf8")).toBe(stalePayload);
  });

  it("reclaims a stale .recover lock, acquires the lock, and cleans up .recover", async () => {
    await writeFile(lockPath, stalePayload);
    await writeFile(
      recoverPath,
      JSON.stringify({
        pid: process.pid,
        startedAt: "2020-01-01T00:00:00.000Z",
        procStart: "T-dead-recover",
      }),
    );

    const owner = await acquireLock(lockPath, 500, 30_000, () => ({ start: "T-new", cmd: null }));
    expect(owner.pid).toBe(process.pid);
    expect(existsSync(recoverPath)).toBe(false);
    await releaseLock(lockPath, owner);
  });

  it("serializes concurrent waiters recovering the same stale lock with no overlapping holders", async () => {
    await writeFile(lockPath, stalePayload);
    let active = 0;
    let maxActive = 0;
    let completed = 0;
    const probe = () => ({ start: "T-current", cmd: null });

    await Promise.all(
      Array.from({ length: 6 }, () =>
        withFileLock(
          lockPath,
          2000,
          30_000,
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 15));
            active -= 1;
            completed += 1;
          },
          probe,
        ),
      ),
    );

    expect(completed).toBe(6);
    expect(maxActive).toBe(1);
    expect(existsSync(recoverPath)).toBe(false);
  });

  it("preserves the original error when SQLite auto-aborts a transaction in runSqlTransaction", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY UNIQUE ON CONFLICT ROLLBACK)");
      db.exec("INSERT INTO items (id) VALUES (1)");
      expect(() =>
        runSqlTransaction(db, () => {
          db.exec("INSERT INTO items (id) VALUES (2)");
          db.exec("INSERT INTO items (id) VALUES (1)");
        }),
      ).toThrow(/UNIQUE constraint failed/);
      expect(db.isTransaction).toBe(false);
      const count = db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number };
      expect(count.n).toBe(1);
    } finally {
      db.close();
    }
  });

  it("preserves the original error when ROLLBACK itself throws in runSqlTransaction", () => {
    const boom = new Error("original failure");
    const fakeDb = {
      isTransaction: true,
      exec(sql: string) {
        if (sql === "ROLLBACK") throw new Error("rollback failed");
      },
    } as unknown as DatabaseSync;

    expect(() =>
      runSqlTransaction(fakeDb, () => {
        throw boom;
      }),
    ).toThrow(boom);
  });
});
