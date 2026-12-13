import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { slow } from "../test-helpers/slow.js";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

/** Regression (b2): `sync --yes` must keep the overwritten bytes and `restore <id>` must bring them back. */
const h = createStdioHarness("catenext-sync-backup-");

beforeAll(() => h.setupAll({ withGitTemplate: false }));
beforeEach(() => h.setupEach());
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

describe("sync backup and restore", () => {
  it(
    "sync --yes snapshots a hand-edited stub before overwriting it; restore <id> puts it back byte-for-byte",
    async () => {
      await h.seedProject(["claude-code"]);
      const rel = ".claude/agents/orchestrator.md";
      const path = join(h.root, rel);
      // Hand edits with CRLF line endings: the restore must keep them exactly.
      const mine =
        "---\r\nname: orchestrator\r\ndescription: my own notes\r\n---\r\n<!-- catenext:orchestrator -->\r\nkeep me\r\n";
      await writeFile(path, mine, "utf8");

      const synced = h.runCli(["sync", "--platform", "claude-code", "--yes", "--json"]);
      expect(synced.status, synced.stderr).toBe(0);
      const report = JSON.parse(synced.stdout) as { applied: boolean; backup?: string };
      expect(report.applied).toBe(true);
      expect(report.backup).toEqual(expect.any(String));
      const id = report.backup as string;
      expect(await readFile(path, "utf8")).not.toBe(mine);

      // The snapshot lives under .catenext/backups/<id>/ and holds the exact old bytes.
      const backupDir = join(h.root, ".catenext", "backups", id);
      const files = await readdir(backupDir, { recursive: true });
      expect(files.length).toBeGreaterThan(0);

      // Human output names the id and the restore command.
      await writeFile(path, mine, "utf8");
      const human = h.runCli(["sync", "--platform", "claude-code", "--yes"]);
      expect(human.status, human.stderr).toBe(0);
      expect(human.stdout).toMatch(/catenext restore \S+/);

      await writeFile(path, "clobbered\n", "utf8");
      const restored = h.runCli(["restore", id, "--json"]);
      expect(restored.status, restored.stderr).toBe(0);
      const result = JSON.parse(restored.stdout) as { id: string; restored: string[] };
      expect(result.id).toBe(id);
      expect(result.restored.map((p) => p.replace(/\\/g, "/"))).toContain(rel);
      expect(await readFile(path, "utf8")).toBe(mine);
    },
    slow(60_000),
  );

  it(
    "sync --yes recovers a changed CATENEXT.md with one backup, and a second sync changes nothing",
    async () => {
      await h.seedProject(["claude-code"]);
      const path = join(h.root, "CATENEXT.md");
      const flags = ["sync", "--platform", "claude-code", "--yes", "--json"];
      h.runCli(flags);
      const generated = await readFile(path, "utf8");
      const backups = async () =>
        (await readdir(join(h.root, ".catenext", "backups")).catch(() => [])).filter(
          (name) => name !== ".gitignore",
        );
      const before = await backups();
      await writeFile(path, `${generated}my line\n`, "utf8");

      const first = h.runCli(flags);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stderr).not.toContain("EEXIST");
      const report = JSON.parse(first.stdout) as { files: { path: string }[]; backup: string };
      expect(report.files.map((file) => file.path)).toEqual(["CATENEXT.md"]);
      expect(await readFile(path, "utf8")).toBe(generated);
      const after = await backups();
      expect(after.filter((id) => !before.includes(id))).toEqual([report.backup]);

      const second = JSON.parse(h.runCli(flags).stdout) as { applied: boolean; files: unknown[] };
      expect(second).toMatchObject({ applied: false, files: [] });
      expect(await backups()).toEqual(after);
    },
    slow(60_000),
  );
});
