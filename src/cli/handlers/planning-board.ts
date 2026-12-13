import { GetProjectBoardInput, type McpToolOutput, TASK_STATUSES } from "@catenext/shared";
import type { z } from "zod";
import type { LocalService } from "../../service/index.js";
import { formatStatusCounts } from "../../ui/badges.js";
import { createStyler, renderTable, type Styler, statusBadge } from "../../ui/index.js";
import { PlanningInputError, prepare } from "./planning-context.js";

type BoardOutput = McpToolOutput<"get_project_board">;
type BoardTask = BoardOutput["tasks"][number];

/** Default polling interval for `catenext board --watch` (ms). */
export const BOARD_WATCH_DEFAULT_INTERVAL_MS = 2000;
/** Lowest accepted `--interval` for `catenext board --watch` (ms). */
export const BOARD_WATCH_MIN_INTERVAL_MS = 250;

export interface BoardShowOptions {
  epic?: string;
  task?: string;
  /** Status filter; values may be repeated, comma-separated, and any case. */
  status?: string[];
  /** Persona alias filter (`be` or `@be`); repeatable/comma-separated. */
  persona?: string[];
  /** Target repo filter; repeatable/comma-separated. */
  repo?: string[];
  includeArchived?: boolean;
  all?: boolean;
  verbose?: boolean;
  json?: boolean;
  pretty?: boolean;
  /** Redraw the board every `interval` ms until Ctrl+C. */
  watch?: boolean;
  interval?: number;
  /** `false` forces plain output (`--no-color`); otherwise NO_COLOR/TTY decide. */
  color?: boolean;
}

/** Test seams for `--watch`; production uses real timers, stdout and SIGINT. */
export interface BoardWatchDeps {
  signal?: AbortSignal;
  /** Stop after N renders (tests). */
  maxTicks?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  write?: (text: string) => void;
  /** Clear the screen between frames (default: stdout is a TTY and output is not JSON). */
  clearScreen?: boolean;
  now?: () => Date;
}

type BoardRequest = { body: z.output<typeof GetProjectBoardInput>; filter: BoardFilter };

interface BoardFilter {
  persona: string[];
  repo: string[];
  statuses: string[];
}

/** Langkah berikut yang paling masuk akal untuk board tanpa task. */
export function emptyBoardNextStep(res: Pick<BoardOutput, "epics" | "personas">): string {
  if (res.personas.length === 0) {
    return "tambahkan persona (catenext persona set <alias> --role <role>)";
  }
  if (res.epics.length === 0) return 'buat epic (catenext epic create "<judul>")';
  return "ajukan task DRAFT (catenext task create --epic <id> --title ... --prompt ...)";
}

/** Ringkasan empty state: `0 task · N persona · langkah berikut: ...`. */
export function emptyBoardSummary(res: Pick<BoardOutput, "epics" | "personas">): string {
  return `0 task · ${res.personas.length} persona · langkah berikut: ${emptyBoardNextStep(res)}`;
}

