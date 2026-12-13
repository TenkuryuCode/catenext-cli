import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatenextConfigSchema, type McpToolOutput } from "@catenext/shared";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerInspectCommands } from "../../commands/inspect.js";
import { LocalService } from "../../service/index.js";
import { rmTemp } from "../../test-helpers/rm-temp.js";
import { createStyler, stripAnsi } from "../../ui/index.js";
import {
  boardNextStep,
  boardShow,
  boardWatch,
  filterBoardTasks,
  parseBoardFilter,
  parseBoardStatuses,
  renderBoardLines,
} from "./planning-board.js";
import { PlanningInputError } from "./planning-context.js";
import { personaSet } from "./planning-persona.js";

type BoardOutput = McpToolOutput<"get_project_board">;
type BoardTask = BoardOutput["tasks"][number];

const ANSI = "\u001b[";

let root: string;
let service: LocalService;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "catenext-board-"));
  const config = CatenextConfigSchema.parse({
    schema_version: 1,
    project_id: randomUUID(),
    project_name: "BoardTest",
    repo_name: "api",
    platforms: ["cursor"],
  });
  await mkdir(join(root, ".catenext"), { recursive: true });
  await writeFile(join(root, ".catenext", "config.yaml"), JSON.stringify(config));
  service = new LocalService(root, config);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rmTemp(root);
});

function task(partial: Partial<BoardTask> & Pick<BoardTask, "status">): BoardTask {
  return {
    id: partial.id ?? randomUUID(),
    title: partial.title ?? "T",
    epic_id: partial.epic_id ?? "00000000-0000-4000-8000-000000000000",
    ...partial,
  };
}

async function seedBoard() {
  await personaSet(service, "be", "backend", ["Write tests"], false, ["api"]);
  await personaSet(service, "dx", "dx", ["CLI UX"], false, ["cli"]);
  const { epic: apiEpic } = await service.callTool("create_epic", { title: "ApiEpic" });
  const { epic: cliEpic } = await service.callTool("create_epic", { title: "CliEpic" });
  await service.callTool("create_tasks", {
    epic_id: apiEpic.id,
    tasks: [
      {
        ref: "a",
        title: "BackendTask",
        prompt_instruction: "Do backend",
        persona: "be",
        target_repo: "api",
      },
    ],
  });
  await service.callTool("create_tasks", {
    epic_id: cliEpic.id,
    tasks: [
      {
        ref: "b",
        title: "CliTask",
        prompt_instruction: "Do cli",
        persona: "dx",
        target_repo: "cli",
      },
    ],
  });
}

function captureLogs(): string[] {
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((msg: unknown) => logs.push(String(msg)));
  return logs;
}

describe("board filter parsing", () => {
  it("accepts repeated, comma-separated, any-case statuses and dedupes them", () => {
    expect(parseBoardStatuses(["todo,needs-review", "TODO", " done "])).toEqual([
      "TODO",
      "NEEDS_REVIEW",
      "DONE",
    ]);
    expect(parseBoardStatuses(undefined)).toEqual([]);
  });

  it("rejects unknown statuses with the list of valid ones", () => {
    expect(() => parseBoardStatuses(["todo,bogus"])).toThrow(PlanningInputError);
    expect(() => parseBoardStatuses(["bogus"])).toThrow(/Status tidak dikenal: bogus.*DRAFT/);
  });

  it("strips @ from personas and splits repo lists", () => {
    expect(parseBoardFilter(["@be,dx", "be"], "persona")).toEqual(["be", "dx"]);
    expect(parseBoardFilter(["api, cli"], "repo")).toEqual(["api", "cli"]);
    expect(parseBoardFilter(["@weird"], "repo")).toEqual(["@weird"]);
  });

  it("filters tasks by persona and repo (AND), ignoring unassigned tasks", () => {
    const tasks = [
      task({ status: "TODO", persona: "be", target_repo: "api" }),
      task({ status: "TODO", persona: "dx", target_repo: "cli" }),
      task({ status: "TODO", persona: null, target_repo: null }),
    ];
    expect(filterBoardTasks(tasks, {})).toHaveLength(3);
    expect(filterBoardTasks(tasks, { persona: ["be"] })).toHaveLength(1);
    expect(filterBoardTasks(tasks, { repo: ["cli", "api"] })).toHaveLength(2);
    expect(filterBoardTasks(tasks, { persona: ["be"], repo: ["cli"] })).toHaveLength(0);
  });
});

