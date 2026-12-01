import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  type InitAnswers,
  InitAnswersSchema,
  PROJECT_CONTEXT_SECRET,
  type ProjectContext,
  ProjectContextSchema,
} from "@catenext/shared";
import { parseDocument } from "yaml";
import { ConfigError } from "../core/config.js";
import { scrubText, scrubUrlCredentials } from "../core/scrubber.js";
import { inspectContextInputs } from "./detect-project.js";

export const RECONFIGURE_SLICES = [
  "commands",
  "folder_map",
  "isolation",
  "platforms",
  "personas",
  "conventions",
  "locale",
  "work_style",
] as const;
export type ReconfigureSlice = (typeof RECONFIGURE_SLICES)[number];
const MAX_ANSWERS_BYTES = 96 * 1024;

export async function readInitAnswers(file: string): Promise<InitAnswers> {
  let raw: unknown;
  try {
    const path = resolve(file);
    if (
      !/\.ya?ml$/i.test(path) ||
      /(?:^|[/\\])(?:\.env[^/\\]*|credentials[^/\\]*|secrets[^/\\]*|id_[^/\\]*)(?:[/\\]|$)/i.test(
        path,
      )
    ) {
      throw new Error();
    }
    const parentCanonical = await realpath(dirname(path));
    const canonical = await realpath(path);
    if (canonical !== resolve(parentCanonical, basename(path))) throw new Error();
    if (
      /(?:^|[/\\])(?:\.env[^/\\]*|credentials[^/\\]*|secrets[^/\\]*|id_[^/\\]*)(?:[/\\]|$)/i.test(
        canonical,
      )
    )
      throw new Error();
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_ANSWERS_BYTES)
      throw new Error();
    const handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev)
        throw new Error();
      const bytes = Buffer.alloc(MAX_ANSWERS_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const result = await handle.read(bytes, size, bytes.length - size, size);
        if (!result.bytesRead) break;
        size += result.bytesRead;
      }
      if (size > MAX_ANSWERS_BYTES) throw new Error();
      const doc = parseDocument(bytes.toString("utf8", 0, size), {
        schema: "core",
        strict: true,
        uniqueKeys: true,
      });
      if (doc.errors.length || doc.warnings.length) throw new Error();
      raw = doc.toJS({ maxAliasCount: 0 });
    } finally {
      await handle.close();
    }
  } catch {
    throw new ConfigError(
      "Invalid init answers: expected a readable, bounded YAML file without aliases.",
    );
  }
  const result = InitAnswersSchema.safeParse(raw);
  if (!result.success) {
    const secret = result.error.issues.some((issue) => issue.message === PROJECT_CONTEXT_SECRET);
    throw new ConfigError(
      secret ? PROJECT_CONTEXT_SECRET : "Invalid init answers: expected InitAnswers v1.",
    );
  }
  const serialized = JSON.stringify(result.data);
  if (scrubText(serialized) !== serialized || scrubUrlCredentials(serialized) !== serialized) {
    throw new ConfigError(PROJECT_CONTEXT_SECRET);
  }
  return result.data;
}

export async function buildProjectContext(
  root: string,
  answers: InitAnswers,
  previous?: ProjectContext,
): Promise<ProjectContext> {
  const { locale: _locale, ...facts } = answers;
  const { fingerprint } = await inspectContextInputs(root);
  const next = ProjectContextSchema.parse({
    ...facts,
    fingerprint,
    detected_at: previous?.detected_at ?? new Date().toISOString(),
  });
  if (previous && JSON.stringify(previous) !== JSON.stringify(next))
    next.detected_at = new Date().toISOString();
  return next;
}

export function selectContextSlice(
  previous: ProjectContext,
  answers: InitAnswers,
  slice: ReconfigureSlice,
): ProjectContext {
  if (slice === "locale") return previous;
  const key = slice === "personas" ? "persona_seed" : slice;
  return ProjectContextSchema.parse({ ...previous, [key]: answers[key] });
}
