import { briefText, IdSchema } from "@catenext/shared";
import { z } from "zod";
import { scrubText } from "../../core/scrubber.js";
import type { LocalService } from "../../service/index.js";
import { createStyler, formatRelativeTime, renderTable } from "../../ui/index.js";
import { PlanningInputError, prepare } from "./planning-context.js";

const TaskLogInput = z.strictObject({
  task_id: IdSchema.optional(),
  limit: z.number().int().min(1).max(200).default(20),
  event: z.string().trim().min(1).max(200).optional(),
  actor: z.string().trim().min(1).max(200).optional(),
  since: z.string().trim().min(1).optional(),
  format: z.enum(["table", "json", "csv"]).optional(),
});

export type TaskLogOptions = Omit<z.input<typeof TaskLogInput>, "task_id" | "format"> & {
  format?: string;
  json?: boolean;
};

const ISO_TIMESTAMP = z.iso.datetime({ offset: true });
const DURATION_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function logSince(since: string | undefined): string | undefined {
  if (since === undefined) return undefined;
  const relative = /^(\d+)([mhd])$/.exec(since);
  let timestamp = Number.NaN;
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2] as keyof typeof DURATION_MS;
    if (Number.isSafeInteger(amount) && amount > 0) {
      timestamp = Date.now() - amount * DURATION_MS[unit];
    }
  } else if (ISO_TIMESTAMP.safeParse(since).success) {
    timestamp = Date.parse(since);
  }
  const date = new Date(timestamp);
  if (
    !Number.isFinite(date.getTime()) ||
    date.getUTCFullYear() < 0 ||
    date.getUTCFullYear() > 9999
  ) {
    throw new PlanningInputError(
      "--since harus timestamp ISO dengan zona waktu atau durasi positif (24h, 7d, 30m).",
    );
  }
  return date.toISOString();
}

const AUDIT_COLUMNS = [
  "id",
  "project_id",
  "task_id",
  "task_title",
  "event",
  "actor",
  "note",
  "detail",
  "created_at",
] as const;

// Scrub both free text and legacy structured details, where secrets can also be object keys.
const SECRET_FIELD =
  /^(?:password|passwd|pwd|secret|token|(?:api|access|private|signing)[_-]?key|(?:access|refresh|auth)[_-]?token|credentials?|authorization|cookies?|lease[_-]?id)$/i;
function scrubAuditValue<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrubText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([key, child]) => [
          scrubText(key),
          SECRET_FIELD.test(key) ? "[REDACTED:field]" : walk(child),
        ]),
      );
    }
    return v;
  };
  return walk(value) as T;
}

function csvCell(value: string | number | Record<string, unknown> | null): string {
  let cell =
    value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  // RFC 4180 quoting alone does not stop spreadsheet formulas.
  if (typeof value === "string" && /^(?:\s*[=+@-]|[\t\r\n])/.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

export async function taskLog(service: LocalService, taskId?: string, opts: TaskLogOptions = {}) {
  const { json, ...options } = opts;
  const body = prepare(TaskLogInput, { task_id: taskId, ...options }, [
    "task_id",
    "limit",
    "event",
    "actor",
    "since",
    "format",
  ]);
  if (json && body.format && body.format !== "json") {
    throw new PlanningInputError("--json tidak bisa digabung dengan --format selain json.");
  }
  const format = body.format ?? (json ? "json" : "table");
  const events = scrubAuditValue(
    await service.readTaskEvents({
      taskId: body.task_id,
      limit: body.limit,
      event: body.event,
      actor: body.actor,
      since: logSince(body.since),
    }),
  );
  if (format === "json") return console.log(JSON.stringify({ events }, null, 2));
  if (format === "csv") {
    const rows = events.map((event) => AUDIT_COLUMNS.map((key) => csvCell(event[key])).join(","));
    process.stdout.write([AUDIT_COLUMNS.join(","), ...rows, ""].join("\r\n"));
    return;
  }
  if (events.length === 0) {
    return console.log(
      body.task_id
        ? `Belum ada event audit untuk task ${body.task_id}.`
        : "Belum ada event audit task.",
    );
  }
  const styler = createStyler();
  const rows = events.map((ev) => ({
    when: styler.dim(formatRelativeTime(ev.created_at)),
    event: styler.cyan(ev.event),
    actor: ev.actor,
    ...(body.task_id
      ? {}
      : {
          task: `${ev.task_id.slice(0, 8)}${ev.task_title ? ` (${briefText(ev.task_title, 40)})` : ""}`,
        }),
    note: ev.note ? `— ${briefText(ev.note, 80)}` : "",
  }));
  const columns = [
    { key: "when", label: "WHEN" },
    { key: "event", label: "EVENT" },
    { key: "actor", label: "ACTOR" },
    ...(body.task_id ? [] : [{ key: "task", label: "TASK" }]),
    { key: "note", label: "NOTE" },
  ];
  const table = renderTable(columns, rows, { styler, header: false });
  for (const line of table.split("\n")) {
    console.log(line);
  }
}