function splitList(values: readonly string[] | undefined): string[] {
  return (values ?? [])
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/** Normalise `--status` values (repeatable, comma-separated, case-insensitive). */
export function parseBoardStatuses(values: readonly string[] | undefined): string[] {
  const known: readonly string[] = TASK_STATUSES;
  const out: string[] = [];
  const invalid: string[] = [];
  for (const raw of splitList(values)) {
    const status = raw.toUpperCase().replace(/-/g, "_");
    if (!known.includes(status)) invalid.push(raw);
    else if (!out.includes(status)) out.push(status);
  }
  if (invalid.length > 0) {
    throw new PlanningInputError(
      `Status tidak dikenal: ${invalid.join(", ")}. Pilihan: ${TASK_STATUSES.join(", ")}`,
    );
  }
  return out;
}

/** Normalise `--persona` (strip `@`) and `--repo` filter values. */
export function parseBoardFilter(
  values: readonly string[] | undefined,
  kind: "persona" | "repo",
): string[] {
  const list = splitList(values).map((v) => (kind === "persona" ? v.replace(/^@/, "") : v));
  return [...new Set(list)];
}

/** Client-side persona/repo filter over board tasks (status is filtered server-side). */
export function filterBoardTasks(
  tasks: readonly BoardTask[],
  filter: { persona?: readonly string[]; repo?: readonly string[] },
): BoardTask[] {
  const personas = filter.persona ?? [];
  const repos = filter.repo ?? [];
  return tasks.filter(
    (t) =>
      (personas.length === 0 || (t.persona != null && personas.includes(t.persona))) &&
      (repos.length === 0 || (t.target_repo != null && repos.includes(t.target_repo))),
  );
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

/**
 * Satu baris "langkah berikut" untuk board yang berisi task: persetujuan manusia dulu,
 * lalu task siap delegasi, blocker, task berjalan, dependensi, dan terakhir arsip epic selesai.
 */
export function boardNextStep(tasks: readonly BoardTask[]): string {
  if (tasks.length === 0) return "tidak ada task yang cocok; longgarkan filter";
  const count = (status: string) => tasks.filter((t) => t.status === status).length;
  const pending = count("DRAFT") + count("NEEDS_REVIEW");
  if (pending > 0) {
    return `${pending} task menunggu persetujuan manusia (catenext brief)`;
  }
  const ready = tasks.find((t) => t.is_ready);
  if (ready) {
    const alias = ready.persona ?? "<alias>";
    return `delegasikan ${shortId(ready.id)} ke @${alias} (catenext task start ${ready.id} --as ${alias}; kirim catenext task brief)`;
  }
  const blocked = tasks.find((t) => t.status === "BLOCKED");
  if (blocked) {
    return `selesaikan blocker ${shortId(blocked.id)} (catenext board --task ${blocked.id})`;
  }
  const running = count("IN_PROGRESS");
  if (running > 0) {
    return `tunggu handoff ${running} task IN_PROGRESS (catenext board --watch)`;
  }
  const waiting = count("TODO") + count("REVISION_REQUESTED");
  if (waiting > 0) {
    return `${waiting} task menunggu dependensi selesai (catenext board --verbose)`;
  }
  return "semua task DONE; arsipkan epic selesai (catenext epic archive --done)";
}

function countByStatus(tasks: readonly BoardTask[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return counts;
}

function boardStyler(opts: BoardShowOptions): Styler {
  return createStyler({ json: opts.json, ...(opts.color === false ? { color: false } : {}) });
}

function buildRequest(opts: BoardShowOptions): BoardRequest {
  const statuses = parseBoardStatuses(opts.status);
  const body = prepare(
    GetProjectBoardInput,
    {
      ...(opts.epic ? { epic_id: opts.epic } : {}),
      ...(opts.task ? { task_id: opts.task } : {}),
      ...(statuses.length ? { status: statuses } : {}),
      ...(opts.includeArchived ? { include_archived: true } : {}),
      ...(opts.all ? { include_done_epics: true } : {}),
      ...(opts.verbose ? { compact: false, verbose: true } : { compact: true }),
    },
    [
      "epic_id",
      "task_id",
      "status",
      "include_archived",
      "include_done_epics",
      "compact",
      "verbose",
    ],
  );
  return {
    body,
    filter: {
      persona: parseBoardFilter(opts.persona, "persona"),
      repo: parseBoardFilter(opts.repo, "repo"),
      statuses,
    },
  };
}

async function fetchBoard(service: LocalService, req: BoardRequest): Promise<BoardOutput> {
  const res = await service.callTool("get_project_board", req.body);
  if (req.filter.persona.length === 0 && req.filter.repo.length === 0) return res;
  // JSON shape stays identical; only the task list is narrowed.
  return { ...res, tasks: filterBoardTasks(res.tasks, req.filter) };
}

function filterSummary(filter: BoardFilter): string {
  return [
    filter.persona.length ? `persona=${filter.persona.map((p) => `@${p}`).join(",")}` : null,
    filter.repo.length ? `repo=${filter.repo.join(",")}` : null,
    filter.statuses.length ? `status=${filter.statuses.join(",")}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Render the human-readable board as lines (shared by one-shot and `--watch`). */
export function renderBoardLines(
  res: BoardOutput,
  opts: { task?: string; persona?: string[]; repo?: string[]; statuses?: string[] },
  styler: Styler,
): string[] {
  const filter: BoardFilter = {
    persona: opts.persona ?? [],
    repo: opts.repo ?? [],
    statuses: opts.statuses ?? [],
  };
  const personaOrRepo = filter.persona.length > 0 || filter.repo.length > 0;
  const filtered = personaOrRepo || filter.statuses.length > 0;
  const emptyState = res.tasks.length === 0 && !opts.task && !filtered;
  const lines: string[] = [];
  lines.push(styler.bold("Repo:"));
  if (res.repos.length === 0 && emptyState) lines.push(styler.dim("  (belum ada repo)"));
  for (const r of res.repos) {
    const personas = r.personas.length ? r.personas.join(", ") : styler.dim("(belum ada persona)");
    lines.push(`  ${styler.cyan(r.repo)}: ${personas}`);
  }
  if (emptyState && res.personas.length > 0) {
    lines.push(styler.bold("Persona:"));
    for (const p of res.personas) {
      const repos = p.repos.length ? p.repos.join(", ") : "repo bebas";
      lines.push(`  ${styler.cyan(`@${p.alias}`)} ${styler.dim(`(${p.role} · ${repos})`)}`);
    }
  }
  if (filtered) {
    lines.push(styler.dim(`Filter: ${filterSummary(filter)} (${res.tasks.length} task cocok)`));
  }
  for (const e of res.epics) {
    const epicTasks = res.tasks.filter((x) => x.epic_id === e.id);
    // With a persona/repo filter, epics without a matching task are noise.
    if (personaOrRepo && epicTasks.length === 0) continue;
    const counts =
      formatStatusCounts(personaOrRepo ? countByStatus(epicTasks) : e.counts, { styler }) ||
      "empty";
    lines.push("", `${styler.bold(`# ${e.title}`)}  ${styler.dim("[")}${counts}${styler.dim("]")}`);
    if (epicTasks.length === 0) {
      lines.push(styler.dim("  (belum ada task)"));
      continue;
    }
    const rows = epicTasks.map((t) => {
      const who = t.persona ? `@${t.persona}` : t.role ? `role ${t.role}` : "-";
      const flags = [t.is_ready ? "siap" : null, t.is_stale ? "stale" : null]
        .filter(Boolean)
        .join(",");
      return {
        status: statusBadge(t.status, styler),
        id: t.id,
        title: t.title,
        owner: `${t.target_repo ?? "repo bebas"} · ${who}`,
        flags,
      };
    });
    lines.push(
      renderTable(
        [
          { key: "status", label: "STATUS" },
          { key: "id", label: "ID" },
          { key: "title", label: "TITLE", maxWidth: 48 },
          { key: "owner", label: "OWNER" },
          { key: "flags", label: "FLAGS" },
        ],
        rows,
        { styler },
      ),
    );
  }
  if (emptyState) {
    lines.push("", emptyBoardSummary(res));
  } else {
    lines.push("", `${styler.bold("Langkah berikut:")} ${boardNextStep(res.tasks)}`);
  }
  if (res.done_epic_count && res.done_epic_count > 0) {
    lines.push(
      "",
      styler.dim(`+ ${res.done_epic_count} completed epics (use --all or catenext epic list)`),
    );
  }
  if (res.truncated) {
    lines.push("", styler.dim("(daftar dipotong; pakai --epic untuk mempersempit)"));
  }
  return lines;
}

function renderOutput(
  res: BoardOutput,
  filter: BoardFilter,
  opts: BoardShowOptions,
  styler: Styler,
): string {
  if (opts.json) return opts.pretty ? JSON.stringify(res, null, 2) : JSON.stringify(res);
  return renderBoardLines(res, { task: opts.task, ...filter }, styler).join("\n");
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * `catenext board --watch`: redraw every `interval` ms until Ctrl+C (or `signal` aborts).
 * Text mode clears the screen on a TTY; `--json` emits one compact JSON document per line (NDJSON).
 * Returns the number of frames rendered.
 */
export async function boardWatch(
  service: LocalService,
  opts: BoardShowOptions,
  deps: BoardWatchDeps = {},
): Promise<number> {
  const interval = opts.interval ?? BOARD_WATCH_DEFAULT_INTERVAL_MS;
  if (!Number.isFinite(interval) || interval < BOARD_WATCH_MIN_INTERVAL_MS) {
    throw new PlanningInputError(`--interval minimal ${BOARD_WATCH_MIN_INTERVAL_MS} ms`);
  }
  const req = buildRequest(opts);
  const styler = boardStyler(opts);
  const write = deps.write ?? ((text: string) => void process.stdout.write(text));
  const sleep = deps.sleep ?? abortableSleep;
  const now = deps.now ?? (() => new Date());
  const clear = deps.clearScreen ?? (!opts.json && Boolean(process.stdout.isTTY));

  const controller = new AbortController();
  const stop = () => controller.abort();
  if (deps.signal) {
    if (deps.signal.aborted) stop();
    else deps.signal.addEventListener("abort", stop, { once: true });
  } else {
    process.once("SIGINT", stop);
  }
  let ticks = 0;
  try {
    while (!controller.signal.aborted) {
      const res = await fetchBoard(service, req);
      const body = renderOutput(res, req.filter, { ...opts, pretty: false }, styler);
      ticks += 1;
      if (opts.json) {
        write(`${body}\n`);
      } else {
        const header = styler.dim(
          `catenext board --watch · tiap ${interval} ms · ${now().toISOString()} · Ctrl+C untuk keluar`,
        );
        write(`${clear ? "\x1b[2J\x1b[H" : ""}${header}\n${body}\n`);
      }
      if (deps.maxTicks !== undefined && ticks >= deps.maxTicks) break;
      await sleep(interval, controller.signal);
    }
  } finally {
    if (deps.signal) deps.signal.removeEventListener("abort", stop);
    else process.removeListener("SIGINT", stop);
  }
  return ticks;
}

/** Papan proyek lintas repo untuk orchestrator (setara get_project_board). */
export async function boardShow(
  service: LocalService,
  opts: BoardShowOptions,
  deps?: BoardWatchDeps,
): Promise<void> {
  if (opts.watch) {
    await boardWatch(service, opts, deps);
    return;
  }
  const req = buildRequest(opts);
  const res = await fetchBoard(service, req);
  console.log(renderOutput(res, req.filter, opts, boardStyler(opts)));
}
