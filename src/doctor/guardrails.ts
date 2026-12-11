import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { CatenextConfig } from "@catenext/shared";
import { CONFIG_PATH } from "../core/config.js";
import { toPosix } from "../core/paths.js";
import { isTestFilePath } from "../graph/summary-shared.js";
import { readBoundedUtf8File, type WalkedFile, walkWorkspaceFiles } from "../workspace/index.js";
import { type Finding, finding } from "./format.js";

export const DEFAULT_MAX_FILE_LINES = 400;
export const DEFAULT_MAX_CLASS_LINES = 200;
const MAX_REPORTED_ITEMS = 5;

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".php",
  ".dart",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".vue",
  ".svelte",
]);

const CONTROLLER_PATH_RES: readonly RegExp[] = [
  /(?:^|\/)(?:controllers?|handlers?|routes?)\//i,
  /(?:^|\/)[^/]*(?:controller|handler)\.[a-z]+$/i,
  /(?:^|\/)app\/api\/.*\/route\.[jt]sx?$/i,
  /(?:^|\/)server\/api\/.*\.[jt]s$/i,
  /(?:^|\/)src\/routes\/.*\+server\.[jt]s$/i,
];

const UI_PATH_RES: readonly RegExp[] = [
  /(?:^|\/)(?:components?|pages?|views?|screens?|widgets?)\//i,
  /\.(?:vue|svelte)$/i,
];

