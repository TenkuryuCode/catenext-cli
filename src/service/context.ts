import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, posix, resolve, win32 } from "node:path";
import type { ContextSection, McpToolOutput } from "@catenext/shared";
import { samePath, stripWin32Namespace, toPosix } from "../core/paths.js";
import type { LocalTask } from "../core/state.js";
import { checkGraphFreshness } from "../db/graph-index.js";
import type { GraphRootDir } from "../db/graph-summary.js";
import { newRootId } from "../db/store.js";
import { applyProjectSeed } from "../init/seed.js";
import { resolveEpicSummaryText } from "../retention/index.js";
import { discoverSkillCatalog, toSkillIndexEntries } from "../skills/index.js";
import { projectRepos } from "./board.js";
import { dependencyHandoffs } from "./claim-response.js";
import { filterVisibleDocuments, recordIndex } from "./documents-markdown.js";
import { leaseMatches } from "./lease.js";
import { findPersona } from "./personas.js";
import {
  directives,
  fail,
  type Parsed,
  type ServiceContext,
  type WorkflowContext,
} from "./types.js";

/** Seed default personas/docs/permissions once (idempotent). */
export async function ensureSeed(
  ctx: ServiceContext,
  options: {
    platforms?: string[];
    locale?: string;
    personaSeed?: "matched" | "all" | "minimal" | "none" | "default";
    stack?: string[];
  } = {},
): Promise<void> {
  if (ctx.caller === "agent") {
    fail("permission_denied", "Inisialisasi proyek hanya lewat CLI manusia.");
  }
  await ctx.store.transaction(ctx.config.project_id, ctx.config.repo_name, (project, dirty) => {
    const beforePersonas = project.personas.length;
    const beforeDocs = project.documents.length;
    const beforePerms = project.permissions.length;
    applyProjectSeed(project, {
      ...options,
      stack: options.stack ?? ctx.config.stack ?? [],
    });
    if (
      project.personas.length !== beforePersonas ||
      project.documents.length !== beforeDocs ||
      project.permissions.length !== beforePerms ||
      options.platforms?.length ||
      options.locale
    ) {
      dirty();
    }
  });
  if (process.platform !== "win32" && existsSync(ctx.stateFile)) {
    await chmod(ctx.stateFile, 0o600);
  }
  const { ensureDefaultSkills } = await import("../skills/seed-skills.js");
  await ensureDefaultSkills(ctx.repoRoot);
}

export function workspaceRootSummaries(wf: WorkflowContext) {
  return (wf.project.workspace_roots ?? []).slice(0, 20).map((root) => ({
    id: root.id,
    path: root.path,
    owner_persona: root.ownerPersona,
    ...(root.label ? { label: root.label } : {}),
  }));
}

export function graphRootDirs(wf: WorkflowContext, primaryDir?: string): GraphRootDir[] {
  const rootDir = primaryDir?.trim() ? resolve(wf.root, primaryDir.trim()) : wf.root;
  return [
    { rootId: null, dir: rootDir },
    ...(wf.project.workspace_roots ?? []).map((r) => ({ rootId: r.id, dir: r.path })),
  ];
}

export function graphFreshness(
  wf: WorkflowContext,
  rootDirs: GraphRootDir[],
): { stale?: boolean; stale_reason?: string } {
  const freshness = checkGraphFreshness(wf.db, wf.config.project_id, rootDirs);
  if (!freshness.stale) return {};
  return {
    stale: true,
    ...(freshness.reason ? { stale_reason: freshness.reason } : {}),
  };
}

/** POSIX system directories that must never become a workspace root (or contain one). */
const POSIX_SYSTEM_DIRS = [
  "/etc",
  "/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/dev",
  "/proc",
  "/sys",
  "/boot",
  "/root",
  "/var/root",
  "/private/var/root",
];

/** Home-relative directories holding credentials/config; roots inside them are refused. */
const SENSITIVE_HOME_DIRS: string[][] = [
  [".ssh"],
  [".gnupg"],
  [".aws"],
  [".azure"],
  [".kube"],
  [".docker"],
  [".config"],
  [".password-store"],
  [".local", "share", "keyrings"],
  ["Library", "Keychains"],
];

