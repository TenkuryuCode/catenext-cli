import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type CatenextConfig, IdSchema } from "@catenext/shared";
import { type ApprovalAction, ApprovalSnapshotSchema } from "../core/approval-policy.js";
import { LocalService, LocalServiceError } from "../service/index.js";
import type { WatchEventRow } from "../watch/snapshot.js";
import { renderDashboardHtml } from "./html.js";
import {
  collectDocumentDetail,
  collectTaskDetail,
  collectUiEvents,
  collectUiSnapshot,
  type UiDashboardSnapshot,
  type UiDocumentDetail,
  type UiTaskDetail,
} from "./snapshot.js";

export const DEFAULT_UI_HOST = "127.0.0.1";
export const DEFAULT_UI_PORT = 4173;
export const DEFAULT_UI_INTERVAL_MS = 2000;

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1") {
    return true;
  }
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
    normalized,
  );
}

export type UiServerOptions = {
  root: string;
  config: CatenextConfig;
  host?: string;
  port?: number;
  epic?: string;
  intervalMs?: number;
  collectSnapshot?: typeof collectUiSnapshot;
  collectTask?: typeof collectTaskDetail;
  collectDocument?: typeof collectDocumentDetail;
  collectEvents?: typeof collectUiEvents;
};

export type RunningUiServer = {
  server: Server;
  host: string;
  port: number;
  url: string;
  csrfToken: string;
  close: () => Promise<void>;
};

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
  });
  res.end(html);
}

function parsePositiveInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function openBrowserUrl(url: string): void {
  const platform = process.platform;
  const [cmd, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    /* ignore browser launch failure; URL is printed to stdout */
  }
}

const MAX_JSON_BODY_BYTES = 16 * 1024;

function tokensEqual(expected: string, actual: string | string[] | undefined): boolean {
  if (typeof actual !== "string" || actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(actual, "utf8"));
}

function isAllowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new LocalServiceError("invalid_input", "Request body terlalu besar (maksimal 16 KB).");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) throw new LocalServiceError("invalid_input", "Body JSON wajib diisi.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LocalServiceError("invalid_input", "Body bukan JSON yang valid.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LocalServiceError("invalid_input", "Body JSON harus berupa objek.");
  }
  return parsed as Record<string, unknown>;
}

function statusForServiceError(code: string): number {
  if (code === "not_found") return 404;
  if (code === "invalid_input") return 400;
  if (code === "snapshot_changed" || code === "invalid_transition" || code === "already_archived") {
    return 409;
  }
  return 422;
}

