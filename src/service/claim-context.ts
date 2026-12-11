import type { DatabaseSync } from "node:sqlite";
import {
  type CatenextConfig,
  CLAIM_CONTEXT_PACK_MAX_BYTES,
  type ClaimContextPack,
  ClaimContextPackSchema,
  type ClaimDocHint,
  ClaimDocHintSchema,
  type ProjectDocument,
  sliceForPersona,
} from "@catenext/shared";
import { toPosix } from "../core/paths.js";
import { scrubText } from "../core/scrubber.js";
import type { LocalProject, LocalTask } from "../core/state.js";
import { getGraphCounts, queryClaimGraphSlice, symbolSearch } from "../db/graph-index.js";
import { type GraphRootDir, mapScopeFilesToTests } from "../db/graph-summary.js";
import { analyzeGraphImpact } from "../graph/impact.js";
import { boundSymbolDiffEntries, SYMBOL_DIFF_MAX_BYTES } from "../graph/symbol-diff.js";
import { resolveEpicSummaryText } from "../retention/index.js";
import { type DiscoveredSkillEntry, discoverSkillCatalog } from "../skills/index.js";
import { extractMarkdownOutline, extractMarkdownSection } from "./documents-markdown.js";

const DOC_HINTS_MAX_BYTES = 400;
const FALLBACK_SEED_LIMIT = 5;
const SYNC_BOARD_EXCERPT_TRUNCATED_CHARS = 400;
const EPIC_SUMMARY_TRUNCATED_CHARS = 120;

export interface ClaimContextSnapshot {
  pack: ClaimContextPack;
  task: Pick<LocalTask, "role" | "persona" | "doc_refs">;
}