/**
 * Windows credential stores below the profile. `AppData` itself is NOT blocked: os.tmpdir()
 * (`%LOCALAPPDATA%\Temp`) and many tool caches live there and are legitimate roots.
 */
const WINDOWS_HOME_DIRS: string[][] = [
  ["AppData", "Roaming", "Microsoft", "Credentials"],
  ["AppData", "Roaming", "Microsoft", "Protect"],
  ["AppData", "Roaming", "Microsoft", "Crypto"],
  ["AppData", "Roaming", "Microsoft", "SystemCertificates"],
  ["AppData", "Local", "Microsoft", "Credentials"],
  ["AppData", "Local", "Microsoft", "Vault"],
  ["AppData", "Roaming", "gnupg"],
];

/** Path segments that mark credential stores wherever they live. */
const SENSITIVE_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".password-store"]);

/** Injectable environment for the root policy (tests cover win32 rules on any host). */
export interface RootPolicyEnv {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Canonicalizer; defaults to realpathSync.native (expands 8.3 short names on Windows). */
  realpath?: (path: string) => string;
}

function windowsSystemDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  const drive = win32.parse(win32.resolve(home)).root || "C:\\";
  const pick = (...keys: string[]) => keys.map((k) => env[k]).filter((v): v is string => !!v);
  return [
    ...pick("SystemRoot", "windir"),
    win32.join(drive, "Windows"),
    ...pick("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"),
    win32.join(drive, "Program Files"),
    win32.join(drive, "Program Files (x86)"),
    ...pick("ProgramData", "ALLUSERSPROFILE"),
    win32.join(drive, "ProgramData"),
  ];
}

function windowsCredentialDirs(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  if (env.APPDATA) {
    for (const leaf of ["Credentials", "Protect", "Crypto", "SystemCertificates"]) {
      out.push(win32.join(env.APPDATA, "Microsoft", leaf));
    }
    out.push(win32.join(env.APPDATA, "gnupg"));
  }
  if (env.LOCALAPPDATA) {
    out.push(win32.join(env.LOCALAPPDATA, "Microsoft", "Credentials"));
    out.push(win32.join(env.LOCALAPPDATA, "Microsoft", "Vault"));
  }
  return out;
}

function defaultRealpath(p: string): string {
  return realpathSync.native(p);
}

/** Win32 reserved DOS device names (any extension); a path segment named so opens a device. */
const WIN32_DEVICE_NAME =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

/**
 * Pure string classification of paths that must never reach the filesystem: Win32 device
 * namespaces (`\\?\`, `\\.\`, NT `\??\`) and UNC network paths (`\\host\share`, admin
 * shares such as `\\host\C$`, `\\wsl$\...`, WebDAV), in backslash, forward-slash or mixed
 * form. Touching a UNC path makes Windows authenticate to the host (NTLM hash leak), so
 * this is evaluated on every platform: a registered root may be shared with Windows users.
 */
export function nonLocalPathKind(input: string): "device" | "unc" | null {
  const s = toPosix(input.trimStart());
  if (/^\/\/[?.](\/|$)/.test(s) || /^\/\?\?(\/|$)/.test(s)) return "device";
  if (s.startsWith("//")) return "unc";
  return null;
}

/**
 * Refuse device-namespace and UNC/network paths using string logic only, before any
 * filesystem call. The message names the form, never the (untrusted) path itself.
 */
export function assertLocalRootPath(
  input: string,
  options: Pick<RootPolicyEnv, "platform"> = {},
): void {
  const kind = nonLocalPathKind(input);
  if (kind === "device") {
    fail(
      "permission_denied",
      "Root path must be a local directory: device-namespace paths (\\\\?\\, \\\\.\\, \\??\\) are not allowed.",
    );
  }
  if (kind === "unc") {
    fail(
      "permission_denied",
      "Root path must be a local directory: UNC/network share paths (\\\\host\\share) are not allowed.",
    );
  }
  if ((options.platform ?? process.platform) === "win32") {
    if (
      toPosix(input)
        .split("/")
        .some((seg) => WIN32_DEVICE_NAME.test(seg.replace(/[ .]+$/, "")))
    ) {
      fail("permission_denied", "Root path must not contain a reserved Windows device name.");
    }
  }
}

