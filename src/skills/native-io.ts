import type { Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { SKILL_LIMITS, SkillNameSchema } from "@catenext/shared";
import { parse } from "yaml";
import { isMissingFile } from "../core/config.js";
import { scrubText } from "../core/scrubber.js";
import { SkillError } from "./repo-skills.js";

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
export const RESERVED_SKILL_NAMES = new Set(["synced", "anthropic-skills"]);

export function toPosixPath(path: string): string {
  return path.split(sep).join("/");
}

export function normalizeSlugCandidate(raw: string): string | null {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!normalized || RESERVED_SKILL_NAMES.has(normalized)) return null;
  const parsed = SkillNameSchema.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

export function sanitizeSummary(raw: string): string {
  const clean = scrubText(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  if (clean.length <= SKILL_LIMITS.maxWhenToUseLength) return clean;
  return `${clean.slice(0, SKILL_LIMITS.maxWhenToUseLength - 1).trimEnd()}…`;
}

function firstParagraphLine(markdown: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("```") || trimmed.startsWith("!"))
      continue;
    return trimmed;
  }
  return "";
}

export interface ParsedNativeSkill {
  readonly name: string;
  readonly displayName?: string;
  readonly whenToUse: string;
  readonly content: string;
  readonly updatedAt?: string;
  readonly disableModelInvocation?: boolean;
}

export function parseNativeSkillMarkdown(
  source: string,
  derivedId: string,
  fileLabel: string,
): ParsedNativeSkill {
  let frontmatterRaw: Record<string, unknown> = {};
  let body = source;
  if (source.startsWith("---\n") || source.startsWith("---\r\n")) {
    const match = FRONTMATTER.exec(source);
    if (!match) {
      throw new SkillError(`${fileLabel}: frontmatter YAML tidak tertutup.`);
    }
    try {
      const parsed = parse(match[1] ?? "");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        frontmatterRaw = parsed as Record<string, unknown>;
      } else if (parsed !== null && parsed !== undefined) {
        throw new SkillError(`${fileLabel}: frontmatter harus objek YAML.`);
      }
    } catch (error) {
      if (error instanceof SkillError) throw error;
      throw new SkillError(`${fileLabel}: frontmatter bukan YAML valid.`);
    }
    body = match[2] ?? "";
  }

  const trimmedBody = scrubText(body.trim());
  const rawName = typeof frontmatterRaw.name === "string" ? frontmatterRaw.name.trim() : undefined;
  if (rawName && RESERVED_SKILL_NAMES.has(rawName.toLowerCase())) {
    throw new SkillError(`${fileLabel}: nama skill "${rawName}" dicadangkan.`);
  }
  const slug =
    normalizeSlugCandidate(derivedId) ?? (rawName ? normalizeSlugCandidate(rawName) : null);
  if (!slug) {
    throw new SkillError(`${fileLabel}: nama skill tidak valid.`);
  }

  const descParts: string[] = [];
  if (typeof frontmatterRaw.description === "string" && frontmatterRaw.description.trim()) {
    descParts.push(frontmatterRaw.description.trim());
  }
  if (typeof frontmatterRaw.when_to_use === "string" && frontmatterRaw.when_to_use.trim()) {
    descParts.push(frontmatterRaw.when_to_use.trim());
  }
  if (descParts.length === 0) {
    const fallback = firstParagraphLine(trimmedBody);
    if (fallback) descParts.push(fallback);
  }
  const whenToUse = sanitizeSummary(descParts.join(" — "));
  if (!whenToUse) {
    throw new SkillError(`${fileLabel}: description atau when_to_use wajib ada.`);
  }

  const metadata =
    frontmatterRaw.metadata &&
    typeof frontmatterRaw.metadata === "object" &&
    !Array.isArray(frontmatterRaw.metadata)
      ? (frontmatterRaw.metadata as Record<string, unknown>)
      : undefined;
  const autoinvoke = metadata?.["opencode/autoinvoke"];
  const disableRaw = frontmatterRaw["disable-model-invocation"];
  const disableModelInvocation =
    autoinvoke === false
      ? true
      : autoinvoke === true
        ? false
        : disableRaw === true || disableRaw === "true" || disableRaw === "yes";

  const updatedAt =
    typeof frontmatterRaw.updated_at === "string" ? frontmatterRaw.updated_at : undefined;

  return {
    name: slug,
    ...(rawName && rawName !== slug ? { displayName: sanitizeSummary(rawName) } : {}),
    whenToUse,
    content: trimmedBody,
    ...(updatedAt ? { updatedAt } : {}),
    ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
  };
}

export function isWithinBoundary(boundaryReal: string, targetReal: string): boolean {
  const rel = relative(boundaryReal, targetReal);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export async function verifyContainedDirectory(
  baseBoundaryReal: string,
  candidatePath: string,
): Promise<{ ok: true; realPath: string } | { ok: false; reason: string }> {
  let stat: Stats;
  try {
    stat = await lstat(candidatePath);
  } catch (error) {
    if (isMissingFile(error)) return { ok: false, reason: "missing" };
    return { ok: false, reason: "Folder skill tidak dapat diperiksa." };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, reason: "Symlink tidak diikuti demi keamanan." };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: "Bukan direktori biasa." };
  }
  let realPath: string;
  try {
    realPath = await realpath(candidatePath);
  } catch {
    return { ok: false, reason: "Realpath direktori gagal." };
  }
  if (!isWithinBoundary(baseBoundaryReal, realPath)) {
    return { ok: false, reason: "Direktori keluar dari batas root yang diizinkan." };
  }
  return { ok: true, realPath };
}

/**
 * Read a skill markdown file with strict no-symlink, boundary containment, and byte cap checks.
 */
export async function readBoundedSkillFile(
  sourceRootReal: string,
  filePath: string,
  maxBytes: number = SKILL_LIMITS.maxNativeFileBytes,
): Promise<string> {
  const stat = await lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new SkillError("File skill harus file biasa (symlink ditolak).");
  }
  if (stat.size > maxBytes) {
    throw new SkillError(`Ukuran file skill melebihi batas (${maxBytes} byte).`);
  }
  const realFile = await realpath(filePath);
  if (!isWithinBoundary(sourceRootReal, realFile)) {
    throw new SkillError("Path file skill keluar dari batas folder sumber.");
  }
  const handle = await open(realFile, "r");
  try {
    const buffer = Buffer.alloc(Math.min(stat.size + 1, maxBytes + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) {
      throw new SkillError(`Ukuran file skill melebihi batas (${maxBytes} byte).`);
    }
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) {
      throw new SkillError("File skill mengandung byte biner (NUL).");
    }
    return slice.toString("utf8");
  } finally {
    await handle.close();
  }
}
