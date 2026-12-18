import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmTemp } from "../test-helpers/rm-temp.js";
import {
  BACKUP_KEEP,
  BACKUPS_DIR,
  listBackups,
  loadBackup,
  snapshotFiles,
} from "./file-backups.js";
import { applyRepoEdits, restoreRepoBackup } from "./repo-files.js";

let root: string;
const read = (path: string) => readFile(join(root, path), "utf8");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-file-backups-"));
  await mkdir(join(root, ".claude", "agents"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "# mine\r\nhand edits\r\n");
  await writeFile(join(root, ".claude", "agents", "be.md"), "custom stub\n");
  await writeFile(join(root, "CATENEXT.md"), "old master\n");
});
afterEach(() => rmTemp(root));

describe("applyRepoEdits backups", () => {
  it("snapshots overwritten and deleted files, then restore brings back exact bytes", async () => {
    const { backup } = await applyRepoEdits(root, [
      { path: "AGENTS.md", before: "# mine\r\nhand edits\r\n", after: "# generated\n" },
      { path: ".claude/agents/be.md", before: "custom stub\n", after: "generated stub\n" },
      { path: "CATENEXT.md", before: "old master\n", after: null },
      { path: "NEW.md", before: null, after: "new\n" },
    ]);
    expect(backup).toMatch(/^\d{8}T\d{9}Z/);
    expect(await read("AGENTS.md")).toBe("# generated\n");
    expect(await read(join(BACKUPS_DIR, ".gitignore"))).toBe("*\n");

    const { manifest } = await loadBackup(root, backup as string);
    expect(manifest.files.map((f) => f.path).sort()).toEqual([
      ".claude/agents/be.md",
      "AGENTS.md",
      "CATENEXT.md",
    ]);
    expect(manifest.created).toEqual(["NEW.md"]);

    const result = await restoreRepoBackup(root, backup as string);
    expect(result.restored.sort()).toEqual([".claude/agents/be.md", "AGENTS.md", "CATENEXT.md"]);
    expect(result.kept_created).toEqual(["NEW.md"]);
    // Exact content, CRLF included.
    expect(await read("AGENTS.md")).toBe("# mine\r\nhand edits\r\n");
    expect(await read(".claude/agents/be.md")).toBe("custom stub\n");
    expect(await read("CATENEXT.md")).toBe("old master\n");
    expect(await read("NEW.md")).toBe("new\n");
    // The restore itself is undoable.
    expect(result.backup).not.toBeNull();
    expect(result.backup).not.toBe(backup);
  });

  it("restores a file whose only difference is line endings", async () => {
    const { backup } = await applyRepoEdits(root, [
      { path: "AGENTS.md", before: "# mine\r\nhand edits\r\n", after: "# generated\n" },
    ]);
    await writeFile(join(root, "AGENTS.md"), "# mine\nhand edits\n");
    const result = await restoreRepoBackup(root, backup as string);
    expect(result.restored).toEqual(["AGENTS.md"]);
    expect(await read("AGENTS.md")).toBe("# mine\r\nhand edits\r\n");
  });

  it("reports unchanged files and skips the write", async () => {
    const { backup } = await applyRepoEdits(root, [
      { path: "CATENEXT.md", before: "old master\n", after: "new master\n" },
    ]);
    await writeFile(join(root, "CATENEXT.md"), "old master\n");
    const result = await restoreRepoBackup(root, backup as string);
    expect(result).toMatchObject({ restored: [], unchanged: ["CATENEXT.md"], backup: null });
  });

  it("creates no backup when only new files are written or backup is disabled", async () => {
    expect((await applyRepoEdits(root, [{ path: "x.md", before: null, after: "x" }])).backup).toBe(
      null,
    );
    expect(
      (
        await applyRepoEdits(root, [{ path: "x.md", before: "x", after: "y" }], {
          backup: false,
        })
      ).backup,
    ).toBe(null);
    expect(await listBackups(root)).toEqual([]);
  });

  it("rejects a tampered backup copy and an unknown id", async () => {
    const { backup } = await applyRepoEdits(root, [
      { path: "CATENEXT.md", before: "old master\n", after: "new master\n" },
    ]);
    await writeFile(join(root, BACKUPS_DIR, backup as string, "files", "CATENEXT.md"), "evil\n");
    await expect(restoreRepoBackup(root, backup as string)).rejects.toThrow(/hash/);
    await expect(restoreRepoBackup(root, "20000101T000000000Z")).rejects.toThrow(/tidak ditemukan/);
    await expect(restoreRepoBackup(root, "../etc")).rejects.toThrow(/tidak valid/);
    expect(await read("CATENEXT.md")).toBe("new master\n");
  });

  it("prunes snapshots beyond the retention limit", async () => {
    const target = [{ path: "CATENEXT.md", target: join(root, "CATENEXT.md") }];
    for (let i = 0; i < BACKUP_KEEP + 3; i += 1) {
      await snapshotFiles(root, target, [], new Date(Date.UTC(2026, 0, 1, 0, 0, i)));
    }
    const ids = await listBackups(root);
    expect(ids).toHaveLength(BACKUP_KEEP);
    expect(ids.at(-1)).toBe("20260101T000003000Z");
    const dirs = await readdir(join(root, BACKUPS_DIR));
    expect(dirs).toContain(".gitignore");
  });

  it("suffixes ids on a same-millisecond collision", async () => {
    const target = [{ path: "CATENEXT.md", target: join(root, "CATENEXT.md") }];
    const now = new Date(Date.UTC(2026, 11, 2, 10, 0, 0, 5));
    expect(await snapshotFiles(root, target, [], now)).toBe("20261202T100000005Z");
    expect(await snapshotFiles(root, target, [], now)).toBe("20261202T100000005Z-2");
  });

  it("rejects symlinked backup entries, backslash traversal, NUL bytes, and absolute manifest paths", async () => {
    const { backup } = await applyRepoEdits(root, [
      { path: "CATENEXT.md", before: "old master\n", after: "new master\n" },
    ]);
    const id = backup as string;
    const backupDir = join(root, BACKUPS_DIR, id);
    const manifestPath = join(backupDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      version: 1;
      id: string;
      created_at: string;
      files: { path: string; sha256: string }[];
      created: string[];
    };
    const dummyHash = createHash("sha256").update("x").digest("hex");

    for (const badPath of ["..\\AGENTS.md", "/etc/passwd", "a/../../b", "AGENTS\0.md"]) {
      await writeFile(
        manifestPath,
        JSON.stringify({ ...manifest, files: [{ path: badPath, sha256: dummyHash }] }),
      );
      await expect(loadBackup(root, id)).rejects.toThrow(/path tidak valid/);
    }

    // Restore valid manifest, replace copied entry with a symlink.
    await writeFile(manifestPath, JSON.stringify(manifest));
    const entryPath = join(backupDir, "files", "CATENEXT.md");
    await rm(entryPath);
    await symlink(join(root, "CATENEXT.md"), entryPath);
    await expect(loadBackup(root, id)).rejects.toThrow(/symlink/);

    // Symlinked manifest.json
    const outsideManifest = join(root, "outside-manifest.json");
    await writeFile(outsideManifest, JSON.stringify(manifest));
    await rm(manifestPath);
    await symlink(outsideManifest, manifestPath);
    await expect(loadBackup(root, id)).rejects.toThrow(/symlink/);

    // Symlinked backup directory
    const symId = "20261202T100000099Z";
    await symlink(backupDir, join(root, BACKUPS_DIR, symId));
    await expect(loadBackup(root, symId)).rejects.toThrow(/symlink/);
  });
});
