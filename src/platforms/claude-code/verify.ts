import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isReadVerifyPersona } from "@catenext/shared";
import {
  generatorVersion,
  ORCHESTRATOR_MARKER,
  SUBAGENT_DIRS,
  SUBAGENT_MARKER,
  stubBodyHash,
} from "../../agents/subagents.js";
import type { Finding } from "../../doctor/format.js";
import { readRepoFile } from "../../init/repo-files.js";
import type { CheckLine } from "../../verify/format.js";
import { personaTools } from "./rules.js";
import { inspectClaudeSettings } from "./settings.js";
import { CLAUDE_LOCAL_SETTINGS, claudeTrustReminder } from "./settings-jsonc.js";

export interface ClaudeStubPersonaRef {
  alias: string;
  role: string;
}

function frontmatterList(content: string, key: string): string[] | null {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!fm) return null;
  const line = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(fm[1] ?? "");
  if (!line) return null;
  const raw = (line[1] ?? "").trim();
  if (!raw) return [];
  const inner = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return inner
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

/** `tools:` allowlist of a stub's frontmatter (null when absent). */
export function parseStubTools(content: string): string[] | null {
  return frontmatterList(content, "tools");
}

/** Legacy `disallowedTools:` blocklist (older generators). */
export function parseDisallowedTools(content: string): string[] | null {
  return frontmatterList(content, "disallowedTools");
}

/**
 * A persona stub must carry exactly the generated built-in allowlist: no MCP tools, no Catenext
 * server, and no legacy `disallowedTools` blocklist (which let every connector through).
 */
export function validateClaudeStubTools(
  file: string,
  content: string,
  expected: readonly string[] | null,
): string | null {
  const tools = parseStubTools(content);
  if (expected === null) {
    return parseDisallowedTools(content)
      ? `${file}: masih berisi disallowedTools lama (worker MCP)`
      : null;
  }
  if (parseDisallowedTools(content)) return `${file}: masih memakai disallowedTools lama`;
  if (!tools) return `${file}: tools tidak ada di frontmatter`;
  if (tools.some((t) => t.startsWith("mcp__"))) return `${file}: tidak boleh berisi tool MCP`;
  const set = new Set(tools);
  const missing = expected.filter((t) => !set.has(t));
  if (missing.length) return `${file}: kurang ${missing.length} tool (${missing[0]})`;
  const extra = tools.filter((t) => !expected.includes(t));
  if (extra.length) return `${file}: tool tambahan ${extra[0]}`;
  return null;
}

export async function inspectClaudeStubTools(
  root: string,
  personas: readonly ClaudeStubPersonaRef[],
): Promise<CheckLine | null> {
  const dir = SUBAGENT_DIRS["claude-code"];
  if (!dir) return null;
  const entries = await readdir(join(root, dir)).catch(() => [] as string[]);
  const files = new Set<string>(entries.filter((name) => name.endsWith(".md")));
  for (const { alias } of personas) files.add(`${alias}.md`);

  const roleByAlias = new Map(personas.map((p) => [p.alias, p.role]));
  const issues: string[] = [];
  let inspected = 0;

  for (const file of [...files].sort()) {
    const rel = join(dir, file);
    const body = await readRepoFile(root, rel);
    if (!body) continue;
    const isOrch = file === "orchestrator.md" && body.includes(ORCHESTRATOR_MARKER);
    const isPersona = !isOrch && body.includes(SUBAGENT_MARKER);
    if (!isOrch && !isPersona) continue;
    inspected++;
    const alias = file.replace(/\.md$/, "");
    const role = roleByAlias.get(alias) ?? alias;
    const expected = isOrch ? null : personaTools(isReadVerifyPersona({ alias, role }));
    const issue = validateClaudeStubTools(rel, body, expected);
    if (issue) issues.push(issue);
  }

  if (inspected === 0) return null;
  const label = `Frontmatter tools stub Claude Code: ${dir}`;
  if (issues.length === 0) return { id: "stubs.claude.tools", ok: true, label };
  return {
    id: "stubs.claude.tools",
    ok: false,
    label,
    hint: `${issues.join("; ")}. Jalankan \`catenext sync --fix\`.`,
    fixKey: "sync-fix",
  };
}

const STUB_VERSION_RE = /^<!-- catenext:version (\S+)(?: body:([0-9a-f]+))? -->$/m;