describe("boardNextStep", () => {
  it("prioritises human approvals, then ready work, blockers, running, deps and archive", () => {
    const ready = task({ status: "TODO", is_ready: true, persona: "be" });
    const blocked = task({ status: "BLOCKED" });
    expect(boardNextStep([])).toMatch(/longgarkan filter/);
    expect(
      boardNextStep([task({ status: "DRAFT" }), task({ status: "NEEDS_REVIEW" }), ready]),
    ).toBe("2 task menunggu persetujuan manusia (catenext brief)");
    expect(boardNextStep([blocked, ready])).toBe(
      `delegasikan ${ready.id.slice(0, 8)} ke @be (catenext task start ${ready.id} --as be; kirim catenext task brief)`,
    );
    expect(boardNextStep([task({ status: "TODO", is_ready: true })])).toMatch(/--as <alias>/);
    expect(boardNextStep([blocked, task({ status: "IN_PROGRESS" })])).toContain(
      `catenext board --task ${blocked.id}`,
    );
    expect(boardNextStep([task({ status: "IN_PROGRESS" })])).toMatch(/tunggu handoff 1 task/);
    expect(boardNextStep([task({ status: "TODO", is_ready: false })])).toMatch(/dependensi/);
    expect(boardNextStep([task({ status: "DONE" })])).toMatch(/catenext epic archive --done/);
  });
});

describe("renderBoardLines colours", () => {
  const res: BoardOutput = {
    epics: [
      { id: "00000000-0000-4000-8000-000000000000", title: "E", counts: { TODO: 1, DONE: 2 } },
    ],
    repos: [],
    personas: [],
    tasks: [task({ status: "TODO", is_ready: true, persona: "be" })],
    truncated: false,
  };

  it("colours status badges and counts when colour is enabled", () => {
    const text = renderBoardLines(res, {}, createStyler({ color: true, env: {} })).join("\n");
    expect(text).toContain(ANSI);
    const plain = stripAnsi(text);
    expect(plain).toContain("# E  [TODO:1 DONE:2]");
    expect(plain).toContain("○ TODO");
    expect(plain).toMatch(/Langkah berikut: delegasikan/);
  });

  it("stays plain under NO_COLOR and for non-TTY output", () => {
    const noColor = createStyler({ color: true, env: { NO_COLOR: "1" } });
    expect(renderBoardLines(res, {}, noColor).join("\n")).not.toContain(ANSI);
    const nonTty = createStyler({ env: {}, isTTY: false });
    expect(renderBoardLines(res, {}, nonTty).join("\n")).not.toContain(ANSI);
  });
});