export function createUiServer(options: UiServerOptions): {
  server: Server;
  csrfToken: string;
  closeStreams: () => void;
} {
  const csrfToken = randomBytes(32).toString("hex");
  const intervalMs = Math.max(250, options.intervalMs ?? DEFAULT_UI_INTERVAL_MS);
  const collectSnapshot = options.collectSnapshot ?? collectUiSnapshot;
  const collectTask = options.collectTask ?? collectTaskDetail;
  const collectDocument = options.collectDocument ?? collectDocumentDetail;
  const collectEvents = options.collectEvents ?? collectUiEvents;
  const activeTimers = new Set<ReturnType<typeof setInterval>>();
  const activeStreams = new Set<ServerResponse>();

  const closeStreams = () => {
    for (const timer of activeTimers) clearInterval(timer);
    activeTimers.clear();
    for (const stream of activeStreams) {
      if (!stream.writableEnded) stream.end();
    }
    activeStreams.clear();
  };

  const handleGet = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/") {
      sendHtml(
        res,
        200,
        renderDashboardHtml({
          projectId: options.config.project_id,
          initialEpic: options.epic ?? null,
          intervalMs,
          csrfToken,
        }),
      );
      return;
    }

    if (pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        read_only: false,
        approvals_enabled: true,
        project_id: options.config.project_id,
      });
      return;
    }

    if (pathname === "/api/board") {
      const epic = url.searchParams.get("epic") ?? options.epic ?? undefined;
      const eventLimit = parsePositiveInt(url.searchParams.get("eventLimit"), 50, 1, 200);
      const includeArchived = url.searchParams.get("includeArchived") === "true";
      const snapshot: UiDashboardSnapshot = await collectSnapshot(options.root, options.config, {
        epic,
        eventLimit,
        includeArchived,
      });
      sendJson(res, 200, snapshot);
      return;
    }

    if (pathname === "/api/events") {
      const taskId = url.searchParams.get("taskId") ?? undefined;
      const actor = url.searchParams.get("actor") ?? undefined;
      const event = url.searchParams.get("event") ?? undefined;
      const limit = parsePositiveInt(url.searchParams.get("limit"), 50, 1, 200);
      const events: WatchEventRow[] = await collectEvents(options.root, options.config, {
        taskId,
        actor,
        event,
        limit,
      });
      sendJson(res, 200, { read_only: false, events });
      return;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1] ?? "");
      const eventLimit = parsePositiveInt(url.searchParams.get("eventLimit"), 50, 1, 200);
      const detail: UiTaskDetail | null = await collectTask(
        options.root,
        options.config,
        taskId,
        eventLimit,
      );
      if (!detail) {
        sendJson(res, 404, { error: "not_found", message: `Task ${taskId} not found.` });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }

    const docMatch = pathname.match(/^\/api\/documents\/([^/]+)$/);
    if (docMatch) {
      const slug = decodeURIComponent(docMatch[1] ?? "");
      const doc: UiDocumentDetail | null = await collectDocument(
        options.root,
        options.config,
        slug,
      );
      if (!doc) {
        sendJson(res, 404, { error: "not_found", message: `Document ${slug} not found.` });
        return;
      }
      sendJson(res, 200, doc);
      return;
    }

    if (pathname === "/api/stream") {
      const epic = url.searchParams.get("epic") ?? options.epic ?? undefined;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      });
      activeStreams.add(res);

      let lastPayload = "";
      let closed = false;
      const push = async () => {
        if (closed || res.writableEnded) return;
        try {
          const snapshot = await collectSnapshot(options.root, options.config, {
            epic,
            eventLimit: 50,
          });
          if (closed || res.writableEnded) return;
          const payload = JSON.stringify(snapshot);
          // Compare without generated_at so idle ticks only send lightweight keepalive comments.
          const comparable = JSON.stringify({ ...snapshot, generated_at: "" });
          if (comparable !== lastPayload) {
            lastPayload = comparable;
            res.write(`event: snapshot\ndata: ${payload}\n\n`);
          } else {
            res.write(": keepalive\n\n");
          }
        } catch {
          if (!closed && !res.writableEnded) {
            res.write(": error\n\n");
          }
        }
      };

      await push();
      const timer = setInterval(() => {
        void push();
      }, intervalMs);
      activeTimers.add(timer);

      req.on("close", () => {
        closed = true;
        clearInterval(timer);
        activeTimers.delete(timer);
        activeStreams.delete(res);
      });
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "not_found", message: `Unknown endpoint: ${pathname}` });
      return;
    }

    res.writeHead(404, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
    });
    res.end("Not Found");
  };

  const handlePost = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const decisionMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(approve|revise)$/);
    if (!decisionMatch) {
      sendJson(
        res,
        405,
        {
          error: "method_not_allowed",
          message:
            "Method POST only supported on /api/tasks/:id/approve and /api/tasks/:id/revise.",
        },
        { Allow: "GET" },
      );
      return;
    }

    if (!isAllowedOrigin(req) || !tokensEqual(csrfToken, req.headers["x-catenext-token"])) {
      sendJson(res, 403, {
        error: {
          code: "permission_denied",
          message: "Token sesi UI tidak valid atau origin ditolak.",
        },
      });
      return;
    }

    const taskId = decodeURIComponent(decisionMatch[1] ?? "");
    const decision = decisionMatch[2] as "approve" | "revise";
    if (!IdSchema.safeParse(taskId).success) {
      sendJson(res, 400, {
        error: { code: "invalid_input", message: "task_id harus berupa UUID task yang valid." },
      });
      return;
    }

    try {
      const body = await readJsonBody(req);
      const ifSnapshot = typeof body.if_snapshot === "string" ? body.if_snapshot : undefined;
      if (!ifSnapshot || !ApprovalSnapshotSchema.safeParse(ifSnapshot).success) {
        sendJson(res, 400, {
          error: {
            code: "invalid_input",
            message: "if_snapshot wajib berupa 64 karakter hex huruf kecil.",
          },
        });
        return;
      }

      const service = new LocalService(options.root, options.config, "human");
      const detail = await collectTask(options.root, options.config, taskId, 1);
      if (!detail) {
        sendJson(res, 404, {
          error: { code: "not_found", message: `Task ${taskId} tidak ditemukan.` },
        });
        return;
      }

      const explicitAction =
        body.action === "approve_plan" || body.action === "approve" ? body.action : undefined;
      const action: ApprovalAction =
        explicitAction ?? (detail.task.status === "DRAFT" ? "approve_plan" : "approve");
      const feedback = typeof body.feedback === "string" ? body.feedback : undefined;

      const outcome = await service.applyHumanDecision({
        taskId,
        action,
        ifSnapshot,
        decision,
        feedback,
      });
      sendJson(res, 200, { ok: true, outcome });
    } catch (err) {
      if (err instanceof LocalServiceError) {
        sendJson(res, statusForServiceError(err.code), {
          error: { code: err.code, message: err.message },
        });
        return;
      }
      throw err;
    }
  };

  const server = createServer((req, res) => {
    const onErr = (err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: "internal_error",
          message: err instanceof Error ? err.message : "Internal server error",
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    };

    if (req.method === "POST") {
      void handlePost(req, res).catch(onErr);
      return;
    }

    if (req.method !== "GET") {
      sendJson(
        res,
        405,
        {
          error: "method_not_allowed",
          message: "Only GET (and POST on /api/tasks/:id/approve|revise) are allowed.",
        },
        { Allow: "GET" },
      );
      return;
    }

    void handleGet(req, res).catch(onErr);
  });

  return { server, csrfToken, closeStreams };
}