function frontmatterField(content: string, key: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  const line = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(fm?.[1] ?? "");
  return line ? (line[1] ?? "").trim().replace(/^['"]|['"]$/g, "") : undefined;
}

/** Drift problems of one Claude Code stub vs what the current generator emits (empty = in sync). */
export function stubDriftIssues(
  file: string,
  content: string,
  opts: { alias: string; isOrchestrator: boolean; cliVersion: string },
): string[] {
  content = content.replace(/\r\n?/g, "\n");
  const issues: string[] = [];
  if (frontmatterField(content, "name") !== opts.alias) issues.push("name");
  if (!frontmatterField(content, "description")) issues.push("description");
  if (!frontmatterField(content, "model")) issues.push("model");
  const marker = STUB_VERSION_RE.exec(content);
  if (!marker) {
    issues.push("penanda versi");
  } else {
    if (marker[1] !== opts.cliVersion) {
      issues.push(`versi stub v${marker[1]} (CLI v${opts.cliVersion})`);
    }
    if (!opts.isOrchestrator) {
      const rest = content.slice((marker.index ?? 0) + marker[0].length);
      const body = rest.slice(rest.indexOf("\n\n") + 2);
      if (marker[2] && marker[2] !== stubBodyHash(body)) issues.push("isi body (hash)");
    }
  }
  return issues.map((i) => `${file}: ${i}`);
}

/** Reports Claude Code stubs generated by an older/different generator (or hand-edited body). */
export async function inspectClaudeStubDrift(
  root: string,
  personas: readonly ClaudeStubPersonaRef[],
  cliVersion: string = generatorVersion(),
): Promise<CheckLine | null> {
  const dir = SUBAGENT_DIRS["claude-code"];
  if (!dir) return null;
  const entries = await readdir(join(root, dir)).catch(() => [] as string[]);
  const files = new Set<string>(entries.filter((name) => name.endsWith(".md")));
  for (const { alias } of personas) files.add(`${alias}.md`);
  const issues: string[] = [];
  let inspected = 0;
  for (const file of [...files].sort()) {
    const rel = join(dir, file);
    const body = await readRepoFile(root, rel);
    if (!body) continue;
    const isOrch = file === "orchestrator.md" && body.includes(ORCHESTRATOR_MARKER);
    if (!isOrch && !body.includes(SUBAGENT_MARKER)) continue;
    inspected++;
    issues.push(
      ...stubDriftIssues(rel, body, {
        alias: file.replace(/\.md$/, ""),
        isOrchestrator: isOrch,
        cliVersion,
      }),
    );
  }
  if (inspected === 0) return null;
  const label = `Versi generator stub Claude Code: ${dir}`;
  if (issues.length === 0) return { id: "stubs.claude.drift", ok: true, label };
  return {
    id: "stubs.claude.drift",
    ok: false,
    label,
    hint: `Stub drift (belum sesuai generator): ${issues.join("; ")}. Jalankan \`catenext sync --fix\` untuk membuat ulang stub.`,
    fixKey: "sync-fix",
  };
}

export async function verifyClaudeSettings(root: string): Promise<CheckLine[]> {
  const lines: CheckLine[] = [];
  const { files, conflicts } = await inspectClaudeSettings(root);
  for (const file of files) {
    const isLocal = file.path === CLAUDE_LOCAL_SETTINGS;
    const id = isLocal ? "settings.claude.local" : "settings.claude.shared";
    const label = isLocal
      ? `Pengaturan lokal Claude Code: ${file.path}`
      : `Pengaturan bersama Claude Code: ${file.path}`;
    if (file.error) {
      lines.push({ id, ok: false, label, hint: file.error });
    } else if (file.missing.length || file.stale.length) {
      const parts = [
        file.missing.length ? `kurang ${file.missing.length} (${file.missing[0]})` : "",
        file.stale.length ? `basi ${file.stale.length} (${file.stale[0]})` : "",
      ].filter(Boolean);
      lines.push({
        id,
        ok: false,
        label,
        hint: `${parts.join(", ")}. Jalankan \`catenext sync --fix\`.`,
        fixKey: "sync-fix",
      });
    } else {
      lines.push({ id, ok: true, label });
    }
  }
  if (conflicts.length === 0) {
    lines.push({
      id: "settings.claude.conflicts",
      ok: true,
      label: "Konflik pengaturan Claude Code: tidak ada",
    });
  } else {
    for (const conflict of conflicts) {
      lines.push({
        id: "settings.claude.conflicts",
        ok: false,
        label: "Konflik pengaturan Claude Code",
        hint: conflict,
      });
    }
  }
  lines.push({ id: "settings.claude.trust", ok: true, label: claudeTrustReminder(root) });
  return lines;
}

export async function doctorClaudeSettings(root: string): Promise<Finding[]> {
  const { files, conflicts } = await inspectClaudeSettings(root);
  const checks: Finding[] = [];
  const makeFinding = (
    id: string,
    status: Finding["status"],
    message: string,
    path?: string,
  ): Finding => ({ id, status, message, ...(path ? { path } : {}) });

  for (const file of files) {
    const isLocal = file.path === CLAUDE_LOCAL_SETTINGS;
    const id = isLocal ? "settings.claude.local" : "settings.claude.shared";
    if (file.error) {
      checks.push(makeFinding(id, "error", file.error, file.path));
    } else if (file.missing.length || file.stale.length) {
      const parts = [
        file.missing.length ? `missing ${file.missing.length} (${file.missing[0]})` : "",
        file.stale.length ? `stale ${file.stale.length} (${file.stale[0]})` : "",
      ].filter(Boolean);
      checks.push(
        makeFinding(
          id,
          "warning",
          `Claude settings ${parts.join(", ")}. Review with catenext sync --fix --dry-run.`,
          file.path,
        ),
      );
    } else {
      checks.push(
        makeFinding(
          id,
          "ok",
          isLocal
            ? "Managed local Claude Code settings are up to date."
            : "Managed shared Claude Code settings are up to date.",
          file.path,
        ),
      );
    }
  }
  if (conflicts.length === 0) {
    checks.push(
      makeFinding("settings.claude.conflicts", "ok", "No Claude Code settings conflicts detected."),
    );
  } else {
    for (const conflict of conflicts) {
      checks.push(makeFinding("settings.claude.conflicts", "warning", conflict));
    }
  }
  checks.push(makeFinding("settings.claude.trust", "ok", claudeTrustReminder(root)));
  return checks;
}
