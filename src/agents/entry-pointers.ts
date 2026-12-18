import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { PlatformId, ProjectContext } from "@catenext/shared";
import {
  BLOCK_END as AGENTS_BLOCK_END,
  BLOCK_START as AGENTS_BLOCK_START,
  AGENTS_MD,
} from "../init/agents-md.js";
import {
  appendSection,
  cutSection,
  eolOf,
  isMarkerLine,
  locateSection,
  scanLines,
  type TextLine,
  withEol,
} from "../init/marked-section.js";
import { type FileEdit, readRepoFile } from "../init/repo-files.js";
import { renderAntigravityEntryPointer } from "../platforms/antigravity/prompts.js";
import { PLATFORM_ADAPTERS, type PlatformEntryMeta } from "../platforms/index.js";

export const ENTRY_MARKER = "<!-- catenext:entry -->";
export const MASTER_MARKER = "<!-- catenext:master -->";

/** Root master-prompt file. Every new session should start here. */
export const MASTER_PROMPT_FILE = "CATENEXT.md";

/**
 * Thin platform stubs that only redirect to root CATENEXT.md
 * (Claude Code uses CLAUDE.md because that is what the IDE loads first).
 */
export const PLATFORM_ENTRY_FILES: Partial<Record<PlatformId, string>> = Object.fromEntries(
  Object.values(PLATFORM_ADAPTERS)
    .filter((adapter) => adapter.entryFile !== undefined)
    .map((adapter) => [adapter.id, adapter.entryFile as string]),
);

/** Claude Code file imports: loads both files into context automatically (stub lives at repo root). */
const CLAUDE_IMPORT_LINES = ["@CATENEXT.md", "@AGENTS.md"] as const;
const CLAUDE_IMPORT_LINES_PLATFORMS: ReadonlySet<PlatformId> = new Set(["claude-code"]);

/** Relative path from a nested entry file back to root CATENEXT.md. */
function masterLinkFrom(entryPath: string): string {
  const depth = entryPath.split("/").length - 1;
  if (depth <= 0) return "./CATENEXT.md";
  return `${"../".repeat(depth)}CATENEXT.md`;
}

function agentsLinkFrom(entryPath: string, agentsDir: string): string {
  const depth = entryPath.split("/").length - 1;
  const prefix = depth <= 0 ? "./" : "../".repeat(depth);
  return `${prefix}${agentsDir}/`;
}

/**
 * Master prompt for a brand-new / cold-start session.
 * Crisp boot pointer (<=30 lines). Full rules, templates, and CLI fallback live in AGENTS.md.
 */
export function renderMasterPrompt(): string {
  return [
    MASTER_MARKER,
    "# Catenext · Master Prompt",
    "",
    "**MANDATORY FIRST STEP:** read **[AGENTS.md](./AGENTS.md)** in full before any reply or tool call. It makes you the Catenext **orchestrator**: plan, delegate to persona subagents, present approvals. Do not implement persona tasks unless the human explicitly asks.",
    "",
    "Persona subagents: follow your own agent file and brief; never take the orchestrator role.",
    "",
    "## Bootstrap (install if missing)",
    "",
    "1. Require Node ≥ 22.16; install `npm install -g catenext` (or `npx -y catenext …`).",
    "2. Ask `--platform` (`cursor|claude-code|codex|antigravity|opencode|vscode`), run `catenext init --platform <id> --dry-run`, apply, run `catenext verify --platform <id>`, then restart IDE.",
    "",
    "## First 60 seconds",
    "",
    "1. Call `session_brief` (`catenext brief`); if `pending_approvals` exist, present one card at a time (1) approve / 2) revise / 3) next); run `catenext task|review approve <id> --if-snapshot <hex> --json` only on an explicit human `1`/approve reply for that card (`2` revises, `3` skips; neither approves; subagents and MCP never approve).",
    "2. Follow [AGENTS.md](./AGENTS.md) for discovery, planning, delegation, isolation, and session rotation.",
    "",
  ].join("\n");
}

function platformMeta(platform: PlatformId, entryPath: string): PlatformEntryMeta {
  const adapter = PLATFORM_ADAPTERS[platform];
  const agentsDir = adapter?.subagentDir;
  const agentsHref = agentsDir ? agentsLinkFrom(entryPath, agentsDir) : null;
  if (adapter?.entryMeta) {
    return adapter.entryMeta(agentsHref);
  }
  return {
    title: `${platform} · Catenext entry`,
    agentsNote: "Follow root CATENEXT.md / AGENTS.md for orchestration.",
    syncHint: "`catenext sync`",
  };
}

