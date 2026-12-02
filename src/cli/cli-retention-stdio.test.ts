import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { slow } from "../test-helpers/slow.js";
import { createStdioHarness } from "../test-helpers/stdio-helpers.js";

const h = createStdioHarness("catenext-retention-stdio-");

beforeAll(() => h.setupAll({ withGitTemplate: true }));
beforeEach(() => h.setupEach({ cloneGitTemplate: true }));
afterEach(() => h.teardownEach());
afterAll(() => h.teardownAll());

describe("CLI & MCP stdio — docs lifecycle, epic archive, and GC retention", () => {
  it(
    "covers doc archive, restore, list --include-archived, and get --outline|--section",
    async () => {
      await h.seedProject(["claude-code"]);
      const docPath = join(h.fixtureDir, "notes.md");
      await writeFile(docPath, "# Intro\n\nBody.\n\n## Details\n\nMore.\n");
      h.cli(["doc", "save", "notes", "--kind", "other", "--file", docPath]);
      expect(h.cli(["doc", "list"])).toContain("notes");

      h.cli(["doc", "archive", "notes", "--json"]);
      expect(h.cli(["doc", "list"])).not.toContain("notes");
      expect(h.cli(["doc", "list", "--include-archived"])).toContain("notes");
      expect(h.cli(["doc", "list", "--include-archived"])).toContain("[arsip]");

      const outline = JSON.parse(h.cli(["doc", "get", "notes", "--outline", "--json"])) as {
        outline: Array<{ title: string; level: number }>;
      };
      expect(outline.outline.map((item) => item.title)).toEqual(["Intro", "Details"]);

      const section = h.cli(["doc", "get", "notes", "--section", "Details"]);
      expect(section).toContain("More.");
      expect(section).toContain("· bagian: Details");

      expect(h.runCli(["doc", "get", "notes", "--outline", "--section", "Intro"]).status).toBe(1);

      h.cli(["doc", "restore", "notes"]);
      expect(h.cli(["doc", "list"])).toContain("notes");
      expect(h.cli(["doc", "list"])).not.toContain("[arsip]");
    },
    slow(20_000),
  );

  it(
    "supports compact --json on board/brief, epic archive --done, and catenext gc",
    async () => {
      await h.seedProject(["claude-code"]);
      const boardRaw = h.cli(["board", "--json"]).trim();
      expect(boardRaw).not.toContain("\n");
      expect(JSON.parse(boardRaw)).toHaveProperty("epics");

      const boardPretty = h.cli(["board", "--json", "--pretty"]).trim();
      expect(boardPretty).toContain("\n");

      const briefRaw = h.cli(["brief", "--json"]).trim();
      expect(briefRaw).not.toContain("\n");
      expect(JSON.parse(briefRaw)).toHaveProperty("ready_count");

      const archiveDry = JSON.parse(
        h.cli(["epic", "archive", "--done", "--keep", "0", "--dry-run", "--json"]).trim(),
      );
      expect(archiveDry.dry_run).toBe(true);
      expect(archiveDry).toHaveProperty("archived_epics");

      const gcDry = JSON.parse(h.cli(["gc", "--dry-run", "--compact-history", "--json"]).trim());
      expect(gcDry.dry_run).toBe(true);
      expect(gcDry.compact_history).toBe(true);
      expect(gcDry.vacuumed).toBe(false);

      const gcRun = JSON.parse(h.cli(["gc", "--compact-history", "--json"]).trim());
      expect(gcRun.dry_run).toBe(false);
      expect(gcRun.compact_history).toBe(true);
      expect(gcRun.vacuumed).toBe(true);
    },
    slow(30_000),
  );

  it(
    "recalls archived & GC'd epic context over MCP stdio and hides DONE epics on board by default",
    async () => {
      await h.seedProject(["claude-code"]);
      await h.withMcp([], async (client) => {
        const { epic: doneEpic } = await h.mcp(client, "create_epic", {
          title: "Stdio Archived Epic",
          description: "Epic to be archived and compacted",
        });
        const { epic: activeEpic } = await h.mcp(client, "create_epic", {
          title: "Stdio Active Epic",
          description: "Epic that remains active",
        });

        const doneTasks = await h.mcp(client, "create_tasks", {
          epic_id: doneEpic.id,
          tasks: [
            {
              ref: "done-1",
              title: "Completed task for archival",
              prompt_instruction: "Ship feature and record decision",
              scope_files: ["src\\archived.ts".replace(/\\/g, "/")],
              requires_approval: true,
            },
          ],
        });
        const doneTaskId = doneTasks.created[0]?.task_id ?? "";
        await h.approveInProcess("approve_plan", doneTaskId);
        const claimed = await h.mcp(client, "claim_task", {
          task_id: doneTaskId,
          isolation: "task",
        });
        await h.mcp(client, "complete_handoff", {
          task_id: doneTaskId,
          lease_id: claimed.lease_id,
          handoff_summary: {
            files_modified: ["src\\archived.ts".replace(/\\/g, "/")],
            key_decisions: ["STDIO-ARCHIVED-DECISION-42"],
            notes_for_next_agent: "Archived decision recorded",
            verification_command: "npx vitest run: 3 passed, 0 failed",
            git_branch: "catenext/stdio-done",
            last_commit_hash: "1122334",
          },
        });
        await h.approveInProcess("approve", doneTaskId);

        const activeTasks = await h.mcp(client, "create_tasks", {
          epic_id: activeEpic.id,
          tasks: [
            {
              ref: "active-1",
              title: "Active TODO task",
              prompt_instruction: "Stay visible on compact board",
              requires_approval: true,
            },
          ],
        });
        const activeTaskId = activeTasks.created[0]?.task_id ?? "";

        // Before archiving: DONE epic is hidden by default with done_epic_count = 1.
        const defaultBoard = await h.mcp(client, "get_project_board", {});
        expect(defaultBoard.done_epic_count).toBe(1);
        expect(defaultBoard.epics.map((e) => e.id)).toEqual([activeEpic.id]);

        // Status and task_id scope epics[] to matching epics.
        const scopedBoard = await h.mcp(client, "get_project_board", { task_id: activeTaskId });
        expect(scopedBoard.epics.map((e) => e.id)).toEqual([activeEpic.id]);
        expect(scopedBoard.tasks.map((t) => t.id)).toEqual([activeTaskId]);

        // Archive DONE epic + run GC via CLI, then verify search_context recalls via epic_summary_fts over stdio.
        const archiveRes = JSON.parse(
          h.cli(["epic", "archive", "--done", "--keep", "0", "--json"]).trim(),
        );
        expect(archiveRes.archived_epics.map((e: { epic_id: string }) => e.epic_id)).toContain(
          doneEpic.id,
        );

        const gcRes = JSON.parse(h.cli(["gc", "--compact-history", "--json"]).trim());
        expect(gcRes.compacted_task_count).toBe(1);
        expect(gcRes.vacuumed).toBe(true);

        const searchRes = await h.mcp(client, "search_context", {
          query: "STDIO-ARCHIVED-DECISION-42",
        });
        expect(
          searchRes.hits.some((hit) => hit.source === "epic_summary" && hit.ref === doneEpic.id),
        ).toBe(true);
      });
    },
    slow(30_000),
  );
});
