import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import {
  type CatenextConfig,
  CatenextConfigSchema,
  CONFIG_SCHEMA_VERSION,
  checkConfigCompatibility,
  DEFAULT_ISOLATION_MAX_WORKTREES,
  IdSchema,
  MCP_MODULE_NAMES,
  type McpModuleName,
  resolveInplaceEpicBranch,
  resolveIsolationMode,
  resolveMaxParallel,
  resolveMcpCompactMode,
  resolveMcpProfile,
  resolveMcpRootStrategy,
} from "@catenext/shared";
import { createTwoFilesPatch } from "diff";
import { parse, parseDocument, stringify } from "yaml";
import { type ApprovalAction, ApprovalSnapshotSchema } from "../core/approval-policy.js";
import { CONFIG_PATH, configuredPlatforms, stateFilePath } from "../core/config.js";
import { WORKFLOW_PRESET_MAP, WORKFLOW_PRESETS } from "../init/interview-setup.js";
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

export type ConfigValidationHint = {
  path: string;
  message: string;
  hint: string;
};

type ValidationIssueLike = {
  path: ReadonlyArray<PropertyKey>;
  message: string;
  code?: string;
};

/** Translate Zod schema validation issues into actionable plain-language hints. */
export function formatConfigValidationHints(
  issues: readonly ValidationIssueLike[],
): ConfigValidationHint[] {
  return issues.map((issue) => {
    const path = issue.path.map((p) => String(p)).join(".") || "(root)";
    let hint: string;
    if (path === "mcp.profile") {
      hint =
        "Profil MCP tidak dikenal. Pilih salah satu: minimal, standard, full, atau code-intel.";
    } else if (path === "mcp.root_strategy") {
      hint = "Strategi root MCP tidak dikenal. Pilih salah satu: auto, client_roots, atau fixed.";
    } else if (path === "mcp.compact") {
      hint = "Mode compact MCP tidak dikenal. Pilih salah satu: auto, always, atau off.";
    } else if (path.startsWith("mcp.include_tools") || path.startsWith("mcp.exclude_tools")) {
      hint =
        "Nama tool MCP harus huruf kecil snake_case (contoh: session_brief, graph_impact) dan maksimal 64 item.";
    } else if (path.startsWith("mcp.modules")) {
      hint = `Toggle modul MCP (${MCP_MODULE_NAMES.join(", ")}) harus bernilai true atau false.`;
    } else if (path === "isolation.mode") {
      hint =
        "Mode isolasi tidak dikenal. Pilih: inplace (langsung di checkout), epic (1 worktree/epic), atau task (worktree per task).";
    } else if (path === "isolation.max_parallel") {
      hint = "isolation.max_parallel harus bilangan bulat antara 1 sampai 8.";
    } else if (path === "isolation.max_worktrees") {
      hint = "isolation.max_worktrees harus bilangan bulat antara 1 sampai 32.";
    } else if (path === "isolation.epic_branch") {
      hint = "isolation.epic_branch harus bernilai true atau false.";
    } else if (path === "approval.mode") {
      hint = "Mode approval tidak dikenal. Pilih: terminal (default aman) atau chat.";
    } else if (issue.code === "unrecognized_keys") {
      hint = `Terdapat key tidak dikenal pada ${path}. Hapus field yang tidak didukung oleh skema .catenext/config.yaml.`;
    } else {
      hint = `Periksa nilai pada ${path}: ${issue.message}. Pastikan sesuai skema .catenext/config.yaml.`;
    }
    return { path, message: issue.message, hint };
  });
}