/** Thin redirect so IDE-native entry files land on the master prompt. */
export function renderEntryPointer(
  platform: PlatformId,
  entryPath: string,
  projectContext?: ProjectContext,
): string {
  if (platform === "antigravity") {
    return renderAntigravityEntryPointer(entryPath, { projectContext });
  }
  const link = masterLinkFrom(entryPath);
  const agentsMd = masterLinkFrom(entryPath).replace("CATENEXT.md", "AGENTS.md");
  const meta = platformMeta(platform, entryPath);
  return [
    ENTRY_MARKER,
    `# ${meta.title}`,
    "",
    `**MANDATORY order:** 1) read **[${MASTER_PROMPT_FILE}](${link})**, then 2) read **[AGENTS.md](${agentsMd})** in full, before any reply or tool call.`,
    "You are the Catenext **orchestrator** (plan, delegate, present approvals) unless you are a persona subagent. If the human asks you to do a task yourself, follow the Worker path in AGENTS.md.",
    "Persona subagents follow their own agent file and brief; they never take the orchestrator role.",
    ...(CLAUDE_IMPORT_LINES_PLATFORMS.has(platform) ? ["", ...CLAUDE_IMPORT_LINES] : []),
    "",
    meta.agentsNote,
    "",
    "Do not duplicate the master prompt here — this file is only a pointer.",
    "",
    `Useful: \`catenext brief\` · \`catenext board\` · ${meta.syncHint}.`,
    "",
  ].join("\n");
}

export function renderClaudeEntry(): string {
  return renderEntryPointer("claude-code", "CLAUDE.md");
}

/**
 * Markers of the block that points to Catenext from a file the user owns. They must not contain
 * ENTRY_MARKER: CLI versions up to 0.26.6 replace every file that has it.
 */
export const ENTRY_BLOCK_START = "<!-- catenext:entry:start -->";
export const ENTRY_BLOCK_END = "<!-- catenext:entry:end -->";

/** `@path` import as Claude Code reads it: outside code fences and code spans. */
function importsFile(text: string, file: string): boolean {
  const prose = scanLines(text)
    .lines.filter((line) => !line.fenced)
    .map((line) => line.text.replace(/(`+)[^`]*\1/g, ""))
    .join("\n");
  return new RegExp(`(?:^|\\s)@(?:\\./)?${file.replaceAll(".", "\\.")}(?![\\w/-]|\\.\\w)`).test(
    prose,
  );
}

/** True when the user copied AGENTS.md into this file, so importing it would load it twice. */
function containsAgents(text: string, agents: string | null): boolean {
  if (locateSection(text, AGENTS_BLOCK_START, AGENTS_BLOCK_END).state === "found") return true;
  if (agents === null) return false;
  const lf = (value: string) => value.replace(/\r\n?/g, "\n").trim();
  const block = locateSection(agents, AGENTS_BLOCK_START, AGENTS_BLOCK_END);
  const own = lf(block.state === "found" ? cutSection(agents, block) : agents);
  return own !== "" && !/^#[^\n]*$/.test(own) && lf(text).includes(own);
}

/** Pointer block for a file with other content; `outside` is that content. */
export function renderEntryBlock(
  platform: PlatformId,
  entryPath: string,
  outside = "",
  agents: string | null = null,
): string {
  const master = masterLinkFrom(entryPath);
  const imports = CLAUDE_IMPORT_LINES_PLATFORMS.has(platform)
    ? CLAUDE_IMPORT_LINES.filter(
        (line) =>
          !importsFile(outside, line.slice(1)) &&
          !(line === "@AGENTS.md" && containsAgents(outside, agents)),
      )
    : [];
  return [
    ENTRY_BLOCK_START,
    `You are the Catenext **orchestrator** unless you are a persona subagent. Read [CATENEXT.md](${master}), then [AGENTS.md](${master.replace("CATENEXT.md", "AGENTS.md")}) in full, before any reply or tool call.`,
    ...(imports.length ? ["", ...imports] : []),
    ENTRY_BLOCK_END,
  ].join("\n");
}

