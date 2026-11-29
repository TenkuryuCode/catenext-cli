import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testAcl } from "../test-helpers/acl-probe.js";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { checkSqlite } from "./sqlite.js";

describe("doctor sqlite.lock details", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "catenext-doctor-lock-"));
    file = join(dir, "state.sqlite");
  });
  afterEach(async () => {
    await rmTemp(dir);
  });

  const now = Date.parse("2026-01-01T00:00:10.000Z");
  const lockOf = async (opts: Parameters<typeof checkSqlite>[2]) =>
    (await checkSqlite(file, false, { ...testAcl, ...opts })).find((c) => c.id === "sqlite.lock");
  const write = (extra: Record<string, unknown> = {}, startedAt = "2026-01-01T00:00:00.000Z") =>
    writeFile(`${file}.lock`, JSON.stringify({ pid: process.pid, startedAt, ...extra }));

  it("reports a young verified owner as ok with PID and age", async () => {
    await write({ procStart: "T1" });
    const f = await lockOf({
      lock: { now, processInfo: () => ({ start: "T1", cmd: null }) },
    });
    expect(f?.status).toBe("ok");
    expect(f?.message).toContain(`PID ${process.pid}`);
    expect(f?.message).toContain("held for 10s");
    expect(f?.message).toContain("owner alive and verified");
  });

  it("warns on an old unverifiable owner and names catenext unlock", async () => {
    await write({}, "2025-12-31T00:00:00.000Z");
    const f = await lockOf({ lock: { now, processInfo: () => null } });
    expect(f?.status).toBe("warning");
    expect(f?.message).toContain("owner alive but unverifiable");
    expect(f?.message).toContain("catenext unlock");
  });

  it("warns on a stale lock whose owner is not running, without removing it", async () => {
    await write();
    const f = await lockOf({ lock: { now, isAlive: () => false } });
    expect(f?.status).toBe("warning");
    expect(f?.message).toContain("owner not running");
    expect(f?.message).toContain("catenext unlock");
    expect(JSON.parse(await readFile(`${file}.lock`, "utf8")).pid).toBe(process.pid);
  });

  it("reports a missing lock as ok", async () => {
    expect((await lockOf({}))?.status).toBe("ok");
  });
});