function buildEffectiveSettings(config: CatenextConfig) {
  const modules: Record<McpModuleName, boolean> = {
    graph: config.mcp?.modules?.graph ?? true,
    docs: config.mcp?.modules?.docs ?? true,
    review: config.mcp?.modules?.review ?? true,
    worktree: config.mcp?.modules?.worktree ?? true,
    personas: config.mcp?.modules?.personas ?? true,
    skills: config.mcp?.modules?.skills ?? true,
  };
  return {
    mcp: {
      profile: resolveMcpProfile(config),
      root_strategy: resolveMcpRootStrategy(config),
      compact: resolveMcpCompactMode(config),
      modules,
      include_tools: [...(config.mcp?.include_tools ?? [])],
      exclude_tools: [...(config.mcp?.exclude_tools ?? [])],
    },
    isolation: {
      mode: resolveIsolationMode(config),
      max_worktrees: config.isolation?.max_worktrees ?? DEFAULT_ISOLATION_MAX_WORKTREES,
      max_parallel: resolveMaxParallel(config),
      epic_branch: resolveInplaceEpicBranch(config),
    },
    approval: {
      mode: config.approval?.mode ?? ("terminal" as const),
    },
  };
}

function computeSemanticWarnings(config: CatenextConfig): string[] {
  const warnings: string[] = [];
  const include = new Set(config.mcp?.include_tools ?? []);
  const overlap = (config.mcp?.exclude_tools ?? []).filter((t) => include.has(t));
  if (overlap.length > 0) {
    warnings.push(
      `Tool berikut tercantum di include_tools sekaligus exclude_tools (${overlap.join(", ")}); exclude_tools akan diprioritaskan.`,
    );
  }
  if (resolveIsolationMode(config) === "inplace" && resolveMaxParallel(config) > 2) {
    warnings.push(
      "isolation.mode=inplace dengan max_parallel > 2 meningkatkan risiko konflik file; pastikan scope_files tiap task tidak tumpang tindih.",
    );
  }
  if (config.approval?.mode === "chat") {
    warnings.push(
      "Mode approval=chat mengaktifkan request_approval di chat yang mendukung, namun keputusan tetap wajib konfirmasi eksplisit manusia (bukan otomatis).",
    );
  }
  return warnings;
}

export async function collectSettingsAndHealth(root: string, fallbackConfig: CatenextConfig) {
  const configPath = join(root, CONFIG_PATH);
  const configExists = existsSync(configPath);
  let activeConfig = fallbackConfig;
  let configValid = true;
  let configErrors: ConfigValidationHint[] = [];

  if (configExists) {
    try {
      const rawText = await readFile(configPath, "utf8");
      const rawObj = parse(rawText);
      const parsed = CatenextConfigSchema.safeParse(rawObj);
      if (parsed.success) {
        activeConfig = parsed.data;
      } else {
        configValid = false;
        configErrors = formatConfigValidationHints(parsed.error.issues);
      }
    } catch (err) {
      configValid = false;
      configErrors = [
        {
          path: "(yaml)",
          message: err instanceof Error ? err.message : "YAML tidak valid",
          hint: "Sintaks .catenext/config.yaml rusak. Periksa indentasi YAML atau jalankan `catenext doctor`.",
        },
      ];
    }
  }

  const schemaCompat = checkConfigCompatibility(activeConfig.schema_version);
  const dbPath = stateFilePath(root, activeConfig);
  const stateDbExists = existsSync(dbPath);
  const platforms = configuredPlatforms(activeConfig);
  const effective = buildEffectiveSettings(activeConfig);
  const hints: string[] = [];

  if (!configExists) {
    hints.push(
      "File .catenext/config.yaml belum ditemukan di repo ini. Jalankan `catenext start --yes` atau simpan pengaturan di tab ini.",
    );
  }
  if (!configValid) {
    for (const err of configErrors) hints.push(err.hint);
  }
  if (!schemaCompat.ok) {
    hints.push(schemaCompat.message);
  }
  if (!stateDbExists) {
    hints.push(
      "Database state SQLite belum terbentuk. Jalankan `catenext start --yes` atau `catenext index` untuk membuat state lokal.",
    );
  }
  for (const w of computeSemanticWarnings(activeConfig)) {
    hints.push(w);
  }

  const status: "ok" | "warn" | "error" =
    !configValid || (schemaCompat.ok === false && schemaCompat.reason === "too_new")
      ? "error"
      : hints.length > 0
        ? "warn"
        : "ok";

  return {
    ok: true as const,
    config_path: ".catenext/config.yaml",
    settings: effective,
    presets: WORKFLOW_PRESETS.map((id) => {
      const p = WORKFLOW_PRESET_MAP[id];
      return {
        id: p.id,
        label: p.label,
        description: p.description,
        recommended: p.recommended,
        mcp: p.mcp,
        isolation: p.isolation,
        approval: p.approval,
        persona_seed: p.persona_seed,
      };
    }),
    health: {
      status,
      config_exists: configExists,
      config_valid: configValid,
      config_errors: configErrors,
      schema_version: activeConfig.schema_version,
      supported_schema_version: CONFIG_SCHEMA_VERSION,
      schema_compatible: schemaCompat.ok,
      state_db_exists: stateDbExists,
      platforms,
      hints,
    },
  };
}