/** Every line that any release (0.6.0 or later) wrote into a generated pointer file. */
const GENERATED_LINES: readonly RegExp[] = [
  /^<!-- catenext:entry -->$/,
  /^# .+ · Catenext entry$/,
  /^\*\*New session:\*\* open \*\*\[CATENEXT\.md\]\([^)]*\)\*\* first \(master prompt\)\.$/,
  /^Then follow \[AGENTS\.md\]\([^)]*\) for full orchestrator rules\.$/,
  /^\*\*MANDATORY order:\*\* 1\) read \*\*\[CATENEXT\.md\]\([^)]*\)\*\*, then 2\) read \*\*\[AGENTS\.md\]\([^)]*\)\*\* in full, before any reply or tool call\.$/,
  /^You are the Catenext \*\*orchestrator\*\* \(plan, delegate, present approvals\) unless you are a persona subagent\.(?: If the human asks you to do a task yourself, follow the Worker path in AGENTS\.md\.)?$/,
  /^Persona subagents follow their own agent file and brief; they never take the orchestrator role\.$/,
  /^@(?:CATENEXT|AGENTS)\.md$/,
  /^(?:Persona agents|Subagents|Custom agents)(?: \([^)]*\))?: \[?`\.[^`]+`(?:\]\([^)]*\))?\.(?: Project instructions still come from root `AGENTS\.md`\.| MCP: `\.vscode\/mcp\.json`\.)?$/,
  /^Follow root CATENEXT\.md \/ AGENTS\.md for orchestration\.$/,
  /^Do not duplicate the master prompt here — this file is only a pointer\.$/,
  /^Useful: `catenext brief` · `catenext board` · `catenext sync(?: --platform [a-z-]+)?`\.$/,
  /^`AGENTS\.md` is auto-loaded(?: by Antigravity — do not re-read it\. Start with `session_brief` \(`catenext brief`\)\.|; start with `session_brief`\. Role: Catenext \*\*orchestrator\*\* .*)$/,
  /^Role: Catenext \*\*orchestrator\*\* \(plan, delegate, present approvals\)\. Persona subagents follow .*$/,
  /^(?:- )?Agents: \[`\.agents\/agents\/`\]\([^)]*\) · Refs: .*$/,
  /^- On-demand skills \(`load_skill` \/ `\.agents\/skills\/`\): bootstrap, CLI fallback, approval details\.$/,
  /^- Sync: `catenext sync --platform antigravity`$/,
];

/**
 * What a pointer file holds, shared by init, sync, remove, verify and doctor:
 * - `missing`: no file
 * - `generated`: only Catenext text
 * - `mixed`: a generated pointer the user added text to
 * - `block` / `stale-block`: the user's file with a current / outdated block
 * - `user`: the user's file without a pointer
 * - `broken`: markers that cannot be trusted, or an open code fence at the end
 * - `link` / `link-ok`: a symlink, never written; `link-ok` already leads to Catenext
 */
export type EntryPointerState =
  | "missing"
  | "generated"
  | "mixed"
  | "block"
  | "stale-block"
  | "user"
  | "broken"
  | "link"
  | "link-ok";

export interface EntryPointerInspection {
  state: EntryPointerState;
  before: string | null;
  /** Content after a sync without --force; equal to `before` when nothing should change. */
  after: string | null;
  /** Content after `catenext remove`; null deletes a file that only held Catenext text. */
  removed: string | null;
  /** Why the file is left alone (`broken`, `link`). */
  reason?: string;
}

const sameText = (a: string, b: string) => withEol(a, "") === withEol(b, "");

export function inspectEntryText(
  platform: PlatformId,
  entryPath: string,
  before: string | null,
  opts: { agents?: string | null; projectContext?: ProjectContext } = {},
): EntryPointerInspection {
  const full = renderEntryPointer(platform, entryPath, opts.projectContext);
  if (before === null) return { state: "missing", before, after: full, removed: null };
  const keep = { before, after: before, removed: before };
  const block = (outside: string) =>
    renderEntryBlock(platform, entryPath, outside, opts.agents ?? null);

  const found = locateSection(before, ENTRY_BLOCK_START, ENTRY_BLOCK_END);
  if (found.state === "broken") return { state: "broken", ...keep, reason: found.reason };
  if (found.state === "found") {
    const removed = cutSection(before, found);
    const text = block(removed);
    if (sameText(before.slice(found.from, found.to), text))
      return { state: "block", ...keep, removed };
    const after = before.slice(0, found.from) + withEol(text, before) + before.slice(found.to);
    return { state: "stale-block", before, after, removed };
  }

  const { lines, openFence } = scanLines(before);
  const marker = lines.find((line) => isMarkerLine(line, ENTRY_MARKER));
  if (!marker) {
    if (openFence)
      return { state: "broken", ...keep, reason: "blok kode di akhir file tidak ditutup" };
    return { state: "user", before, after: appendSection(before, block(before)), removed: before };
  }
  const isGenerated = (line: TextLine) =>
    line.from >= marker.from &&
    !line.fenced &&
    GENERATED_LINES.some((shape) => shape.test(line.text.trimEnd()));
  const generated = lines.filter(isGenerated);
  const own = lines.filter((line) => line.text.trim() !== "" && !isGenerated(line));
  // A pointer path named CATENEXT.md belongs to Catenext, so unknown text there is an old stub.
  const catenextPath = entryPath.endsWith(MASTER_PROMPT_FILE);
  if (own.length === 0 || (catenextPath && generated.length === 1)) {
    const after = sameText(before, full) ? before : withEol(full, before);
    return { state: "generated", before, after, removed: null };
  }
  let rest = "";
  let skipBlank = false;
  for (const line of lines) {
    if (line.from < marker.from) continue;
    if (isGenerated(line)) skipBlank = true;
    else if (line.text.trim() !== "" || !skipBlank) {
      rest += before.slice(line.from, line.next);
      skipBlank = false;
    }
  }
  const prefix = before.slice(0, marker.from);
  const eol = eolOf(before);
  const removed = prefix + rest;
  const after = `${prefix}${withEol(block(removed), before)}${eol}${rest === "" ? "" : eol}${rest}`;
  return { state: "mixed", before, after, removed };
}

/** Read and classify a pointer file. A symlink is reported, never followed for writing. */
export async function inspectEntryPointer(
  root: string,
  platform: PlatformId,
  entryPath: string,
  opts: { projectContext?: ProjectContext } = {},
): Promise<EntryPointerInspection> {
  const target = join(root, entryPath);
  const isLink = await lstat(target).then(
    (stat) => stat.isSymbolicLink(),
    () => false,
  );
  const agents = await readRepoFile(root, AGENTS_MD).catch(() => null);
  if (!isLink) {
    return inspectEntryText(platform, entryPath, await readRepoFile(root, entryPath), {
      ...opts,
      agents,
    });
  }
  const same = { before: null, after: null, removed: null };
  const real = await realpath(target).catch(() => null);
  const path = real === null ? null : relative(await realpath(root), real);
  if (path === null || path.startsWith("..") || isAbsolute(path))
    return { state: "link", ...same, reason: "symlink rusak atau mengarah ke luar repo" };
  const text = await readRepoFile(root, path).catch(() => null);
  const reaches =
    text !== null &&
    (locateSection(text, AGENTS_BLOCK_START, AGENTS_BLOCK_END).state === "found" ||
      importsFile(text, MASTER_PROMPT_FILE) ||
      ["generated", "mixed", "block", "stale-block"].includes(
        inspectEntryText(platform, entryPath, text, { ...opts, agents }).state,
      ));
  return reaches
    ? { state: "link-ok", ...same }
    : { state: "link", ...same, reason: `symlink ke ${path.split(sep).join("/")}` };
}

/** What to tell the user about a pointer file that is left alone. */
export function entryPointerAdvice(entryPath: string, entry: EntryPointerInspection): string {
  if (entry.state === "link")
    return `${entryPath}: ${entry.reason}; tidak diubah. Jadikan file biasa lalu jalankan \`catenext sync\`, atau tambahkan \`@CATENEXT.md\` di file tujuannya.`;
  return `${entryPath}: pointer Catenext tidak bisa disisipkan (${entry.reason}). File tidak diubah. Perbaiki bagian itu lalu jalankan \`catenext sync\`. \`--force\` mengganti SELURUH isi file (salinan lama ada di backup).`;
}

