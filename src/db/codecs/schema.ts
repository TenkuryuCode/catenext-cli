import type { DatabaseSync } from "node:sqlite";
import {
  type Persona,
  PersonaPlatformDisplayNamesSchema,
  PersonaPlatformModelsSchema,
} from "@catenext/shared";
import {
  type LocalProject,
  type LocalTask,
  type VersionedEpicSummary,
  VersionedEpicSummarySchema,
} from "../../core/state.js";

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw == null || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const tableColumnCache = new WeakMap<DatabaseSync, Map<string, Set<string>>>();

export function tableColumnNames(db: DatabaseSync, table: string): Set<string> {
  let byTable = tableColumnCache.get(db);
  if (!byTable) {
    byTable = new Map<string, Set<string>>();
    tableColumnCache.set(db, byTable);
  }
  let cols = byTable.get(table);
  if (!cols) {
    cols = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
        (col) => col.name,
      ),
    );
    byTable.set(table, cols);
  }
  return cols;
}

export function epicsSelectSql(db: DatabaseSync): string {
  const columns = tableColumnNames(db, "epics");
  const cols = ["id", "title", "description"];
  if (columns.has("summary_json")) cols.push("summary_json");
  if (columns.has("archived_at")) cols.push("archived_at");
  return cols.join(", ");
}

export function parseEpicSummary(raw: unknown): VersionedEpicSummary | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const parsedJson = parseJson<unknown>(raw, null);
  if (!parsedJson) return null;
  const validated = VersionedEpicSummarySchema.safeParse(parsedJson);
  return validated.success ? validated.data : null;
}

export function documentsSelectSql(db: DatabaseSync): string {
  const base = "slug, title, kind, version, updated_by, updated_at, size, content";
  return tableColumnNames(db, "documents").has("archived_at") ? `${base}, archived_at` : base;
}

export function personasSelectSql(db: DatabaseSync): string {
  const cols = tableColumnNames(db, "personas");
  let sql = "alias, role, rules_json";
  if (cols.has("platform_models_json")) sql += ", platform_models_json";
  if (cols.has("platform_display_names_json")) sql += ", platform_display_names_json";
  return sql;
}

export function parsePlatformModels(raw: unknown): Persona["platform_models"] | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const parsedJson = parseJson<unknown>(raw, null);
  if (!parsedJson) return undefined;
  const validated = PersonaPlatformModelsSchema.safeParse(parsedJson);
  if (!validated.success) return undefined;
  return Object.keys(validated.data).length > 0 ? validated.data : undefined;
}

export function serializePlatformModels(platformModels: Persona["platform_models"]): string | null {
  if (!platformModels) return null;
  const entries = Object.entries(platformModels).filter(
    ([, value]) => typeof value === "string" && value.length > 0,
  );
  if (entries.length === 0) return null;
  entries.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

export function parsePlatformDisplayNames(
  raw: unknown,
): Persona["platform_display_names"] | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const parsedJson = parseJson<unknown>(raw, null);
  if (!parsedJson) return undefined;
  const validated = PersonaPlatformDisplayNamesSchema.safeParse(parsedJson);
  if (!validated.success) return undefined;
  return Object.keys(validated.data).length > 0 ? validated.data : undefined;
}

export function serializePlatformDisplayNames(
  names: Persona["platform_display_names"],
): string | null {
  if (!names) return null;
  const entries = Object.entries(names).filter(
    ([, value]) => typeof value === "string" && value.length > 0,
  );
  if (entries.length === 0) return null;
  entries.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

export function tasksSelectSql(db: DatabaseSync, alias = ""): string {
  const columns = tableColumnNames(db, "tasks");
  const cols = [
    "id",
    "epic_id",
    "title",
    "instruction",
    "status",
    "target",
    "role",
    "persona",
    "requires_approval",
    "revision",
    "stale",
    "feedback",
    "lease_json",
    "branch_json",
    "handoff_json",
    "review_json",
    "blocker_json",
    "integrated_commit_json",
    "position",
  ];
  for (const optionalCol of [
    "scope_files_json",
    "verify_command",
    "doc_refs_json",
    "archived_at",
  ]) {
    if (columns.has(optionalCol)) cols.push(optionalCol);
  }
  return alias ? cols.map((col) => `${alias}${col}`).join(", ") : cols.join(", ");
}

export function emptyExtendedProject(): LocalProject {
  return {
    repos: [],
    epics: [],
    personas: [],
    tasks: [],
    documents: [],
    permissions: [],
    workspace_roots: [],
    session_prefs: {},
    platform_setup: [],
  };
}

/**
 * Read a delegation from `lease_json`. Legacy rows hold a claim lease
 * (`{ id, repo, alias?, expiresAt, worktree? }`); keep only who and roughly when.
 */
function toDelegation(raw: Record<string, unknown>): NonNullable<LocalTask["delegation"]> {
  const pick = [raw.startedAt, raw.expiresAt].find(
    (v): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v)),
  );
  return {
    repo: String(raw.repo ?? ""),
    alias: typeof raw.alias === "string" ? raw.alias : null,
    startedAt: new Date(pick ? Date.parse(pick) : 0).toISOString(),
  };
}