const ALLOWED_SETTINGS_KEYS = new Set(["mcp", "isolation", "approval"]);

export type SettingsPreviewResult =
  | {
      ok: true;
      valid: true;
      changed: boolean;
      preview_yaml: string;
      diff: string;
      warnings: string[];
      config: CatenextConfig;
      settings: ReturnType<typeof buildEffectiveSettings>;
    }
  | {
      ok: false;
      valid: false;
      errors: ConfigValidationHint[];
      warnings: string[];
    };

/** Validate and preview `.catenext/config.yaml` updates via `CatenextConfigSchema` without writing. */
export async function previewSettingsUpdate(
  root: string,
  fallbackConfig: CatenextConfig,
  patch: Record<string, unknown>,
): Promise<SettingsPreviewResult> {
  const disallowed = Object.keys(patch).filter((k) => !ALLOWED_SETTINGS_KEYS.has(k));
  if (disallowed.length > 0) {
    return {
      ok: false,
      valid: false,
      errors: [
        {
          path: disallowed.join(", "),
          message: `Unsupported top-level settings key(s): ${disallowed.join(", ")}`,
          hint: "Tab Pengaturan hanya mengizinkan perubahan pada bagian mcp, isolation, dan approval.",
        },
      ],
      warnings: [],
    };
  }

  const configPath = join(root, CONFIG_PATH);
  let beforeYaml: string;
  let currentRaw: Record<string, unknown>;
  if (existsSync(configPath)) {
    beforeYaml = await readFile(configPath, "utf8");
    try {
      const parsedYaml = parse(beforeYaml);
      if (!parsedYaml || typeof parsedYaml !== "object" || Array.isArray(parsedYaml)) {
        return {
          ok: false,
          valid: false,
          errors: [
            {
              path: "(yaml)",
              message: "Root config bukan objek YAML",
              hint: "Isi .catenext/config.yaml harus berupa mapping YAML. Perbaiki file atau jalankan `catenext init`.",
            },
          ],
          warnings: [],
        };
      }
      currentRaw = parsedYaml as Record<string, unknown>;
    } catch (err) {
      return {
        ok: false,
        valid: false,
        errors: [
          {
            path: "(yaml)",
            message: err instanceof Error ? err.message : "YAML tidak valid",
            hint: "Sintaks .catenext/config.yaml saat ini tidak valid. Perbaiki indentasi YAML terlebih dahulu.",
          },
        ],
        warnings: [],
      };
    }
  } else {
    beforeYaml = stringify(fallbackConfig);
    currentRaw = { ...fallbackConfig };
  }

  const candidate: Record<string, unknown> = { ...currentRaw };
  if (Object.hasOwn(patch, "mcp")) {
    candidate.mcp = patch.mcp;
  }
  if (Object.hasOwn(patch, "isolation")) {
    candidate.isolation = patch.isolation;
  }
  if (Object.hasOwn(patch, "approval")) {
    candidate.approval = patch.approval;
  }

  const validated = CatenextConfigSchema.safeParse(candidate);
  if (!validated.success) {
    return {
      ok: false,
      valid: false,
      errors: formatConfigValidationHints(validated.error.issues),
      warnings: [],
    };
  }

  const doc = parseDocument(beforeYaml);
  for (const key of ["mcp", "isolation", "approval"] as const) {
    if (!Object.hasOwn(patch, key)) continue;
    const val = patch[key];
    if (val === undefined) {
      doc.delete(key);
    } else {
      doc.set(key, doc.createNode(val));
    }
  }
  const rendered = doc.toString();
  const afterYaml = beforeYaml.includes("\r\n") ? rendered.replace(/\n/g, "\r\n") : rendered;

  // Double-check serialized YAML still parses cleanly against CatenextConfigSchema.
  const recheck = CatenextConfigSchema.safeParse(parse(afterYaml));
  if (!recheck.success) {
    return {
      ok: false,
      valid: false,
      errors: formatConfigValidationHints(recheck.error.issues),
      warnings: [],
    };
  }

  const changed = afterYaml !== beforeYaml;
  const diff = changed
    ? createTwoFilesPatch(
        ".catenext/config.yaml (sebelum)",
        ".catenext/config.yaml (sesudah)",
        beforeYaml,
        afterYaml,
        "",
        "",
        { context: 3 },
      )
    : "(Tidak ada perubahan pada .catenext/config.yaml)";

  return {
    ok: true,
    valid: true,
    changed,
    preview_yaml: afterYaml,
    diff,
    warnings: computeSemanticWarnings(recheck.data),
    config: recheck.data,
    settings: buildEffectiveSettings(recheck.data),
  };
}