export async function startUiServer(options: UiServerOptions): Promise<RunningUiServer> {
  const host = options.host ?? DEFAULT_UI_HOST;
  if (!isLoopbackHost(host)) {
    throw new Error(
      `Host '${host}' ditolak: catenext ui hanya boleh bind ke loopback (127.0.0.1 / localhost / ::1).`,
    );
  }
  const port = options.port ?? DEFAULT_UI_PORT;
  const { server, csrfToken, closeStreams } = createUiServer(options);

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${formattedHost}:${actualPort}`;

  const close = async () => {
    closeStreams();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  };

  return { server, host, port: actualPort, url, csrfToken, close };
}

export type UiRunOptions = UiServerOptions & {
  open?: boolean;
  signal?: AbortSignal;
  write?: (text: string) => void;
};

/** Start the local web dashboard and block until AbortSignal or SIGINT/SIGTERM. */
export async function runUi(options: UiRunOptions): Promise<void> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const running = await startUiServer(options);
  write(`Catenext UI: ${running.url}\n`);
  write(
    "Approve/Revise tersedia di dashboard (terverifikasi snapshot) maupun lewat chat (1/2/3) & CLI. Tekan Ctrl+C untuk berhenti.\n",
  );

  if (options.open) {
    openBrowserUrl(running.url);
  }

  await new Promise<void>((resolveStop) => {
    let done = false;
    const stop = () => {
      if (done) return;
      done = true;
      if (options.signal) options.signal.removeEventListener("abort", stop);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolveStop();
    };
    if (options.signal?.aborted) {
      stop();
      return;
    }
    if (options.signal) options.signal.addEventListener("abort", stop, { once: true });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });

  await running.close();
}