export function hydrateTaskRow(row: Record<string, unknown>, dependencies: string[]): LocalTask {
  const task: LocalTask = {
    id: String(row.id),
    epicId: String(row.epic_id),
    title: String(row.title),
    instruction: String(row.instruction),
    status: row.status as LocalTask["status"],
    dependencies,
    target: (row.target as string | null) ?? null,
    role: (row.role as string | null) ?? null,
    persona: (row.persona as string | null) ?? null,
    position: Number(row.position),
    requiresApproval: Boolean(row.requires_approval),
    revision: Number(row.revision),
    stale: Boolean(row.stale),
  };
  if (row.feedback) task.feedback = String(row.feedback);
  const delegation = parseJson<Record<string, unknown> | undefined>(
    row.lease_json as string | null,
    undefined,
  );
  if (delegation) task.delegation = toDelegation(delegation);
  const branch = parseJson<LocalTask["branch"] | undefined>(
    row.branch_json as string | null,
    undefined,
  );
  if (branch) task.branch = branch;
  const handoff = parseJson<LocalTask["handoff"] | undefined>(
    row.handoff_json as string | null,
    undefined,
  );
  if (handoff) task.handoff = handoff;
  const review = parseJson<(LocalTask["review"] & { lease?: unknown }) | undefined>(
    row.review_json as string | null,
    undefined,
  );
  if (review) {
    // Legacy reviewer leases are dropped: review is an orchestrator-only read now.
    delete review.lease;
    task.review = review;
  }
  const blocker = parseJson<LocalTask["blocker"] | undefined>(
    row.blocker_json as string | null,
    undefined,
  );
  if (blocker) task.blocker = blocker;
  const integratedCommit = parseJson<LocalTask["integrated_commit"] | undefined>(
    row.integrated_commit_json as string | null,
    undefined,
  );
  if (integratedCommit) task.integrated_commit = integratedCommit;
  const scopeFiles = parseJson<LocalTask["scope_files"] | undefined>(
    row.scope_files_json as string | null,
    undefined,
  );
  if (Array.isArray(scopeFiles)) task.scope_files = scopeFiles;
  if (typeof row.verify_command === "string" && row.verify_command.length > 0) {
    task.verify_command = row.verify_command;
  }
  const docRefs = parseJson<LocalTask["doc_refs"] | undefined>(
    row.doc_refs_json as string | null,
    undefined,
  );
  if (Array.isArray(docRefs)) task.doc_refs = docRefs;
  if (typeof row.archived_at === "string" && row.archived_at.length > 0) {
    task.archived_at = row.archived_at;
  }
  return task;
}

export type SerializedTask = {
  epicId: string;
  title: string;
  instruction: string;
  status: string;
  target: string | null;
  role: string | null;
  persona: string | null;
  requiresApproval: number;
  revision: number;
  stale: number;
  feedback: string | null;
  leaseJson: string | null;
  branchJson: string | null;
  handoffJson: string | null;
  reviewJson: string | null;
  blockerJson: string | null;
  integratedCommitJson: string | null;
  scopeFilesJson: string | null;
  verifyCommand: string | null;
  docRefsJson: string | null;
  archivedAt: string | null;
  position: number;
};

export function serializeTask(task: LocalTask): SerializedTask {
  return {
    epicId: task.epicId,
    position: task.position,
    title: task.title,
    instruction: task.instruction,
    status: task.status,
    target: task.target,
    role: task.role,
    persona: task.persona,
    requiresApproval: task.requiresApproval ? 1 : 0,
    revision: task.revision,
    stale: task.stale ? 1 : 0,
    feedback: task.feedback ?? null,
    leaseJson: task.delegation ? JSON.stringify(task.delegation) : null,
    branchJson: task.branch ? JSON.stringify(task.branch) : null,
    handoffJson: task.handoff ? JSON.stringify(task.handoff) : null,
    reviewJson: task.review ? JSON.stringify(task.review) : null,
    blockerJson: task.blocker ? JSON.stringify(task.blocker) : null,
    integratedCommitJson: task.integrated_commit ? JSON.stringify(task.integrated_commit) : null,
    scopeFilesJson: task.scope_files !== undefined ? JSON.stringify(task.scope_files) : null,
    verifyCommand: task.verify_command ?? null,
    docRefsJson: task.doc_refs !== undefined ? JSON.stringify(task.doc_refs) : null,
    archivedAt: task.archived_at ?? null,
  };
}

export function serializedTaskEqual(a: SerializedTask, b: SerializedTask): boolean {
  return (
    a.epicId === b.epicId &&
    a.position === b.position &&
    a.title === b.title &&
    a.instruction === b.instruction &&
    a.status === b.status &&
    a.target === b.target &&
    a.role === b.role &&
    a.persona === b.persona &&
    a.requiresApproval === b.requiresApproval &&
    a.revision === b.revision &&
    a.stale === b.stale &&
    a.feedback === b.feedback &&
    a.leaseJson === b.leaseJson &&
    a.branchJson === b.branchJson &&
    a.handoffJson === b.handoffJson &&
    a.reviewJson === b.reviewJson &&
    a.blockerJson === b.blockerJson &&
    a.integratedCommitJson === b.integratedCommitJson &&
    a.scopeFilesJson === b.scopeFilesJson &&
    a.verifyCommand === b.verifyCommand &&
    a.docRefsJson === b.docRefsJson &&
    a.archivedAt === b.archivedAt
  );
}

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== new Set(b).size) return false;
  for (const item of b) {
    if (!setA.has(item)) return false;
  }
  return true;
}
