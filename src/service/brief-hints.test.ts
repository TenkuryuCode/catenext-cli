import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import { countPrunableWorktrees } from "../worktrees/index.js";
import { readPrunableHint } from "./brief-hints.js";

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it("kills and awaits the scan child on timeout so none survives the hint", async () => {
  let pid = 0;
  let exited: Promise<void> = Promise.resolve();
  const count = (signal: AbortSignal) =>
    new Promise<number>((_, reject) => {
      // Injected spawner: a long-lived child tied to the signal, like the Git inventory scan.
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        stdio: "ignore",
        signal,
        killSignal: "SIGKILL",
      });
      pid = child.pid ?? 0;
      exited = new Promise((resolve) => child.once("close", () => resolve()));
      child.once("error", reject);
    });
  expect(await readPrunableHint(count, 100)).toBe(0);
  await exited;
  expect(pid).toBeGreaterThan(0);
  expect(alive(pid)).toBe(false);
});

it("returns the count and aborts the signal after a normal finish", async () => {
  let seen: AbortSignal | undefined;
  const n = await readPrunableHint(async (signal) => {
    seen = signal;
    return 3;
  });
  expect(n).toBe(3);
  expect(seen?.aborted).toBe(true);
});

it("does not start any Git scan when the signal is already aborted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catenext-hint-"));
  try {
    const controller = new AbortController();
    controller.abort();
    await expect(
      countPrunableWorktrees({
        root: dir,
        config: { project_id: "p", repo_name: "r", state_file: "x" },
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  } finally {
    await rmTemp(dir);
  }
});