const DB_IMPORT_RE =
  /(?:from\s+["']|require\s*\(\s*["'])(?:pg|mysql2?|sqlite3|better-sqlite3|node:sqlite|@prisma\/client|drizzle-orm|typeorm|knex)(?:\/[^"']*)?["']/;

const CONTROLLER_DB_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: DB_IMPORT_RE, label: "direct DB client/ORM import" },
  {
    re: /\b(?:db|pool|client|conn|connection|sqlite|knex)\.(?:query|execute|prepare|exec|raw)\s*\(/i,
    label: "direct DB query/execute call",
  },
  {
    re: /\bprisma\.\w+\.(?:findMany|findFirst|findUnique|create|update|delete|upsert|count|aggregate|queryRaw|executeRaw)\s*\(/,
    label: "direct Prisma ORM call",
  },
  {
    re: /\bdb\.(?:select|insert|update|delete)\s*\(/,
    label: "direct Drizzle ORM query",
  },
  {
    re: /\b(?:getRepository|createQueryBuilder)\s*\(/,
    label: "direct TypeORM repository/queryBuilder call",
  },
  {
    re: /\bDB::(?:select|insert|update|delete|statement|table|raw)\s*\(/,
    label: "direct Laravel DB facade call",
  },
  {
    re: /\bsession\.(?:query|execute|add|commit)\s*\(/,
    label: "direct SQLAlchemy session call",
  },
  {
    re: /["'`]\s*(?:SELECT\s+.+?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i,
    label: "raw SQL statement",
  },
];

const BRACE_CLASS_RE =
  /^(?:export\s+(?:default\s+)?)?(?:abstract\s+|final\s+|readonly\s+)*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const PYTHON_CLASS_RE = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#)/;

export interface BoundaryViolation {
  file: string;
  line: number;
  reason: string;
}

export interface SizeViolation {
  kind: "file" | "class";
  file: string;
  line?: number;
  name?: string;
  lines: number;
  limit: number;
}

function isControllerOrRoute(rel: string): boolean {
  const posix = toPosix(rel);
  return CONTROLLER_PATH_RES.some((re) => re.test(posix));
}

function isUiPresentationFile(rel: string): boolean {
  const posix = toPosix(rel);
  if (/(?:^|\/)(?:api|server)\//i.test(posix)) return false;
  return UI_PATH_RES.some((re) => re.test(posix));
}

function summarizeList(items: readonly string[]): string {
  if (items.length <= MAX_REPORTED_ITEMS) return items.join("; ");
  const head = items.slice(0, MAX_REPORTED_ITEMS).join("; ");
  return `${head} (+${items.length - MAX_REPORTED_ITEMS} more)`;
}

async function listNonTestSourceFiles(
  root: string,
  walkFiles: typeof walkWorkspaceFiles = walkWorkspaceFiles,
): Promise<{ realRoot: string; files: WalkedFile[] }> {
  const { realRoot, files } = await walkFiles(root, { extensions: SOURCE_EXTENSIONS });
  return {
    realRoot,
    files: files.filter((file) => !isTestFilePath(file.rel)),
  };
}

function findBoundaryViolation(rel: string, lines: readonly string[]): BoundaryViolation | null {
  const controller = isControllerOrRoute(rel);
  const ui = !controller && isUiPresentationFile(rel);
  if (!controller && !ui) return null;

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    if (COMMENT_LINE_RE.test(lineText)) continue;

    if (controller) {
      const match = CONTROLLER_DB_PATTERNS.find(({ re }) => re.test(lineText));
      if (match) {
        return { file: rel, line: i + 1, reason: match.label };
      }
    } else if (ui && DB_IMPORT_RE.test(lineText)) {
      return {
        file: rel,
        line: i + 1,
        reason: "direct DB client/ORM import in UI layer",
      };
    }
  }
  return null;
}

function formatBoundaryFinding(violations: readonly BoundaryViolation[]): Finding {
  const id = "arch.boundaries";
  if (!violations.length) {
    return finding(
      id,
      "ok",
      "Architecture layer boundaries are clean (no direct DB/SQL/ORM calls in controller, route, or UI files).",
    );
  }

  const examples = summarizeList(violations.map((v) => `${v.file}:${v.line} (${v.reason})`));
  return finding(
    id,
    "warning",
    `Architecture boundary violation(s): ${examples}. Fix: move DB/SQL/ORM queries into a repository or service layer (e.g. src/repositories/ or src/services/) and call that service from the controller/route.`,
    violations[0]?.file,
  );
}

/**
 * Scan controller/route/handler and UI files for direct DB/SQL/ORM access that bypasses
 * repository or service boundaries.
 */
export async function checkArchitectureBoundaries(root: string): Promise<Finding> {
  const { realRoot, files } = await listNonTestSourceFiles(root);
  const violations: BoundaryViolation[] = [];

  for (const file of files) {
    const rel = toPosix(file.rel);
    if (!isControllerOrRoute(rel) && !isUiPresentationFile(rel)) continue;

    const content = await readBoundedUtf8File(file.full, realRoot);
    if (content === null) continue;

    const violation = findBoundaryViolation(rel, content.split(/\r?\n/));
    if (violation) violations.push(violation);
  }

  return formatBoundaryFinding(violations);
}

function countBraceDelta(line: string): number {
  let delta = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "{") delta += 1;
    else if (ch === "}") delta -= 1;
  }
  return delta;
}

function findOversizedClasses(
  rel: string,
  ext: string,
  lines: readonly string[],
  maxClassLines: number,
): SizeViolation[] {
  const out: SizeViolation[] = [];
  if (ext === ".py") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const match = PYTHON_CLASS_RE.exec(line);
      if (!match) continue;
      const baseIndent = (match[1] ?? "").length;
      const name = match[2] ?? "Anonymous";
      let end = i;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? "";
        if (!next.trim() || /^\s*#/.test(next)) continue;
        const indent = next.length - next.trimStart().length;
        if (indent <= baseIndent) break;
        end = j;
      }
      const span = end - i + 1;
      if (span > maxClassLines) {
        out.push({
          kind: "class",
          file: rel,
          line: i + 1,
          name,
          lines: span,
          limit: maxClassLines,
        });
      }
    }
    return out;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || COMMENT_LINE_RE.test(trimmed)) continue;
    const match = BRACE_CLASS_RE.exec(trimmed);
    if (!match) continue;
    const name = match[1] ?? "Anonymous";
    let depth = 0;
    let opened = false;
    let end = i;
    for (let j = i; j < lines.length; j++) {
      const curr = lines[j] ?? "";
      const delta = countBraceDelta(curr);
      if (curr.includes("{")) opened = true;
      depth += delta;
      end = j;
      if (opened && depth <= 0) break;
    }
    const span = end - i + 1;
    if (opened && span > maxClassLines) {
      out.push({ kind: "class", file: rel, line: i + 1, name, lines: span, limit: maxClassLines });
    }
  }
  return out;
}

function collectFileSizeViolations(
  rel: string,
  ext: string,
  lines: readonly string[],
  maxFileLines: number,
  maxClassLines: number,
  out: SizeViolation[],
): void {
  if (lines.length > maxFileLines) {
    out.push({ kind: "file", file: rel, lines: lines.length, limit: maxFileLines });
  }
  out.push(...findOversizedClasses(rel, ext, lines, maxClassLines));
}

function formatCodeSizeFinding(
  violations: readonly SizeViolation[],
  maxFileLines: number,
  maxClassLines: number,
): Finding {
  const id = "arch.size";
  if (!violations.length) {
    return finding(
      id,
      "ok",
      `Source files and classes are within maintainability limits (<=${maxFileLines} lines/file, <=${maxClassLines} lines/class).`,
    );
  }

  const examples = summarizeList(
    violations.map((v) =>
      v.kind === "class"
        ? `${v.file}:${v.line} (class ${v.name}, ${v.lines} lines > ${v.limit})`
        : `${v.file} (${v.lines} lines > ${v.limit})`,
    ),
  );
  return finding(
    id,
    "warning",
    `Oversized module(s) detected: ${examples}. Fix: split large files into focused modules (types/schemas, validation, service helpers, handlers) and break large classes into smaller single-responsibility classes or pure functions.`,
    violations[0]?.file,
  );
}

/**
 * Warn on oversized source files or classes with actionable split suggestions.
 */
export async function checkCodeSize(
  root: string,
  opts: { maxFileLines?: number; maxClassLines?: number } = {},
): Promise<Finding> {
  const maxFileLines = opts.maxFileLines ?? DEFAULT_MAX_FILE_LINES;
  const maxClassLines = opts.maxClassLines ?? DEFAULT_MAX_CLASS_LINES;
  const { realRoot, files } = await listNonTestSourceFiles(root);
  const violations: SizeViolation[] = [];

  for (const file of files) {
    const content = await readBoundedUtf8File(file.full, realRoot);
    if (content === null) continue;
    const rel = toPosix(file.rel);
    const lines = content.split(/\r?\n/);
    collectFileSizeViolations(rel, file.ext, lines, maxFileLines, maxClassLines, violations);
  }

  return formatCodeSizeFinding(violations, maxFileLines, maxClassLines);
}

export interface SourceGuardrailOptions {
  maxFileLines?: number;
  maxClassLines?: number;
  /** Optional injectable workspace walker (primarily for tests). */
  walkFiles?: typeof walkWorkspaceFiles;
  /** Optional injectable bounded UTF-8 file reader (primarily for tests). */
  readFile?: typeof readBoundedUtf8File;
}

/**
 * Run both `arch.boundaries` and `arch.size` in a single workspace file walk and
 * a single file content read per source file.
 */
export async function checkSourceGuardrails(
  root: string,
  opts: SourceGuardrailOptions = {},
): Promise<[Finding, Finding]> {
  const maxFileLines = opts.maxFileLines ?? DEFAULT_MAX_FILE_LINES;
  const maxClassLines = opts.maxClassLines ?? DEFAULT_MAX_CLASS_LINES;
  const walkFiles = opts.walkFiles ?? walkWorkspaceFiles;
  const readFile = opts.readFile ?? readBoundedUtf8File;

  const { realRoot, files } = await listNonTestSourceFiles(root, walkFiles);
  const boundaryViolations: BoundaryViolation[] = [];
  const sizeViolations: SizeViolation[] = [];

  for (const file of files) {
    const content = await readFile(file.full, realRoot);
    if (content === null) continue;

    const rel = toPosix(file.rel);
    const lines = content.split(/\r?\n/);

    const boundaryViolation = findBoundaryViolation(rel, lines);
    if (boundaryViolation) boundaryViolations.push(boundaryViolation);

    collectFileSizeViolations(rel, file.ext, lines, maxFileLines, maxClassLines, sizeViolations);
  }

  return [
    formatBoundaryFinding(boundaryViolations),
    formatCodeSizeFinding(sizeViolations, maxFileLines, maxClassLines),
  ];
}

function staticGlobPrefix(glob: string): string {
  const normalized = toPosix(glob.trim()).replace(/^\.\//, "");
  const wildcardIdx = normalized.search(/[*?[{]/);
  const prefix = wildcardIdx === -1 ? normalized : normalized.slice(0, wildcardIdx);
  return prefix.replace(/\/+$/, "");
}

/**
 * Periodic validation of `folder_map` entries for duplicate globs or stale paths that no longer
 * exist in the repository.
 */
export async function checkFolderMapOwnership(
  root: string,
  config: CatenextConfig,
): Promise<Finding> {
  const id = "config.ownership";
  const folderMap = config.project_context?.folder_map ?? [];
  if (!folderMap.length) {
    return finding(id, "ok", "No folder_map entries configured to audit.", CONFIG_PATH);
  }

  const seen = new Set<string>();
  const duplicates: string[] = [];
  const stale: string[] = [];

  for (const entry of folderMap) {
    const normalized = toPosix(entry.glob.trim()).replace(/^\.\//, "");
    if (seen.has(normalized)) {
      if (!duplicates.includes(normalized)) duplicates.push(normalized);
    } else {
      seen.add(normalized);
    }

    const prefix = staticGlobPrefix(normalized);
    if (!prefix) continue;
    const exists = await lstat(join(root, prefix)).then(
      () => true,
      () => false,
    );
    if (!exists) stale.push(normalized);
  }

  const issues: string[] = [];
  if (duplicates.length) {
    issues.push(`duplicate glob(s): ${summarizeList(duplicates)}`);
  }
  if (stale.length) {
    issues.push(`stale glob(s) matching no existing path: ${summarizeList(stale)}`);
  }

  if (!issues.length) {
    return finding(
      id,
      "ok",
      "folder_map paths are unique and match existing workspace paths.",
      CONFIG_PATH,
    );
  }

  return finding(
    id,
    "warning",
    `folder_map drift detected (${issues.join("; ")}). Fix: update or remove stale/duplicate entries in ${CONFIG_PATH} (project_context.folder_map) and run \`catenext sync\`.`,
    CONFIG_PATH,
  );
}