/**
 * Pure path policy (no existence requirement): refuse filesystem roots, $HOME and its
 * ancestors, credential stores and OS directories. Runs before any existence check so the
 * error code for a sensitive path is always `permission_denied`.
 */
export function assertRootPathPolicy(path: string, options: string | RootPolicyEnv = {}): void {
  const opts: RootPolicyEnv = typeof options === "string" ? { home: options } : options;
  const platform = opts.platform ?? process.platform;
  const isWin = platform === "win32";
  const p = isWin ? win32 : posix;
  const env = opts.env ?? process.env;
  const realpath = opts.realpath ?? defaultRealpath;
  // String-only gate first: device/UNC paths never reach realpath (or any other fs call).
  assertLocalRootPath(path, { platform });
  const foldCase = isWin || platform === "darwin";
  const norm = (s: string) => (foldCase ? s.toLowerCase() : s);
  const canon = (s: string) => {
    // Never canonicalize network/device forms (e.g. a roaming %APPDATA% on a share).
    if (nonLocalPathKind(s)) return s;
    try {
      return realpath(s);
    } catch {
      return s;
    }
  };
  const isWithin = (child: string, parent: string): boolean => {
    const rel = p.relative(norm(parent), norm(child));
    // Different drive/UNC share on win32 yields an absolute path: not within.
    if (p.isAbsolute(rel)) return false;
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`));
  };

  const home = p.resolve(opts.home ?? homedir());
  const canonical = canon(path);
  // A local path whose canonical form lands on a share (junction/mapped target) is refused too.
  assertLocalRootPath(stripWin32Namespace(canonical), { platform });
  const candidates = [...new Set([p.resolve(path), p.resolve(canonical)])];
  const homes = [...new Set([home, p.resolve(canon(home))])];
  const homeDirs = isWin ? [...SENSITIVE_HOME_DIRS, ...WINDOWS_HOME_DIRS] : SENSITIVE_HOME_DIRS;
  const systemDirs = isWin ? windowsSystemDirs(env, home) : POSIX_SYSTEM_DIRS;
  const absoluteSensitive = isWin ? windowsCredentialDirs(env) : [];
  const expand = (dirs: string[]) => [
    ...new Set(dirs.flatMap((d) => [p.resolve(d), p.resolve(canon(d))])),
  ];
  const system = expand(systemDirs);
  const sensitive = expand(absoluteSensitive);

  for (const candidate of candidates) {
    if (p.parse(candidate).root === candidate) {
      fail("permission_denied", `Root path must not be a filesystem root: ${path}`);
    }
    for (const h of homes) {
      if (isWithin(h, candidate)) {
        fail(
          "permission_denied",
          `Root path must not be the home directory or its parent: ${path}`,
        );
      }
      for (const segs of homeDirs) {
        if (isWithin(candidate, p.join(h, ...segs))) {
          fail("permission_denied", `Root path is inside a sensitive directory: ${path}`);
        }
      }
    }
    for (const dir of sensitive) {
      if (isWithin(candidate, dir)) {
        fail("permission_denied", `Root path is inside a sensitive directory: ${path}`);
      }
    }
    for (const dir of system) {
      if (isWithin(candidate, dir)) {
        fail("permission_denied", `Root path is inside a system directory: ${path}`);
      }
    }
    if (candidate.split(isWin ? /[\\/]/ : "/").some((s) => SENSITIVE_SEGMENTS.has(norm(s)))) {
      fail("permission_denied", `Root path is inside a sensitive directory: ${path}`);
    }
  }
}

/**
 * Workspace root policy: {@link assertRootPathPolicy} plus the requirement that the path is a
 * git working tree (`.git` dir or worktree file).
 */
export function assertAllowedWorkspaceRoot(
  path: string,
  options: string | RootPolicyEnv = {},
): void {
  assertRootPathPolicy(path, options);
  if (!existsSync(join(path, ".git"))) {
    fail("invalid_input", `Root path must be a git repository (missing .git): ${path}`);
  }
}

export function manageRoots(
  wf: WorkflowContext,
  input: Parsed<"manage_roots">,
): McpToolOutput<"manage_roots"> {
  wf.project.workspace_roots ??= [];
  if (input.action === "list") {
    return {
      roots: wf.project.workspace_roots.map((root) => ({
        id: root.id,
        path: root.path,
        owner_persona: root.ownerPersona,
        ...(root.label ? { label: root.label } : {}),
      })),
    };
  }
  if (wf.caller === "agent") {
    const allowed = (wf.project.permissions ?? []).some(
      (row) => row.action === "manage_roots" && row.principal === "orchestrator",
    );
    if (!allowed) fail("permission_denied", "manage_roots requires edit permission.");
  }
  if (input.action === "add") {
    if (!input.path) fail("invalid_input", "path required for add");
    // Raw input first: POSIX resolve() collapses `//host/share` into `/host/share`.
    assertLocalRootPath(input.path);
    const path = resolve(input.path);
    // Sensitivity first: a blocked location reports permission_denied whether or not it exists.
    assertRootPathPolicy(path);
    let lstat: ReturnType<typeof lstatSync>;
    try {
      lstat = lstatSync(path);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") {
        fail("invalid_input", `Root path does not exist: ${path}`);
      }
      if (code === "EACCES" || code === "EPERM") {
        fail("permission_denied", `Root path cannot be accessed: ${path}`);
      }
      throw error;
    }
    if (lstat.isSymbolicLink()) {
      fail("permission_denied", `Root path must not be a symlink: ${path}`);
    }
    const stat = statSync(path);
    if (!stat.isDirectory()) {
      fail("invalid_input", `Root path must be a directory: ${path}`);
    }
    assertAllowedWorkspaceRoot(path);
    if (wf.project.workspace_roots.some((root) => samePath(root.path, path))) {
      fail("already_exists", "Root path already registered.");
    }
    if (input.persona) findPersona(wf.project, input.persona);
    wf.project.workspace_roots.push({
      id: newRootId(),
      path,
      ownerPersona: input.persona ?? null,
      ...(input.label ? { label: input.label } : {}),
    });
    wf.dirty();
  } else if (input.action === "remove") {
    const before = wf.project.workspace_roots.length;
    wf.project.workspace_roots = wf.project.workspace_roots.filter((root) => {
      if (input.root_id) return root.id !== input.root_id;
      if (input.path) return root.path !== resolve(input.path);
      return true;
    });
    if (wf.project.workspace_roots.length === before)
      fail("not_found", "Workspace root not found.");
    wf.dirty();
  }
  return {
    roots: wf.project.workspace_roots.map((root) => ({
      id: root.id,
      path: root.path,
      owner_persona: root.ownerPersona,
      ...(root.label ? { label: root.label } : {}),
    })),
  };
}

