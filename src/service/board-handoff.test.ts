import { describe, expect, it } from "vitest";
import type { BoardSlice } from "../db/codecs/slices-board.js";
import { formatBoardSlice } from "./board.js";

const ID = "11111111-1111-4111-8111-111111111111";
const EPIC = "22222222-2222-4222-8222-222222222222";
const handoff = {
  git_branch: "feat/x",
  last_commit_hash: "abcdef1",
  files_modified: ["a.ts"],
  key_decisions: ["d"],
  verification_command: "pnpm test",
  notes_for_next_agent: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked",
};
const slice = {
  epics: [{ id: EPIC, title: "E", task_counts: { DONE: 1 } }],
  repos: [],
  personas: [],
  tasks: [
    {
      id: ID,
      epicId: EPIC,
      title: "T",
      status: "DONE",
      role: null,
      target: null,
      persona: null,
      dependencies: [],
      isReady: false,
      stale: false,
      revision: 0,
      handoff,
    },
  ],
} as unknown as BoardSlice;

describe("board handoff", () => {
  it.each([true, false])("includes scrubbed handoff only with task_id (compact=%s)", (compact) => {
    const scoped = formatBoardSlice(slice, { task_id: ID, compact, limit: 50 } as never);
    expect(scoped.tasks[0]?.handoff).toMatchObject({
      git_branch: "feat/x",
      last_commit_hash: "abcdef1",
      files_modified: ["a.ts"],
      verification_command: "pnpm test",
    });
    expect(scoped.tasks[0]?.handoff?.notes_for_next_agent).not.toContain("ghp_");
    const listed = formatBoardSlice(slice, {
      compact,
      limit: 50,
      include_done_epics: true,
    } as never);
    expect(listed.tasks[0]).not.toHaveProperty("handoff");
  });
});

describe("board empty state", () => {
  const persona = { alias: "be", role: "backend", rules: ["r"], repos: ["api"] };
  const directory = {
    epics: [{ id: EPIC, title: "E", task_counts: {} }],
    repos: ["api"],
    personas: [persona],
    tasks: [],
  } as unknown as BoardSlice;

  it("keeps registered repos and personas in compact mode when no task is visible", () => {
    const out = formatBoardSlice(directory, { compact: true, limit: 50 } as never);
    expect(out.tasks).toEqual([]);
    expect(out.personas.map((p) => p.alias)).toEqual(["be"]);
    expect(out.repos).toEqual([{ repo: "api", personas: ["be"] }]);
  });

  it("treats a board whose only tasks sit in hidden DONE epics as empty", () => {
    const out = formatBoardSlice(
      { ...slice, repos: ["api"], personas: [persona] } as never,
      {
        compact: true,
        limit: 50,
      } as never,
    );
    expect(out.tasks).toEqual([]);
    expect(out.done_epic_count).toBe(1);
    expect(out.personas).toHaveLength(1);
  });

  it("stays token-cheap in compact mode when tasks are visible or a filter is set", () => {
    const withTasks = formatBoardSlice(
      { ...slice, repos: ["api"], personas: [persona] } as never,
      {
        compact: true,
        limit: 50,
        include_done_epics: true,
      } as never,
    );
    expect(withTasks.tasks).toHaveLength(1);
    expect(withTasks.repos).toEqual([]);
    expect(withTasks.personas).toEqual([]);
    const filtered = formatBoardSlice(directory, {
      compact: true,
      limit: 50,
      status: ["TODO"],
    } as never);
    expect(filtered.personas).toEqual([]);
    expect(filtered.repos).toEqual([]);
  });
});