export function createUiServer(options: UiServerOptions): {
  server: Server;
  csrfToken: string;
  closeStreams: () => void;
} {
  const csrfToken = randomBytes(32).toString("hex");
  let currentConfig: CatenextConfig = options.config;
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
        project_id: currentConfig.project_id,
      });
      return;
    }

    if (pathname === "/api/settings") {
      const payload = await collectSettingsAndHealth(options.root, currentConfig);
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === "/api/board") {
      const epic = url.searchParams.get("epic") ?? options.epic ?? undefined;
      const eventLimit = parsePositiveInt(url.searchParams.get("eventLimit"), 50, 1, 200);
      const includeArchived = url.searchParams.get("includeArchived") === "true";
      const snapshot: UiDashboardSnapshot = await collectSnapshot(options.root, currentConfig, {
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

    if (url.pathname === "/api/settings/preview" || url.pathname === "/api/settings/save") {
      if (!isAllowedOrigin(req) || !tokensEqual(csrfToken, req.headers["x-catenext-token"])) {
        sendJson(res, 403, {
          error: {
            code: "permission_denied",
            message: "Token sesi UI tidak valid atau origin ditolak.",
          },
        });
        return;
      }

      try {
        const body = await readJsonBody(req);
        const preview = await previewSettingsUpdate(options.root, currentConfig, body);
        if (!preview.ok) {
          sendJson(res, 400, {
            ok: false,
            valid: false,
            error: {
              code: "invalid_config",
              message: preview.errors[0]?.hint ?? "Konfigurasi tidak valid.",
            },
            errors: preview.errors,
            warnings: preview.warnings,
          });
          return;
        }

        if (url.pathname === "/api/settings/preview") {
          sendJson(res, 200, {
            ok: true,
            valid: true,
            changed: preview.changed,
            preview_yaml: preview.preview_yaml,
            diff: preview.diff,
            warnings: preview.warnings,
            settings: preview.settings,
          });
          return;
        }

        const configPath = join(options.root, CONFIG_PATH);
        if (preview.changed || !existsSync(configPath)) {
          await mkdir(dirname(configPath), { recursive: true });
          await writeFile(configPath, preview.preview_yaml, "utf8");
        }
        currentConfig = preview.config;
        const refreshed = await collectSettingsAndHealth(options.root, currentConfig);
        sendJson(res, 200, {
          ...refreshed,
          saved: true,
          changed: preview.changed,
          diff: preview.diff,
          warnings: preview.warnings,
        });
        return;
      } catch (err) {
        if (err instanceof LocalServiceError) {
          sendJson(res, statusForServiceError(err.code), {
            error: { code: err.code, message: err.message },
          });
          return;
        }
        throw err;
      }
    }

    const decisionMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(approve|revise)$/);
    if (!decisionMatch) {
      sendJson(
        res,
        405,
        {
          error: "method_not_allowed",
          message:
            "Method POST only supported on /api/tasks/:id/approve, /api/tasks/:id/revise, /api/settings/preview, and /api/settings/save.",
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