/**
 * Daftarkan daftar repo polyrepo ke `workspace_roots` melalui `manageRoots`.
 * Semua `ownerPersona` divalidasi lebih dulu terhadap persona nyata sebelum ada root yang ditambahkan.
 */
export function registerPolyrepoRoots(
  wf: WorkflowContext,
  roots: readonly { path: string; ownerPersona: string; label?: string }[],
): McpToolOutput<"manage_roots"> {
  if (wf.caller === "agent") {
    const allowed = (wf.project.permissions ?? []).some(
      (row) => row.action === "manage_roots" && row.principal === "orchestrator",
    );
    if (!allowed) fail("permission_denied", "manage_roots requires edit permission.");
  }
  for (const root of roots) {
    findPersona(wf.project, root.ownerPersona);
  }
  wf.project.workspace_roots ??= [];
  for (const root of roots) {
    assertLocalRootPath(root.path);
    const resolved = resolve(root.path);
    if (samePath(resolved, wf.root)) continue;
    if (wf.project.workspace_roots.some((existing) => samePath(existing.path, resolved))) continue;
    manageRoots(wf, {
      action: "add",
      path: root.path,
      persona: root.ownerPersona,
      ...(root.label ? { label: root.label } : {}),
    });
  }
  return manageRoots(wf, { action: "list" });
}