export interface PlanEntryPointersOptions {
  /** Replace a custom CATENEXT.md and pointer files whose markers are broken. */
  force?: boolean;
  projectContext?: ProjectContext;
  /** Paths another planner already edits in the same run. */
  planned?: ReadonlySet<string>;
  onWarning?: (message: string) => void;
}

export async function planEntryPointers(
  root: string,
  platforms: readonly PlatformId[],
  opts: PlanEntryPointersOptions = {},
): Promise<FileEdit[]> {
  const edits: FileEdit[] = [];
  const replaces = (path: string) =>
    opts.onWarning?.(`${path}: --force mengganti SELURUH isi file; salinan lama ada di backup.`);

  if (!opts.planned?.has(MASTER_PROMPT_FILE)) {
    const before = await readRepoFile(root, MASTER_PROMPT_FILE);
    const managed = before === null || before.includes(MASTER_MARKER);
    const after = renderMasterPrompt();
    if ((managed || opts.force) && after !== before) {
      if (!managed) replaces(MASTER_PROMPT_FILE);
      edits.push({ path: MASTER_PROMPT_FILE, before, after });
    }
  }

  for (const platform of platforms) {
    const path = PLATFORM_ENTRY_FILES[platform];
    if (!path || opts.planned?.has(path)) continue;
    const entry = await inspectEntryPointer(root, platform, path, opts);
    const { state, before } = entry;
    let { after } = entry;
    if (state === "broken" && opts.force) {
      after = withEol(renderEntryPointer(platform, path, opts.projectContext), before ?? "");
      replaces(path);
    } else if (state === "broken" || state === "link") {
      opts.onWarning?.(entryPointerAdvice(path, entry));
    }
    if (after !== before) edits.push({ path, before, after });
  }
  return edits;
}
