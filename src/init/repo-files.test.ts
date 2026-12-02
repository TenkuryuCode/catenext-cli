import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const failure = vi.hoisted(() => ({ renameCall: 0, failOn: 0, failRestoreOf: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      failure.renameCall += 1;
      if (failure.failOn && failure.renameCall === failure.failOn) {
        throw new Error("simulated rename failure");
      }
      return actual.rename(from, to);
    },
    writeFile: async (path: unknown, ...rest: unknown[]) => {
      if (failure.failRestoreOf && String(path).endsWith(failure.failRestoreOf)) {
        throw new Error("simulated restore failure");
      }
      return (actual.writeFile as (...args: unknown[]) => Promise<void>)(path, ...rest);
    },
  };
});

import { rmTemp } from "../test-helpers/rm-temp.js";
import { listBackups } from "./file-backups.js";
import { applyRepoEdits, planRepoEdits, RollbackError } from "./repo-files.js";

let root: string;
const read = (path: string) => readFile(join(root, path), "utf8");

beforeEach(async () => {
  failure.renameCall = 0;
  failure.failOn = 0;
  failure.failRestoreOf = "";
  root = await mkdtemp(join(tmpdir(), "catenext-atomic-"));
  await writeFile(join(root, "a.txt"), "A0");
  await writeFile(join(root, "b.txt"), "B0");
  await writeFile(join(root, "gone.txt"), "G0");
});
afterEach(() => rmTemp(root));

describe("applyRepoEdits is all-or-nothing", () => {
  const edits = () => [
    { path: "a.txt", before: "A0", after: "A1" },
    { path: "new/c.txt", before: null, after: "C1" },
    { path: "gone.txt", before: "G0", after: null },
    { path: "b.txt", before: "B0", after: "B1" },
  ];

  it("applies every file on success", async () => {
    await applyRepoEdits(root, edits());
    expect(await read("a.txt")).toBe("A1");
    expect(await read("new/c.txt")).toBe("C1");
    expect(await read("b.txt")).toBe("B1");
    await expect(read("gone.txt")).rejects.toThrow();
    expect((await readdir(root)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("leaves all files unchanged when a write fails midway", async () => {
    failure.failOn = 3; // a.txt and new/c.txt already renamed, b.txt fails
    await expect(applyRepoEdits(root, edits())).rejects.toThrow(/simulated/);
    expect(await read("a.txt")).toBe("A0");
    expect(await read("b.txt")).toBe("B0");
    expect(await read("gone.txt")).toBe("G0");
    await expect(read("new/c.txt")).rejects.toThrow();
    expect((await readdir(root)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    // Fully rolled back: the pre-write snapshot is discarded.
    expect(await listBackups(root)).toEqual([]);
  });

  it("surfaces restore failures with the files that need manual attention", async () => {
    failure.failOn = 3;
    failure.failRestoreOf = "a.txt";
    const error = await applyRepoEdits(root, edits()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RollbackError);
    expect((error as RollbackError).failedPaths).toEqual(["a.txt"]);
    expect((error as RollbackError).message).toMatch(/simulated rename failure/);
    expect(await read("b.txt")).toBe("B0");
    expect(await read("gone.txt")).toBe("G0");
    // Partial rollback: the snapshot is kept so the user can still recover.
    expect(await listBackups(root)).toHaveLength(1);
  });

  it("writes nothing when the very first rename fails", async () => {
    failure.failOn = 1;
    await expect(applyRepoEdits(root, edits())).rejects.toThrow(/simulated/);
    expect(await read("a.txt")).toBe("A0");
    expect(await read("b.txt")).toBe("B0");
    expect(await read("gone.txt")).toBe("G0");
  });

  it("refuses a stale plan before touching anything", async () => {
    await mkdir(join(root, "x"));
    await writeFile(join(root, "b.txt"), "CHANGED");
    await expect(applyRepoEdits(root, edits())).rejects.toThrow(/berubah/);
    expect(await read("a.txt")).toBe("A0");
  });

  it("planRepoEdits previews changed and new files without modifying disk", async () => {
    const planned = await planRepoEdits(root, [
      { path: "a.txt", content: "A0" },
      { path: "b.txt", content: "B1" },
      { path: ".env.example", content: "APP_ENV=development\n" },
    ]);
    expect(planned).toEqual([
      { path: "b.txt", before: "B0", after: "B1" },
      { path: ".env.example", before: null, after: "APP_ENV=development\n" },
    ]);
    expect(await read("b.txt")).toBe("B0");
    await expect(read(".env.example")).rejects.toThrow();
  });
});
