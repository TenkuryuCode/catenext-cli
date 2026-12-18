import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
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
  type WorkStyle,
  WorkStyleSchema,
} from "@catenext/shared";
import { createTwoFilesPatch } from "diff";
import {
  type Document,
  isMap,
  isScalar,
  parse,
  parseDocument,
  stringify,
  type YAMLMap,
} from "yaml";
import { type ApprovalAction, ApprovalSnapshotSchema } from "../core/approval-policy.js";
import { CONFIG_PATH, configuredPlatforms, stateFilePath } from "../core/config.js";
import { WORKFLOW_PRESET_MAP, WORKFLOW_PRESETS } from "../init/interview-setup.js";
import { listMcpToolCatalogSummary } from "../mcp/catalog.js";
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
export const DEFAULT_UI_MAX_SSE_CLIENTS = 16;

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
  maxSseClients?: number;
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

const DEFAULT_CSP =
  "default-src 'none'; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";

function buildHtmlCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Content-Security-Policy": DEFAULT_CSP,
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

function sendHtml(res: ServerResponse, status: number, html: string, cspNonce?: string) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...(cspNonce ? { "Content-Security-Policy": buildHtmlCsp(cspNonce) } : {}),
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
  if (typeof actual !== "string") return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

function getBoundPort(server: Server, fallbackPort?: number): number | null {
  const addr = server.address();
  if (addr && typeof addr === "object" && typeof addr.port === "number" && addr.port > 0) {
    return addr.port;
  }
  if (typeof fallbackPort === "number" && fallbackPort > 0) {
    return fallbackPort;
  }
  return null;
}

export function isAllowedHost(req: IncomingMessage, boundPort: number | null): boolean {
  const host = req.headers.host;
  if (typeof host !== "string" || boundPort === null) {
    return false;
  }
  const trimmed = host.trim();
  if (!trimmed || /[\s/@?#\\]/.test(trimmed)) {
    return false;
  }
  let hostname: string;
  let portStr: string | null = null;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) return false;
    hostname = trimmed.slice(0, end + 1);
    const rest = trimmed.slice(end + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) return false;
      portStr = rest.slice(1);
    }
  } else {
    const colon = trimmed.indexOf(":");
    if (colon !== -1) {
      if (trimmed.indexOf(":", colon + 1) !== -1) return false;
      hostname = trimmed.slice(0, colon);
      portStr = trimmed.slice(colon + 1);
    } else {
      hostname = trimmed;
    }
  }
  if (!hostname || !isLoopbackHost(hostname)) return false;
  if (portStr === null) return boundPort === 80;
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  return Number(portStr) === boundPort;
}

export function isAllowedOrigin(req: IncomingMessage, boundPort: number | null): boolean {
  const origin = req.headers.origin;
  const secFetchSite = req.headers["sec-fetch-site"];
  if (typeof secFetchSite === "string" && secFetchSite !== "same-origin") {
    return false;
  }
  if (!origin) {
    return secFetchSite === "same-origin";
  }
  if (boundPort === null) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:") return false;
    if (!isLoopbackHost(parsed.hostname)) return false;
    const originPort = parsed.port ? Number(parsed.port) : 80;
    return originPort === boundPort;
  } catch {
    return false;
  }
}

function safeDecodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(
    dir,
    `.config.yaml.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`,
  );
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, filePath);
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    throw err;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function syncYamlMap(doc: Document, map: YAMLMap, nextObj: Record<string, unknown>): void {
  const nextKeys = new Set(
    Object.entries(nextObj)
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k),
  );

  for (const item of [...map.items]) {
    const keyName = isScalar(item.key) ? String(item.key.value) : String(item.key);
    if (!nextKeys.has(keyName)) {
      map.delete(keyName);
    }
  }

  for (const [k, v] of Object.entries(nextObj)) {
    if (v === undefined) continue;
    const existingVal = map.get(k, true);
    if (isPlainObject(v) && isMap(existingVal)) {
      syncYamlMap(doc, existingVal, v);
      continue;
    }
    if (
      isScalar(existingVal) &&
      (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null)
    ) {
      existingVal.value = v;
      continue;
    }
    const created = doc.createNode(v);
    if (existingVal && typeof existingVal === "object") {
      const existingNode = existingVal as {
        comment?: string | null;
        commentBefore?: string | null;
      };
      if (existingNode.comment && !created.comment) {
        created.comment = existingNode.comment;
      }
      if (existingNode.commentBefore && !created.commentBefore) {
        created.commentBefore = existingNode.commentBefore;
      }
    }
    map.set(k, created);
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
    } else if (path === "work_style" || path === "project_context.work_style") {
      hint =
        "Gaya kerja (work_style) tidak dikenal. Pilih salah satu: lean (ringkas), balanced (seimbang), atau thorough (mendalam).";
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
    work_style: {
      value: (config.project_context?.work_style ?? null) as WorkStyle | null,
      available: Boolean(config.project_context),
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
    tool_catalog: listMcpToolCatalogSummary(),
    presets: WORKFLOW_PRESETS.map((id) => {
      const p = WORKFLOW_PRESET_MAP[id];
      return {
        id: p.id,
        label: p.label,
        description: p.description,
        recommended: p.recommended,
        mcp: p.mcp,
        approval: p.approval,
        persona_seed: p.persona_seed,
        work_style: p.work_style,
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

const ALLOWED_SETTINGS_KEYS = new Set(["mcp", "isolation", "approval", "work_style"]);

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
          hint: "Tab Pengaturan hanya mengizinkan perubahan pada bagian mcp, isolation, approval, dan work_style.",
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

  let nextWorkStyle: WorkStyle | undefined;
  let prevWorkStyle: unknown;
  if (
    Object.hasOwn(patch, "work_style") &&
    patch.work_style !== undefined &&
    patch.work_style !== null &&
    patch.work_style !== ""
  ) {
    const parsedWorkStyle = WorkStyleSchema.safeParse(patch.work_style);
    if (!parsedWorkStyle.success) {
      return {
        ok: false,
        valid: false,
        errors: formatConfigValidationHints([
          {
            path: ["project_context", "work_style"],
            message: parsedWorkStyle.error.issues[0]?.message ?? "Invalid work_style",
          },
        ]),
        warnings: [],
      };
    }
    const existingCtx = currentRaw.project_context;
    if (!existingCtx || typeof existingCtx !== "object" || Array.isArray(existingCtx)) {
      return {
        ok: false,
        valid: false,
        errors: [
          {
            path: "project_context.work_style",
            message: "project_context belum tersedia di .catenext/config.yaml",
            hint: "Bagian project_context belum ada di .catenext/config.yaml. Jalankan `catenext init --reconfigure` terlebih dahulu agar work_style dapat diubah dengan aman.",
          },
        ],
        warnings: [],
      };
    }
    prevWorkStyle = (existingCtx as Record<string, unknown>).work_style;
    nextWorkStyle = parsedWorkStyle.data;
    candidate.project_context = {
      ...(existingCtx as Record<string, unknown>),
      work_style: nextWorkStyle,
    };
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
    } else if (isPlainObject(val)) {
      const existing = doc.get(key, true);
      if (isMap(existing)) {
        syncYamlMap(doc, existing, val);
      } else {
        doc.set(key, doc.createNode(val));
      }
    } else {
      doc.set(key, doc.createNode(val));
    }
  }
  if (nextWorkStyle !== undefined) {
    const existingWs = doc.getIn(["project_context", "work_style"], true);
    if (isScalar(existingWs)) {
      existingWs.value = nextWorkStyle;
    } else {
      doc.setIn(["project_context", "work_style"], nextWorkStyle);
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

  const warnings = computeSemanticWarnings(recheck.data);
  if (nextWorkStyle !== undefined && prevWorkStyle !== nextWorkStyle) {
    warnings.push(
      "Perubahan project_context.work_style akan berlaku penuh pada instruksi agent (AGENTS.md / stubs) setelah menjalankan `catenext sync`.",
    );
  }

  return {
    ok: true,
    valid: true,
    changed,
    preview_yaml: afterYaml,
    diff,
    warnings,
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
  const maxSseClients = Math.max(
    1,
    Math.floor(options.maxSseClients ?? DEFAULT_UI_MAX_SSE_CLIENTS),
  );
  const collectSnapshot = options.collectSnapshot ?? collectUiSnapshot;
  const collectTask = options.collectTask ?? collectTaskDetail;
  const collectDocument = options.collectDocument ?? collectDocumentDetail;
  const collectEvents = options.collectEvents ?? collectUiEvents;

  interface SseChannel {
    epic: string | undefined;
    clients: Set<ServerResponse>;
    timer: ReturnType<typeof setInterval> | null;
    inFlight: boolean;
    lastComparable: string;
    lastFrame: string | null;
  }

  const sseChannels = new Map<string, SseChannel>();
  const activeStreams = new Set<ServerResponse>();

  const removeSseClient = (channelKey: string, channel: SseChannel, client: ServerResponse) => {
    activeStreams.delete(client);
    channel.clients.delete(client);
    if (channel.clients.size === 0) {
      if (channel.timer) {
        clearInterval(channel.timer);
        channel.timer = null;
      }
      sseChannels.delete(channelKey);
    }
  };

  const broadcastToChannel = (channelKey: string, channel: SseChannel, chunk: string) => {
    for (const client of [...channel.clients]) {
      if (client.writableEnded || client.destroyed) {
        removeSseClient(channelKey, channel, client);
        continue;
      }
      try {
        client.write(chunk);
      } catch {
        removeSseClient(channelKey, channel, client);
      }
    }
  };

  const pollChannel = async (channelKey: string, channel: SseChannel): Promise<void> => {
    if (channel.inFlight || channel.clients.size === 0) return;
    channel.inFlight = true;
    try {
      const snapshot = await collectSnapshot(options.root, currentConfig, {
        epic: channel.epic,
        eventLimit: 50,
      });
      if (channel.clients.size === 0) return;
      // Compare without generated_at so idle ticks only send lightweight keepalive comments.
      const comparable = JSON.stringify({ ...snapshot, generated_at: "" });
      if (comparable !== channel.lastComparable || channel.lastFrame === null) {
        channel.lastComparable = comparable;
        const payload = JSON.stringify(snapshot);
        channel.lastFrame = `event: snapshot\ndata: ${payload}\n\n`;
        broadcastToChannel(channelKey, channel, channel.lastFrame);
      } else {
        broadcastToChannel(channelKey, channel, ": keepalive\n\n");
      }
    } catch {
      broadcastToChannel(channelKey, channel, ": error\n\n");
    } finally {
      channel.inFlight = false;
    }
  };

  const closeStreams = () => {
    for (const channel of sseChannels.values()) {
      if (channel.timer) {
        clearInterval(channel.timer);
        channel.timer = null;
      }
      channel.clients.clear();
    }
    sseChannels.clear();
    for (const stream of activeStreams) {
      if (!stream.writableEnded) stream.end();
    }
    activeStreams.clear();
  };

  const handleGet = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/") {
      const cspNonce = randomBytes(16).toString("base64");
      sendHtml(
        res,
        200,
        renderDashboardHtml({
          projectId: currentConfig.project_id,
          initialEpic: options.epic ?? null,
          intervalMs,
          csrfToken,
          cspNonce,
        }),
        cspNonce,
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
      const events: WatchEventRow[] = await collectEvents(options.root, currentConfig, {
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
      const taskId = safeDecodePathSegment(taskMatch[1] ?? "");
      if (taskId === null) {
        sendJson(res, 400, { error: "invalid_input", message: "Malformed task ID in URL." });
        return;
      }
      const eventLimit = parsePositiveInt(url.searchParams.get("eventLimit"), 50, 1, 200);
      const detail: UiTaskDetail | null = await collectTask(
        options.root,
        currentConfig,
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
      const slug = safeDecodePathSegment(docMatch[1] ?? "");
      if (slug === null) {
        sendJson(res, 400, { error: "invalid_input", message: "Malformed document slug in URL." });
        return;
      }
      const doc: UiDocumentDetail | null = await collectDocument(options.root, currentConfig, slug);
      if (!doc) {
        sendJson(res, 404, { error: "not_found", message: `Document ${slug} not found.` });
        return;
      }
      sendJson(res, 200, doc);
      return;
    }

    if (pathname === "/api/stream") {
      if (activeStreams.size >= maxSseClients) {
        sendJson(
          res,
          503,
          {
            error: "service_unavailable",
            message: `Too many concurrent SSE clients (max ${maxSseClients}).`,
          },
          { "Retry-After": "5" },
        );
        return;
      }

      const epic = url.searchParams.get("epic") ?? options.epic ?? undefined;
      const channelKey = epic ?? "";
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      });
      activeStreams.add(res);

      let channel = sseChannels.get(channelKey);
      if (!channel) {
        channel = {
          epic,
          clients: new Set(),
          timer: null,
          inFlight: false,
          lastComparable: "",
          lastFrame: null,
        };
        sseChannels.set(channelKey, channel);
      }
      channel.clients.add(res);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        removeSseClient(channelKey, channel, res);
      };
      req.on("close", cleanup);
      res.on("close", cleanup);

      if (channel.lastFrame !== null) {
        if (!res.writableEnded && !res.destroyed) {
          res.write(channel.lastFrame);
        }
      } else {
        await pollChannel(channelKey, channel);
      }

      if (channel.clients.size > 0 && channel.timer === null) {
        channel.timer = setInterval(() => {
          void pollChannel(channelKey, channel);
        }, intervalMs);
      }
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
      if (
        !isAllowedOrigin(req, getBoundPort(server, options.port)) ||
        !tokensEqual(csrfToken, req.headers["x-catenext-token"])
      ) {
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
          await writeFileAtomically(configPath, preview.preview_yaml);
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

    if (
      !isAllowedOrigin(req, getBoundPort(server, options.port)) ||
      !tokensEqual(csrfToken, req.headers["x-catenext-token"])
    ) {
      sendJson(res, 403, {
        error: {
          code: "permission_denied",
          message: "Token sesi UI tidak valid atau origin ditolak.",
        },
      });
      return;
    }

    const taskId = safeDecodePathSegment(decisionMatch[1] ?? "");
    if (taskId === null) {
      sendJson(res, 400, {
        error: { code: "invalid_input", message: "Malformed task ID in URL." },
      });
      return;
    }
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

      const service = new LocalService(options.root, currentConfig, "human");
      const detail = await collectTask(options.root, currentConfig, taskId, 1);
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
    const onErr = (_err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: "internal_error",
          message: "Internal server error",
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    };

    if (!isAllowedHost(req, getBoundPort(server, options.port))) {
      sendJson(res, 403, {
        error: "forbidden",
        message: "Invalid or disallowed Host header.",
      });
      return;
    }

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
