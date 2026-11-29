import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETRY_DELAYS_MS,
  isRetryableFsError,
  renameWithRetry,
  rmWithRetry,
  unlinkWithRetry,
  withFsRetry,
} from "./fs-retry.js";

const errno = (code: string) => Object.assign(new Error(code), { code });

function flaky(code: string, failures: number) {
  let calls = 0;
  return {
    op: async () => {
      calls++;
      if (calls <= failures) throw errno(code);
      return "ok";
    },
    calls: () => calls,
  };
}

function harness(platform: NodeJS.Platform = "win32") {
  const slept: number[] = [];
  return { slept, options: { platform, sleep: async (ms: number) => void slept.push(ms) } };
}

describe("withFsRetry", () => {
  it.each(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])("retries %s on win32", async (code) => {
    const f = flaky(code, 3);
    const h = harness();
    await expect(withFsRetry(f.op, h.options)).resolves.toBe("ok");
    expect(f.calls()).toBe(4);
    expect(h.slept).toEqual(DEFAULT_RETRY_DELAYS_MS.slice(0, 3));
  });

  it("fails fast on non-retryable errors", async () => {
    const f = flaky("ENOENT", 5);
    const h = harness();
    await expect(withFsRetry(f.op, h.options)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.calls()).toBe(1);
    expect(h.slept).toEqual([]);
  });

  it("retries only EBUSY off win32", async () => {
    const eperm = flaky("EPERM", 1);
    await expect(withFsRetry(eperm.op, harness("linux").options)).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(eperm.calls()).toBe(1);
    const ebusy = flaky("EBUSY", 2);
    await expect(withFsRetry(ebusy.op, harness("linux").options)).resolves.toBe("ok");
  });

  it("is bounded: 10 attempts, then throws the last error", async () => {
    const f = flaky("EPERM", 100);
    const h = harness();
    await expect(withFsRetry(f.op, h.options)).rejects.toMatchObject({ code: "EPERM" });
    expect(f.calls()).toBe(10);
    expect(h.slept.reduce((a, b) => a + b, 0)).toBeLessThan(2000);
  });

  it("isRetryableFsError ignores errors without a code", () => {
    expect(isRetryableFsError(new Error("x"), "win32")).toBe(false);
    expect(isRetryableFsError(null, "win32")).toBe(false);
  });
});

describe("fs wrappers", () => {
  it("rename/unlink/rm work on real files and fail fast on ENOENT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fs-retry-"));
    const a = join(dir, "a");
    const b = join(dir, "b");
    await writeFile(a, "x");
    await renameWithRetry(a, b);
    expect(await readFile(b, "utf8")).toBe("x");
    await unlinkWithRetry(b);
    await expect(unlinkWithRetry(b)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(rmWithRetry(b, { force: true })).resolves.toBeUndefined();
    await rmWithRetry(dir, { recursive: true, force: true });
  });
});
