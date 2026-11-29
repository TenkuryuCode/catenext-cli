import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, parseProcStatStartTicks, releaseLock, withFileLock } from "./lock.js";

describe("lock owner process start time (PID reuse)", () => {
  let dir: string;
  let lockPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-lock-"));
    lockPath = join(dir, "state.sqlite.lock");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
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