function shrinkTextPrefix(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return "…".slice(0, maxChars);
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function longestFittingPrefix(
  text: string,
  fitsPrefix: (prefix: string) => boolean,
): string | undefined {
  const chars = Array.from(text);
  let low = 1;
  let high = chars.length - 1;
  let best: string | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const prefix = `${chars.slice(0, mid).join("")}…`;
    if (fitsPrefix(prefix)) {
      best = prefix;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function extractBacktickedIdentifiers(instruction: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of instruction.matchAll(/`([^`\r\n]{2,120})`/g)) {
    const raw = (match[1] ?? "").trim().replace(/\(\)$/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]{1,79}$/.test(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= 12) break;
  }
  return out;
}

export function resolveClaimSeedPaths({
  db,
  projectId,
  task,
  tasks,
}: {
  db: DatabaseSync;
  projectId: string;
  task: LocalTask;
  tasks: ReadonlyMap<string, LocalTask>;
}): string[] {
  if (task.scope_files && task.scope_files.length > 0) {
    return task.scope_files.slice(0, FALLBACK_SEED_LIMIT);
  }
  const seeds: string[] = [];
  const pushSeed = (raw: string) => {
    const normalized = toPosix(raw).trim().replace(/^\.\//, "");
    if (normalized && !seeds.includes(normalized)) seeds.push(normalized);
  };
  for (const depId of task.dependencies ?? []) {
    const dep = tasks.get(depId);
    for (const file of dep?.handoff?.files_modified ?? []) {
      pushSeed(file);
      if (seeds.length >= FALLBACK_SEED_LIMIT) return seeds;
    }
  }
  const identifiers = extractBacktickedIdentifiers(task.instruction);
  if (identifiers.length > 0 && getGraphCounts(db, projectId).files > 0) {
    for (const ident of identifiers) {
      const hits = symbolSearch(db, projectId, {
        query: ident,
        match: "exact",
        limit: 3,
      });
      for (const hit of hits) {
        pushSeed(hit.path);
        if (seeds.length >= FALLBACK_SEED_LIMIT) return seeds;
      }
    }
  }
  return seeds;
}

function compactSnippet(text: string, maxChars: number): string {
  const normalized = scrubText(text).replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return shrinkTextPrefix(normalized, maxChars);
}

export function buildDocHints(
  documents: readonly ProjectDocument[],
  docRefs: readonly string[] | undefined,
): ClaimDocHint[] | undefined {
  if (!docRefs?.length) return undefined;
  const visible = documents.filter((d) => !d.archived_at);
  if (visible.length === 0) return undefined;

  const hints: ClaimDocHint[] = [];
  const seenSlugs = new Set<string>();
  for (const rawRef of docRefs) {
    const trimmed = rawRef.trim();
    if (!trimmed) continue;
    const hashIdx = trimmed.indexOf("#");
    const docQuery = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
    const sectionQuery = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
    if (!docQuery) continue;

    const docNeedle = docQuery.toLowerCase();
    let doc =
      visible.find((d) => d.slug.toLowerCase() === docNeedle) ??
      visible.find((d) => d.title.toLowerCase() === docNeedle);
    let matchedHeadingQuery = sectionQuery;
    if (!doc && !sectionQuery) {
      doc = visible.find((d) => extractMarkdownSection(d.content, docQuery) !== null);
      if (doc) matchedHeadingQuery = docQuery;
    }
    if (!doc || seenSlugs.has(doc.slug)) continue;
    seenSlugs.add(doc.slug);

    const headings = extractMarkdownOutline(doc.content);
    const bytes = Buffer.byteLength(doc.content, "utf8");
    const matchedSection = matchedHeadingQuery
      ? extractMarkdownSection(doc.content, matchedHeadingQuery)
      : null;
    const section = matchedSection?.title ?? headings[0]?.title;
    let excerpt: string;
    if (matchedSection) {
      const snippet = compactSnippet(matchedSection.content, 160);
      excerpt = shrinkTextPrefix(snippet ? `${snippet} (${bytes} B)` : `(${bytes} B)`, 240);
    } else if (headings.length > 0) {
      const outline = headings
        .slice(0, 6)
        .map((h) => h.title)
        .join(" · ");
      excerpt = shrinkTextPrefix(`${outline} (${bytes} B)`, 240);
    } else {
      const snippet = compactSnippet(doc.content, 120);
      excerpt = shrinkTextPrefix(snippet ? `${snippet} (${bytes} B)` : `(${bytes} B)`, 240);
    }

    const hint = ClaimDocHintSchema.parse({
      slug: shrinkTextPrefix(scrubText(doc.slug), 160),
      ...(doc.title ? { title: shrinkTextPrefix(scrubText(doc.title), 120) } : {}),
      ...(doc.kind ? { kind: shrinkTextPrefix(scrubText(doc.kind), 40) } : {}),
      ...(section ? { section: shrinkTextPrefix(scrubText(section), 120) } : {}),
      ...(excerpt ? { excerpt: shrinkTextPrefix(excerpt, 400) } : {}),
    });
    hints.push(hint);
    if (hints.length >= 5) break;
  }

  if (hints.length === 0) return undefined;
  const fitsDocHints = (candidate: ClaimDocHint[]) =>
    Buffer.byteLength(JSON.stringify(candidate), "utf8") <= DOC_HINTS_MAX_BYTES;
  if (fitsDocHints(hints)) return hints;

  let fitted = hints.map((h) =>
    h.excerpt ? { ...h, excerpt: shrinkTextPrefix(h.excerpt, 100) } : h,
  );
  if (fitsDocHints(fitted)) return fitted;
  fitted = fitted.map(({ excerpt: _excerpt, ...h }) => h);
  if (fitsDocHints(fitted)) return fitted;
  fitted = fitted.map(({ title: _title, kind: _kind, ...h }) => h);
  if (fitsDocHints(fitted)) return fitted;
  fitted = fitted.map(({ section: _section, ...h }) => h);
  while (fitted.length > 0 && !fitsDocHints(fitted)) {
    fitted = fitted.slice(0, -1);
  }
  return fitted.length > 0 ? fitted : undefined;
}

function collectDependencySymbolDiffs(
  task: LocalTask,
  tasks: ReadonlyMap<string, LocalTask>,
): string[] {
  const entries: string[] = [];
  const seenDeps = new Set<string>();
  for (const depId of task.dependencies ?? []) {
    if (seenDeps.has(depId)) continue;
    seenDeps.add(depId);
    const dep = tasks.get(depId);
    const diffs = dep?.handoff?.symbol_diff;
    if (!diffs || diffs.length === 0) continue;
    entries.push(...diffs);
  }
  if (entries.length === 0) return [];
  return boundSymbolDiffEntries(entries, { maxBytes: SYMBOL_DIFF_MAX_BYTES });
}

export function snapshotClaimContext({
  project,
  task,
  tasks,
  db,
  projectId,
  graphRootDirs,
  repoContext,
  personaAlias,
}: {
  project: LocalProject;
  task: LocalTask;
  tasks?: ReadonlyMap<string, LocalTask>;
  db: DatabaseSync;
  projectId: string;
  graphRootDirs: () => GraphRootDir[];
  repoContext?: CatenextConfig["project_context"];
  personaAlias?: string;
}): ClaimContextSnapshot {
  const pack: ClaimContextPack = {};
  const slice = personaAlias ? sliceForPersona(repoContext, personaAlias) : "";
  if (slice) pack.repo_slice = scrubText(slice);
  const epic = project.epics.find((item) => item.id === task.epicId);
  if (epic) {
    pack.epic_summary = scrubText(resolveEpicSummaryText(epic, project.tasks, 240));
  }
  const syncDoc = project.documents.find((d) => d.slug === "sync-board" && !d.archived_at);
  if (syncDoc) {
    const excerpt = extractSyncBoardExcerpt(syncDoc.content, task.id, task.persona);
    if (excerpt) pack.sync_board_excerpt = scrubText(excerpt);
  }
  const docHints = buildDocHints(project.documents, task.doc_refs);
  if (docHints) pack.doc_hints = docHints;

  const taskMap = tasks ?? new Map(project.tasks.map((item) => [item.id, item]));
  const depSymbolDiffs = collectDependencySymbolDiffs(task, taskMap);
  if (depSymbolDiffs.length > 0) pack.symbol_diff = depSymbolDiffs;
  const seedFiles = resolveClaimSeedPaths({ db, projectId, task, tasks: taskMap });
  if (seedFiles.length > 0 && getGraphCounts(db, projectId).files > 0) {
    const files = queryClaimGraphSlice(db, projectId, seedFiles, graphRootDirs());
    if (files.length > 0) {
      pack.graph_slice = files.map((file) => ({
        ...file,
        impact_count:
          file.impact_count ??
          analyzeGraphImpact(db, projectId, { path: file.path, limit: 1 }).total_affected,
      }));
    }
    const testFiles = mapScopeFilesToTests(db, projectId, seedFiles, { limit: 6 });
    if (testFiles.length > 0) pack.test_files = testFiles;
  }
  return {
    pack: ClaimContextPackSchema.parse(pack),
    task: { role: task.role, persona: task.persona, doc_refs: task.doc_refs },
  };
}

export async function enrichClaimContext(
  { pack, task }: ClaimContextSnapshot,
  repoRoot: string,
  platforms: CatenextConfig["platforms"],
): Promise<ClaimContextPack | undefined> {
  try {
    const catalog = await discoverSkillCatalog(repoRoot, { platforms });
    const skills = prioritizeSkills(catalog.entries, task);
    if (skills.length > 0) pack.skills_hint = skills;
  } catch {
    // Skill discovery is optional. The lease and claim event are already committed.
  }
  return Object.keys(pack).length > 0 ? boundClaimContextPack(pack) : undefined;
}

export function extractSyncBoardExcerpt(
  content: string,
  taskId: string,
  persona: string | null,
): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;

  const lines = trimmed.split(/\r?\n/);
  const blocks: Array<{ heading?: string; body: string[] }> = [];
  let current: { heading?: string; body: string[] } = { body: [] };
  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line)) {
      if (current.heading || current.body.length > 0) blocks.push(current);
      current = { heading: line, body: [] };
    } else {
      current.body.push(line);
    }
  }
  if (current.heading || current.body.length > 0) blocks.push(current);

  const taskNeedle = taskId.toLowerCase();
  const matchesTask = (line: string) => line.toLowerCase().includes(taskNeedle);
  // Persona aliases are slugs. A match may not be part of a longer slug.
  const personaPattern = persona
    ? new RegExp(`(?<![a-z0-9_-])${persona}(?![a-z0-9_-])`, "i")
    : undefined;
  const sharedContext = /\b(?:decisions|open\s+asks)\b/i;

  const taskLines: string[] = [];
  const picked: string[] = [];
  for (const block of blocks) {
    const heading = block.heading;
    const body = block.body.filter((line) => line.trim().length > 0);
    if (heading && matchesTask(heading)) {
      taskLines.push(heading, ...body);
      continue;
    }
    const sharedSection = heading !== undefined && sharedContext.test(heading);
    const matchingLines: string[] = [];
    for (const line of body) {
      if (matchesTask(line)) taskLines.push(line);
      else if (sharedSection || sharedContext.test(line) || personaPattern?.test(line)) {
        matchingLines.push(line);
      }
    }
    if (sharedSection || matchingLines.length > 0) {
      if (heading) picked.push(heading);
      picked.push(...matchingLines);
    }
  }

  const selected = [...taskLines, ...picked];
  let excerpt = (selected.length ? selected : lines.filter((line) => line.trim().length > 0)).join(
    "\n",
  );
  excerpt = excerpt.trim();
  if (!excerpt) return undefined;
  if (excerpt.length > 800) excerpt = `${excerpt.slice(0, 799)}…`;
  return excerpt;
}

export function prioritizeSkills(
  skills: readonly Pick<
    DiscoveredSkillEntry,
    "name" | "when_to_use" | "disable_model_invocation"
  >[],
  task: Pick<LocalTask, "role" | "persona" | "doc_refs">,
): string[] {
  const docNeedles = new Set((task.doc_refs ?? []).map((ref) => ref.toLowerCase()));
  const roleNeedles = [task.role, task.persona]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map((v) => v.toLowerCase());

  const matches = (
    skill: Pick<DiscoveredSkillEntry, "name" | "when_to_use" | "disable_model_invocation">,
  ): boolean => {
    const nameLow = skill.name.toLowerCase();
    if (docNeedles.has(nameLow)) return true;
    for (const ref of docNeedles) {
      if (ref.includes(nameLow) || nameLow.includes(ref)) return true;
    }
    const hay = `${nameLow} ${skill.when_to_use.toLowerCase()}`;
    return roleNeedles.some((needle) => hay.includes(needle));
  };

  const prioritized: string[] = [];
  const rest: string[] = [];
  const seen = new Set<string>();
  for (const skill of skills) {
    if (skill.disable_model_invocation || seen.has(skill.name)) continue;
    seen.add(skill.name);
    if (matches(skill)) prioritized.push(skill.name);
    else rest.push(skill.name);
  }
  return [...prioritized, ...rest].slice(0, 5);
}

export function boundClaimContextPack(pack: ClaimContextPack): ClaimContextPack {
  const fits = (candidate: ClaimContextPack) =>
    Buffer.byteLength(JSON.stringify(candidate), "utf8") <= CLAIM_CONTEXT_PACK_MAX_BYTES;
  if (fits(pack)) return pack;

  const bounded: ClaimContextPack = { ...pack, truncated: true };

  // Shrink sync_board_excerpt (~400 chars) and epic_summary BEFORE dropping graph/test details.
  if (bounded.sync_board_excerpt) {
    const shrunk = shrinkTextPrefix(bounded.sync_board_excerpt, SYNC_BOARD_EXCERPT_TRUNCATED_CHARS);
    if (shrunk !== bounded.sync_board_excerpt) {
      bounded.sync_board_excerpt = shrunk;
      if (fits(bounded)) return bounded;
    }
  }
  if (bounded.epic_summary) {
    const shrunk = shrinkTextPrefix(bounded.epic_summary, EPIC_SUMMARY_TRUNCATED_CHARS);
    if (shrunk !== bounded.epic_summary) {
      bounded.epic_summary = shrunk;
      if (fits(bounded)) return bounded;
    }
  }
  if (bounded.sync_board_excerpt) {
    const withoutExcerpt = { ...bounded };
    delete withoutExcerpt.sync_board_excerpt;
    if (fits(withoutExcerpt)) {
      const best = longestFittingPrefix(bounded.sync_board_excerpt, (prefix) =>
        fits({ ...withoutExcerpt, sync_board_excerpt: prefix }),
      );
      if (best !== undefined) bounded.sync_board_excerpt = best;
      else delete bounded.sync_board_excerpt;
      return bounded;
    }
  }
  if (bounded.epic_summary) {
    const withoutNarrative = { ...bounded };
    delete withoutNarrative.sync_board_excerpt;
    delete withoutNarrative.epic_summary;
    if (fits(withoutNarrative)) {
      const bestEpic = longestFittingPrefix(bounded.epic_summary, (prefix) =>
        fits({ ...withoutNarrative, epic_summary: prefix }),
      );
      if (bestEpic !== undefined) bounded.epic_summary = bestEpic;
      else delete bounded.epic_summary;
      if (bounded.sync_board_excerpt) {
        const baseWithEpic = { ...bounded };
        delete baseWithEpic.sync_board_excerpt;
        const bestExcerpt = longestFittingPrefix(bounded.sync_board_excerpt, (prefix) =>
          fits({ ...baseWithEpic, sync_board_excerpt: prefix }),
        );
        if (bestExcerpt !== undefined) bounded.sync_board_excerpt = bestExcerpt;
        else delete bounded.sync_board_excerpt;
      }
      return bounded;
    }
  }
  if (bounded.doc_hints?.some((h) => h.excerpt)) {
    bounded.doc_hints = bounded.doc_hints.map(({ excerpt: _excerpt, ...h }) => h);
    if (fits(bounded)) return bounded;
  }

  if (bounded.graph_slice?.some((file) => file.symbol_locations)) {
    // Preserve the original slice when only the added locations exceed the budget.
    bounded.graph_slice = bounded.graph_slice.map(
      ({ symbol_locations: _locations, ...file }) => file,
    );
    if (fits(bounded)) return bounded;
  }
  delete bounded.test_files;
  if (fits(bounded)) return bounded;
  if (bounded.symbol_diff) {
    while (bounded.symbol_diff.length > 0 && !fits(bounded)) {
      bounded.symbol_diff = bounded.symbol_diff.slice(0, -1);
    }
    if (bounded.symbol_diff.length === 0) delete bounded.symbol_diff;
    if (fits(bounded)) return bounded;
  }
  delete bounded.graph_slice;
  if (fits(bounded)) return bounded;

  if (bounded.doc_hints) {
    delete bounded.doc_hints;
    if (fits(bounded)) return bounded;
  }
  const excerpt = bounded.sync_board_excerpt;
  delete bounded.sync_board_excerpt;
  if (excerpt && fits(bounded)) {
    const best = longestFittingPrefix(excerpt, (prefix) =>
      fits({ ...bounded, sync_board_excerpt: prefix }),
    );
    if (best !== undefined) bounded.sync_board_excerpt = best;
  }

  // Defensive fallback if non-excerpt context ever grows beyond current field limits.
  if (!fits(bounded)) delete bounded.skills_hint;
  if (!fits(bounded)) delete bounded.epic_summary;
  if (!fits(bounded)) delete bounded.repo_slice;
  return bounded;
}