describe("boardShow", () => {
  it("filters by persona/repo in text mode and shows the filter + next step", async () => {
    await seedBoard();
    const logs = captureLogs();

    await boardShow(service, { persona: ["@be"] });
    let text = logs.join("\n");
    expect(text).not.toContain(ANSI);
    expect(text).toContain("Filter: persona=@be (1 task cocok)");
    expect(text).toContain("BackendTask");
    expect(text).not.toContain("CliTask");
    expect(text).not.toContain("CliEpic");
    expect(text).toContain("Langkah berikut: 1 task menunggu persetujuan manusia");

    logs.length = 0;
    await boardShow(service, { repo: ["cli"], color: false });
    text = logs.join("\n");
    expect(text).toContain("CliTask");
    expect(text).not.toContain("BackendTask");

    logs.length = 0;
    await boardShow(service, { persona: ["nobody"] });
    expect(logs.join("\n")).toContain("tidak ada task yang cocok");
    expect(logs.join("\n")).not.toContain("0 task ·");

    logs.length = 0;
    await boardShow(service, { status: ["done"] });
    expect(logs.join("\n")).toContain("Filter: status=DONE (0 task cocok)");
  });

  it("keeps --json backward compatible and only narrows tasks under filters", async () => {
    await seedBoard();
    const logs = captureLogs();

    await boardShow(service, { json: true });
    expect(logs).toHaveLength(1);
    const raw = await service.callTool("get_project_board", { compact: true, limit: 100 });
    expect(logs[0]).toBe(JSON.stringify(raw));
    const full = JSON.parse(logs[0] ?? "{}");
    expect(full.tasks).toHaveLength(2);

    logs.length = 0;
    await boardShow(service, { json: true, persona: ["dx"] });
    const narrowed = JSON.parse(logs[0] ?? "{}");
    expect(Object.keys(narrowed).sort()).toEqual(Object.keys(full).sort());
    expect(narrowed.epics).toEqual(full.epics);
    expect(narrowed.tasks.map((t: BoardTask) => t.title)).toEqual(["CliTask"]);
    expect(logs[0]).not.toContain(ANSI);
  });

  it("rejects unknown statuses before calling the service", async () => {
    const spy = vi.spyOn(service, "callTool");
    await expect(boardShow(service, { status: ["nope"] })).rejects.toThrow(/Status tidak dikenal/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("board --watch", () => {
  it("redraws text frames with a header until maxTicks, clearing the screen", async () => {
    await seedBoard();
    const frames: string[] = [];
    const sleep = vi.fn(async (_ms: number, _signal: AbortSignal) => {});
    const ticks = await boardWatch(
      service,
      { watch: true, interval: 500, persona: ["be"] },
      {
        maxTicks: 2,
        sleep,
        write: (t) => frames.push(t),
        clearScreen: true,
        now: () => new Date("2026-12-02T00:00:00.000Z"),
      },
    );
    expect(ticks).toBe(2);
    expect(frames).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]?.[0]).toBe(500);
    expect(frames[0]?.startsWith("\u001b[2J\u001b[H")).toBe(true);
    const plain = stripAnsi(frames[0] ?? "");
    expect(plain).toContain("catenext board --watch · tiap 500 ms · 2026-12-02T00:00:00.000Z");
    expect(plain).toContain("BackendTask");
    expect(plain).not.toContain("CliTask");
  });

  it("emits NDJSON in --json mode and stops when the signal aborts", async () => {
    await seedBoard();
    const frames: string[] = [];
    const controller = new AbortController();
    const ticks = await boardWatch(
      service,
      { watch: true, json: true, pretty: true },
      {
        signal: controller.signal,
        sleep: async () => {
          if (frames.length >= 3) controller.abort();
        },
        write: (t) => frames.push(t),
      },
    );
    expect(ticks).toBe(3);
    for (const frame of frames) {
      expect(frame.endsWith("\n")).toBe(true);
      expect(frame.trimEnd()).not.toContain("\n");
      expect(JSON.parse(frame).tasks).toHaveLength(2);
    }
  });

  it("validates the interval and is routed through boardShow", async () => {
    await expect(boardWatch(service, { watch: true, interval: 10 })).rejects.toThrow(/minimal 250/);
    const frames: string[] = [];
    await boardShow(service, { watch: true }, { maxTicks: 1, write: (t) => frames.push(t) });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain("0 task · 0 persona");
  });

  it("does not leak SIGINT listeners", async () => {
    const before = process.listenerCount("SIGINT");
    await boardWatch(service, { watch: true }, { maxTicks: 1, write: () => {} });
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("board command", () => {
  function boardCommand() {
    const program = new Command();
    registerInspectCommands(program);
    const cmd = program.commands.find((c) => c.name() === "board");
    if (!cmd) throw new Error("board command missing");
    return cmd;
  }

  it("documents the new options and colour rules in --help", () => {
    const cmd = boardCommand();
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    });
    cmd.outputHelp();
    const help = chunks.join("");
    for (const flag of ["--persona <alias>", "--repo <name>", "--status <status>", "--watch"]) {
      expect(help).toContain(flag);
    }
    expect(help).toContain("--interval <ms>");
    expect(help).toContain("--no-color");
    expect(help).toContain("NO_COLOR");
    expect(help).toContain("Langkah berikut");
    expect(help).toContain("catenext board --watch --interval 5000");
  });

  it("rejects a too-small --interval at parse time", () => {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {} });
    registerInspectCommands(program);
    for (const c of program.commands) c.exitOverride();
    expect(() => program.parse(["board", "--watch", "--interval", "10"], { from: "user" })).toThrow(
      /--interval minimal 250 ms/,
    );
  });
});