export async function getProjectContext(
  wf: WorkflowContext,
  input: Parsed<"get_project_context">,
  readyTasksFor: (
    input: { agent_alias?: string | undefined; role?: string | undefined },
    limit: number,
  ) => LocalTask[],
): Promise<McpToolOutput<"get_project_context">> {
  const compact = input.compact ?? true;
  const sectionSet = input.sections ? new Set<ContextSection>(input.sections) : null;
  const want = (section: ContextSection) => !sectionSet || sectionSet.has(section);

  const alias = input.agent_alias ?? wf.config.overrides?.default_agent_alias;
  const persona = want("persona") && alias ? findPersona(wf.project, alias) : undefined;
  const active =
    input.lease_id === undefined
      ? undefined
      : wf.project.tasks.find(
          (task) => task.lease?.repo === wf.repo && leaseMatches(task.lease.id, input.lease_id),
        );
  const epic =
    want("epic_summary") && active
      ? wf.project.epics.find((item) => item.id === active.epicId)
      : undefined;

  const recentHandoffs: NonNullable<McpToolOutput<"get_project_context">["recent_handoffs"]> = [];
  if (want("recent_handoffs")) {
    const recent = new Map<string, ReturnType<typeof dependencyHandoffs>[number]>();
    for (const task of active ? [active] : readyTasksFor(input, 5)) {
      for (const handoff of dependencyHandoffs(task, wf.tasks))
        recent.set(handoff.task_id, handoff);
    }
    for (const entry of [...recent.values()].slice(0, active ? undefined : 5)) {
      if (compact) {
        recentHandoffs.push({
          task_id: entry.task_id,
          title: entry.title,
          compact_handoff: {
            files_modified: entry.handoff_summary.files_modified,
            key_decisions: entry.handoff_summary.key_decisions,
            notes_for_next_agent: entry.handoff_summary.notes_for_next_agent,
          },
          ...(entry.integrated_commit ? { integrated_commit: entry.integrated_commit } : {}),
        });
      } else {
        recentHandoffs.push(entry);
      }
    }
  }

  const skills = want("skills")
    ? toSkillIndexEntries(
        (await discoverSkillCatalog(wf.root, { platforms: wf.config.platforms })).entries,
        wf.repo,
      )
    : undefined;
  const directivesList = want("directives")
    ? [...directives, ...(wf.config.overrides?.extra_rules ?? [])]
    : undefined;
  const projectReposList = want("project_repos") ? projectRepos(wf.project, wf.tasks) : undefined;
  const documents = want("documents")
    ? filterVisibleDocuments(wf.project.documents, input.include_archived)
        .map(recordIndex)
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.slug.localeCompare(b.slug))
    : undefined;
  const workspaceRoots = want("workspace_roots") ? workspaceRootSummaries(wf) : undefined;

  return {
    ...(want("project")
      ? {
          project: {
            id: wf.config.project_id,
            name: wf.config.project_name ?? (basename(wf.root) || wf.repo),
            repo_name: wf.repo,
            stack: wf.config.stack,
            layout: wf.config.layout,
          },
        }
      : {}),
    ...(directivesList && (!compact || directivesList.length > 0)
      ? { directives: directivesList }
      : {}),
    ...(persona ? { persona } : {}),
    ...(epic
      ? {
          epic_summary: resolveEpicSummaryText(epic, wf.project.tasks, compact ? 400 : 1000),
        }
      : {}),
    ...(skills && (!compact || skills.length > 0) ? { skills } : {}),
    ...(!compact || recentHandoffs.length > 0
      ? want("recent_handoffs")
        ? { recent_handoffs: recentHandoffs }
        : {}
      : {}),
    ...(projectReposList && (!compact || projectReposList.length > 0)
      ? { project_repos: projectReposList }
      : {}),
    ...(documents && (!compact || documents.length > 0) ? { documents } : {}),
    ...(workspaceRoots && (!compact || workspaceRoots.length > 0)
      ? { workspace_roots: workspaceRoots }
      : {}),
    ...(want("project") && wf.project.session_prefs?.locale
      ? { locale: wf.project.session_prefs.locale }
      : {}),
    ...(want("runtime") && wf.runtime ? { runtime: wf.runtime } : {}),
  };
}
