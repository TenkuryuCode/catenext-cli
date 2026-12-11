import { randomUUID } from "node:crypto";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  DEFAULT_ISOLATION_MAX_WORKTREES,
  EPIC_BRANCH_PREFIX,
  MCP_TOOLS,
  type McpToolOutput,
  resolveInplaceEpicBranch,
  resolveIsolationMode,
} from "@catenext/shared";
import { isMissingFile } from "../core/config.js";
import { unlinkWithRetry } from "../core/fs-retry.js";
import { isWithin, samePath } from "../core/paths.js";
import { assertConsistentProject, ensureProjectSeedDefaults } from "../db/consistency.js";
import { loadProject } from "../db/project-codec.js";
import { localCommit } from "../epic-run/git.js";
import {
  EPIC_CREATION_GUARD,
  ensureInplaceEpicBranch,
  epicReservationReason,
  lockEpicReservation,
  ownsEpicReservation,
  unlockEpicReservation,
} from "../worktrees/epic.js";
import { gitDir, resolveDefaultBaseRef, runGit } from "../worktrees/git-parsers.js";
import {
  assertCleanCheckout,
  assertGitVersion,
  createClaimWorktree,
  type EpicMarkerFile,
  ensureEpicWorktree,
  readGitWorktreeRegistrations,
  readManagedCheckout,
  runSetup,
  switchToBranch,
  switchToNewTaskBranch,
  WorktreeError,
} from "../worktrees/index.js";
import {
  assertEpicClaimWorktree,
  assertInplaceNoWorktree,
  type EpicClaimPlan,
  type PreparedEpicClaim,
  planEpicClaim,
  planInplaceEpicBranch,
  sameEpicClaimPlan,
} from "./claim.js";
import { withClaimBaseWarning } from "./claim-base-check.js";
import { fail, type Parsed, type ServiceContext } from "./types.js";

type ClaimOut = McpToolOutput<"claim_task">;
type ClaimInput = Parsed<"claim_task">;
type Run = (
  input: unknown,
  beforeClaim?: () => Promise<void>,
  epic?: PreparedEpicClaim,
) => Promise<ClaimOut>;

export type InplaceVerifyConflictSeverity = "none" | "soft" | "hard";
export type InplaceVerifyConflictCategory = "package_install" | "db_migration" | "unscoped_verify";

export interface InplaceVerifyConflictActiveTask {
  id: string;
  title?: string;
  verify_command?: string;
}

export interface InplaceVerifyConflict {
  severity: InplaceVerifyConflictSeverity;
  category?: InplaceVerifyConflictCategory;
  command?: string;
  conflicting_task_id?: string;
  reason?: string;
  warnings: string[];
}

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_INSTALL_SUBCOMMANDS = new Set([
  "install",
  "i",
  "ci",
  "add",
  "remove",
  "rm",
  "uninstall",
  "update",
  "up",
  "upgrade",
  "dedupe",
  "prune",
]);
const UNSCOPED_VERIFY_SCRIPTS = new Set([
  "test",
  "t",
  "test:all",
  "test:unit",
  "test:integration",
  "test:e2e",
  "build",
  "build:all",
  "typecheck",
  "check",
]);
const DB_MIGRATION_SCRIPT_RE =
  /^(?:[\w-]+:)?(?:db:(?:push|migrate|reset|seed|drop|sync)|migrate(?::[\w-]+)?)$/i;
const FILTER_FLAGS = new Set([
  "--filter",
  "-F",
  "--workspace",
  "--testNamePattern",
  "--testPathPattern",
  "--grep",
  "-t",
  "-g",
  "-k",
  "-m",
  "--project",
  "-p",
  "--package",
  "--bin",
  "--lib",
  "--test",
]);
const VALUE_FLAGS = new Set([
  ...FILTER_FLAGS,
  "-C",
  "--dir",
  "--prefix",
  "--config",
  "-c",
  "--reporter",
  "--cwd",
  "--env",
]);

function splitShellSubcommands(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function tokenizeSubcommand(subcommand: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < subcommand.length; i++) {
    const ch = subcommand.charAt(i);
    if (quote) {
      if (ch === quote && subcommand[i - 1] !== "\\") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function stripLeadingEnvAndWrappers(tokens: string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      idx++;
      continue;
    }
    if (token === "env" || token === "npx" || token === "pnpx" || token === "bunx") {
      idx++;
      while (idx < tokens.length && (tokens[idx] ?? "").startsWith("-")) {
        idx++;
      }
      continue;
    }
    if (
      PACKAGE_MANAGERS.has(token.toLowerCase()) &&
      (tokens[idx + 1] === "exec" || tokens[idx + 1] === "dlx")
    ) {
      idx += 2;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function parseArgsForTargets(args: string[]): { hasFilter: boolean; positionals: string[] } {
  let hasFilter = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      const [flag] = arg.split("=");
      if (flag && FILTER_FLAGS.has(flag)) hasFilter = true;
      if (flag && !arg.includes("=") && VALUE_FLAGS.has(flag)) {
        i++;
      }
      continue;
    }
    if (afterDoubleDash && arg.startsWith("-")) {
      const [flag] = arg.split("=");
      if (flag && FILTER_FLAGS.has(flag)) hasFilter = true;
      if (flag && !arg.includes("=") && VALUE_FLAGS.has(flag)) {
        i++;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { hasFilter, positionals };
}

function classifySubcommand(
  subcommand: string,
): { severity: "hard" | "soft"; category: InplaceVerifyConflictCategory } | undefined {
  const rawTokens = tokenizeSubcommand(subcommand);
  const tokens = stripLeadingEnvAndWrappers(rawTokens);
  if (tokens.length === 0) return undefined;

  const bin = (tokens[0] ?? "").toLowerCase();
  const rest = tokens.slice(1);
  const normalized = tokens.join(" ").toLowerCase();

  // Hard-conflict DB migration CLIs
  if (
    bin === "prisma" &&
    (rest[0]?.toLowerCase() === "migrate" ||
      (rest[0]?.toLowerCase() === "db" &&
        ["push", "seed", "reset", "execute"].includes(rest[1]?.toLowerCase() ?? "")))
  ) {
    return { severity: "hard", category: "db_migration" };
  }
  if (
    bin === "drizzle-kit" &&
    ["push", "migrate", "drop", "up"].includes(rest[0]?.toLowerCase() ?? "")
  ) {
    return { severity: "hard", category: "db_migration" };
  }
  if (
    /\b(?:knex\s+migrate|typeorm\s+migration:(?:run|revert)|sequelize(?:-cli)?\s+db:(?:migrate|seed|drop|create)|alembic\s+(?:upgrade|downgrade)|manage\.py\s+migrate|(?:rails|rake)\s+db:(?:migrate|reset|setup|drop|seed)|supabase\s+db\s+(?:push|reset)|flyway\s+migrate|liquibase\s+update|goose\s+(?:up|down|reset)|sqlx\s+migrate)\b/.test(
      normalized,
    )
  ) {
    return { severity: "hard", category: "db_migration" };
  }

  // Hard-conflict non-JS package managers
  if (
    /\b(?:pip3?\s+(?:install|uninstall)|poetry\s+(?:install|add|remove|update|lock)|uv\s+(?:sync|add|remove|lock|pip\s+install)|bundle\s+(?:install|update)|composer\s+(?:install|update|require|remove)|go\s+mod\s+(?:tidy|download)|cargo\s+(?:update|add|remove))\b/.test(
      normalized,
    )
  ) {
    return { severity: "hard", category: "package_install" };
  }

  // JS/TS package managers (pnpm, npm, yarn, bun)
  if (PACKAGE_MANAGERS.has(bin)) {
    let hasFilter = false;
    let subIdx = 0;
    while (subIdx < rest.length) {
      const arg = rest[subIdx] ?? "";
      if (!arg.startsWith("-")) break;
      const [flag] = arg.split("=");
      if (flag && FILTER_FLAGS.has(flag)) hasFilter = true;
      if (flag && !arg.includes("=") && VALUE_FLAGS.has(flag)) {
        subIdx += 2;
      } else {
        subIdx++;
      }
    }
    const firstCmd = rest[subIdx]?.toLowerCase();
    if (!firstCmd) {
      return bin === "yarn" ? { severity: "hard", category: "package_install" } : undefined;
    }
    if (PKG_INSTALL_SUBCOMMANDS.has(firstCmd)) {
      return { severity: "hard", category: "package_install" };
    }
    if (firstCmd === "audit" && rest[subIdx + 1]?.toLowerCase() === "fix") {
      return { severity: "hard", category: "package_install" };
    }

    const isRun = firstCmd === "run";
    const scriptName = isRun ? rest[subIdx + 1]?.toLowerCase() : firstCmd;
    const scriptArgs = isRun ? rest.slice(subIdx + 2) : rest.slice(subIdx + 1);
    if (!scriptName) return undefined;

    if (DB_MIGRATION_SCRIPT_RE.test(scriptName)) {
      return { severity: "hard", category: "db_migration" };
    }
    if (UNSCOPED_VERIFY_SCRIPTS.has(scriptName)) {
      const parsed = parseArgsForTargets(scriptArgs);
      if (!hasFilter && !parsed.hasFilter && parsed.positionals.length === 0) {
        return { severity: "soft", category: "unscoped_verify" };
      }
    }
    return undefined;
  }

  // Direct test/build runners
  if (bin === "vitest") {
    const args = rest[0]?.toLowerCase() === "run" ? rest.slice(1) : rest;
    const parsed = parseArgsForTargets(args);
    if (!parsed.hasFilter && parsed.positionals.length === 0) {
      return { severity: "soft", category: "unscoped_verify" };
    }
    return undefined;
  }
  if (bin === "jest" || bin === "pytest" || bin === "mocha" || bin === "tsc") {
    const parsed = parseArgsForTargets(rest);
    if (!parsed.hasFilter && parsed.positionals.length === 0) {
      return { severity: "soft", category: "unscoped_verify" };
    }
    return undefined;
  }
  if (bin === "turbo" && rest[0]?.toLowerCase() === "run") {
    const parsed = parseArgsForTargets(rest.slice(2));
    if (!parsed.hasFilter) {
      return { severity: "soft", category: "unscoped_verify" };
    }
    return undefined;
  }
  if (
    bin === "cargo" &&
    (rest[0]?.toLowerCase() === "test" || rest[0]?.toLowerCase() === "build")
  ) {
    const parsed = parseArgsForTargets(rest.slice(1));
    if (!parsed.hasFilter && parsed.positionals.length === 0) {
      return { severity: "soft", category: "unscoped_verify" };
    }
    return undefined;
  }
  if (bin === "go" && rest[0]?.toLowerCase() === "test") {
    const parsed = parseArgsForTargets(rest.slice(1));
    const unscopedPos =
      parsed.positionals.length === 0 || parsed.positionals.every((p) => p === "./...");
    if (!parsed.hasFilter && unscopedPos) {
      return { severity: "soft", category: "unscoped_verify" };
    }
    return undefined;
  }

  return undefined;
}

function classifyVerifyCommand(
  command: string | undefined,
): { severity: "hard" | "soft"; category: InplaceVerifyConflictCategory } | undefined {
  if (!command?.trim()) return undefined;
  let soft: { severity: "soft"; category: InplaceVerifyConflictCategory } | undefined;
  for (const sub of splitShellSubcommands(command)) {
    const match = classifySubcommand(sub);
    if (!match) continue;
    if (match.severity === "hard") return match;
    soft ??= { severity: "soft", category: match.category };
  }
  return soft;
}

/**
 * Classify shared-resource conflicts for parallel `isolation.mode: inplace` claims.
 * - Hard conflicts: package installs/lockfile mutations and DB migrations.
 * - Soft warnings: unscoped full test/build suites without a specific file/filter target.
 */
export function detectInplaceVerifyConflict(
  candidateCmd: string | undefined,
  activeTasks: readonly InplaceVerifyConflictActiveTask[],
): InplaceVerifyConflict {
  const firstActive = activeTasks[0];
  if (!firstActive) return { severity: "none", warnings: [] };

  const candidateMatch = classifyVerifyCommand(candidateCmd);
  if (candidateMatch?.severity === "hard") {
    const trimmed = candidateCmd?.trim() ?? "";
    const label =
      candidateMatch.category === "db_migration"
        ? "DB migration / schema mutation"
        : "package install / lockfile mutation";
    return {
      severity: "hard",
      category: candidateMatch.category,
      command: trimmed,
      conflicting_task_id: firstActive.id,
      reason: `Parallel inplace verify_command conflict (${label}): "${trimmed}" mutates shared workspace state while task ${firstActive.id} is active. Switch to isolation.mode: epic (worktree isolation) or run sequentially.`,
      warnings: [],
    };
  }

  for (const active of activeTasks) {
    const activeMatch = classifyVerifyCommand(active.verify_command);
    if (activeMatch?.severity === "hard") {
      const trimmed = active.verify_command?.trim() ?? "";
      const label =
        activeMatch.category === "db_migration"
          ? "DB migration / schema mutation"
          : "package install / lockfile mutation";
      return {
        severity: "hard",
        category: activeMatch.category,
        command: trimmed,
        conflicting_task_id: active.id,
        reason: `Parallel inplace verify_command conflict (${label}): active task ${active.id} runs "${trimmed}" which mutates shared workspace state. Switch to isolation.mode: epic (worktree isolation) or wait and run sequentially.`,
        warnings: [],
      };
    }
  }

  const warnings: string[] = [];
  let softCommand: string | undefined;
  let softTaskId: string | undefined;

  if (candidateMatch?.severity === "soft") {
    const trimmed = candidateCmd?.trim() ?? "";
    softCommand = trimmed;
    softTaskId = firstActive.id;
    warnings.push(
      `Parallel inplace verify_command warning: "${trimmed}" runs an unscoped full test/build suite alongside active task(s). Prefer a targeted test command (specific file or --filter) or switch to isolation.mode: epic for worktree isolation.`,
    );
  }

  for (const active of activeTasks) {
    const activeMatch = classifyVerifyCommand(active.verify_command);
    if (activeMatch?.severity === "soft") {
      const trimmed = active.verify_command?.trim() ?? "";
      softCommand ??= trimmed;
      softTaskId ??= active.id;
      warnings.push(
        `Parallel inplace verify_command warning: active task ${active.id} runs unscoped "${trimmed}". Prefer targeted test commands (specific file or --filter) or switch to isolation.mode: epic for worktree isolation.`,
      );
    }
  }

  if (warnings.length > 0) {
    return {
      severity: "soft",
      category: "unscoped_verify",
      command: softCommand,
      conflicting_task_id: softTaskId,
      warnings,
    };
  }

  return { severity: "none", warnings: [] };
}

function claimState(
  ctx: ServiceContext,
  project: ReturnType<typeof loadProject>,
  db: Parameters<typeof loadProject>[0],
) {
  return {
    config: ctx.config,
    db,
    now: Date.now(),
    project,
    repo: ctx.config.repo_name,
    tasks: new Map(project.tasks.map((task) => [task.id, task])),
  };
}

async function epicInventory(ctx: ServiceContext) {
  const [primary, ...linked] = await readGitWorktreeRegistrations(ctx.repoRoot);
  if (!primary || !samePath(primary.path, ctx.repoRoot)) {
    fail("worktree_create_failed", "Epic claims require config in the primary checkout.");
  }
  const managed = await Promise.all(
    linked.map(async (tree) => {
      const checkout = await readManagedCheckout(tree.path);
      const marker = checkout?.marker;
      return marker &&
        "kind" in marker &&
        marker.project_id === ctx.config.project_id &&
        marker.repo === ctx.config.repo_name &&
        samePath(checkout.primary, primary.path)
        ? { tree, marker }
        : undefined;
    }),
  );
  return { primary, linked, managed: managed.filter((entry) => entry !== undefined) };
}

async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissingFile(error)) return true;
    throw error;
  }
}

async function newEpicPath(
  root: string,
  requested: string | undefined,
  epicId: string,
  paths: string[],
) {
  const path = resolve(
    root,
    requested ?? join(dirname(root), `${basename(root)}-catenext-epic-${epicId}`),
  );
  const parent = await realpath(dirname(path)).catch(() => {
    throw new WorktreeError("Parent folder of the epic worktree path must exist.");
  });
  const target = join(parent, basename(path));
  if (paths.some((existing) => isWithin(target, existing) || isWithin(existing, target))) {
    throw new WorktreeError("Epic checkout must be outside registered worktrees.");
  }
  for (let dir = parent; ; dir = dirname(dir)) {
    if (!(await missing(join(dir, ".git")))) {
      throw new WorktreeError("Epic checkout must be outside other Git checkouts.");
    }
    if (dir === dirname(dir)) break;
  }
  return target;
}

/** True when `requested` (resolved from root) is a direct child of the primary's parent folder. */
async function siblingOfRepo(root: string, requested: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const [parent, repoParent] = await Promise.all([
    real(dirname(resolve(root, requested))),
    real(dirname(root)),
  ]);
  return samePath(parent, repoParent);
}

// Separate from SQLite: setup can run for minutes. Git's lock also protects against prune.
// Never infer a stale reservation from a missing lease: setup runs before the lease commit.

async function claimEpic(
  ctx: ServiceContext,
  input: ClaimInput,
  plan: EpicClaimPlan,
  beforeClaim: (() => Promise<void>) | undefined,
  run: Run,
): Promise<ClaimOut> {
  const root = ctx.repoRoot;
  await assertGitVersion(root);
  const session_id = input.worktree?.session_id ?? randomUUID();
  const branch = plan.branch;
  const cap = ctx.config.isolation?.max_worktrees ?? DEFAULT_ISOLATION_MAX_WORKTREES;
  let locked: string | undefined;
  let marker: EpicMarkerFile | undefined;
  const common = await gitDir(root, "--git-common-dir");
  const reason = epicReservationReason("claim");
  try {
    // Serializes cap/discovery and creating new reservations with the state writers. Do not
    // hold this lock during branch setup. The repo guard also survives an interrupted create.
    const checkout = await ctx.store.inspect(
      async (db) => {
        const project = loadProject(db, ctx.config.project_id);
        assertConsistentProject(project);
        ensureProjectSeedDefaults(project);
        const state = claimState(ctx, project, db);
        if (!sameEpicClaimPlan(plan, planEpicClaim(state, input))) {
          fail("worktree_changed", "Epic task reservation changed before checkout setup.");
        }
        const creationGuard = join(common, EPIC_CREATION_GUARD);
        // A process can die while Git is still writing the checkout. Fail closed until a human
        // inspects that reservation; do not reclaim the guard based on lease or PID alone.
        await writeFile(creationGuard, `${process.pid}\n`, { flag: "wx", mode: 0o600 }).catch(
          (error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") {
              fail(
                "epic_busy",
                "Epic checkout creation guard already exists. Inspect it before retrying.",
              );
            }
            throw error;
          },
        );
        try {
          const inventory = await epicInventory(ctx);
          const matches = inventory.managed.filter(({ marker }) => marker.epic_id === plan.epicId);
          if (matches.length > 1) fail("epic_busy", "Multiple managed checkouts match this epic.");
          const existing = matches[0];
          if (existing?.tree.locked) fail("epic_busy", "Epic checkout is locked.");
          if (
            existing?.tree.branch &&
            !existing.tree.branch.startsWith(`${EPIC_BRANCH_PREFIX}${plan.epicId}/`)
          ) {
            fail("checkout_dirty", "Epic checkout HEAD is outside its branch namespace.");
          }
          if (!existing && inventory.managed.length >= cap) {
            fail("epic_worktree_limit", `Epic worktree limit reached (${cap}).`);
          }
          const requested = input.worktree?.worktree_path;
          // F4: a caller-chosen epic path must sit next to the primary checkout.
          if (requested && !(await siblingOfRepo(root, requested))) {
            throw new WorktreeError(
              "Epic worktree_path must be a direct child of the repository's parent folder.",
            );
          }
          const path =
            existing?.tree.path ??
            (await newEpicPath(
              root,
              requested ?? plan.reservedPath,
              plan.epicId,
              [inventory.primary, ...inventory.linked].map(({ path }) => path),
            ));
          if (
            path.length > 1000 ||
            isWithin(path, root) ||
            isWithin(root, path) ||
            (requested && !samePath(resolve(root, requested), path)) ||
            (plan.reservedPath && !samePath(plan.reservedPath, path))
          ) {
            fail("worktree_changed", "Epic checkout path does not match its reservation.");
          }
          // F2: the marker (or, on first claim, the resolved default branch) is authoritative;
          // a caller base_branch may only restate it.
          const baseBranch =
            existing?.marker.base_branch ??
            (await resolveDefaultBaseRef(runGit, root, inventory.primary.branch))?.ref.replace(
              /^refs\/heads\//,
              "",
            );
          if (!baseBranch) throw new WorktreeError("Could not resolve a local base branch.");
          if (input.worktree?.base_branch && baseBranch !== input.worktree.base_branch) {
            fail(
              "worktree_changed",
              existing
                ? "Epic checkout base branch does not match its marker."
                : "Epic base branch must be the repository default branch.",
            );
          }
          assertEpicClaimWorktree(state, input.task_id, {
            session_id,
            branch,
            worktree_path: path,
          });
          // Revisions clear integrated_commit on the task; the committed approval event survives.
          const evidence = !existing
            ? db
                .prepare(`
            SELECT json_extract(e.detail_json, '$.integrated_commit.sha') AS sha
            FROM task_events e JOIN tasks t ON t.project_id = e.project_id AND t.id = e.task_id
            WHERE e.project_id = ? AND t.epic_id = ? AND e.event = 'approve'
              AND CASE WHEN json_valid(e.detail_json) THEN json_extract(e.detail_json, '$.integrated_commit.branch') END = ?
            ORDER BY e.id DESC LIMIT 1
          `)
                .get(ctx.config.project_id, plan.epicId, plan.integrationBranch)
            : undefined;
          const ensured = await ensureEpicWorktree(root, {
            config: ctx.config,
            epicId: plan.epicId,
            baseBranch,
            path,
            claimLockReason: reason,
            ...(typeof evidence?.sha === "string" ? { retainedIntegrationSha: evidence.sha } : {}),
          });
          if (!ensured.created) {
            await lockEpicReservation(root, ensured.path, reason);
          }
          locked = ensured.path;
          marker = ensured.marker;
          return { ...ensured, integrationSha: localCommit(root, ensured.integrationBranch) };
        } finally {
          await unlinkWithRetry(creationGuard);
        }
      },
      { lock: true },
    );
    if (!checkout) fail("not_found", "No existing project state for epic claim.");
    const { path, integrationBranch, integrationSha, created } = checkout;
    let taskSha: string;
    const existingTaskSha = await runGit(root, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ]).then(
      (out) => out.trim(),
      (error: unknown) => {
        if ((error as { code?: unknown }).code === 1) return undefined;
        throw error;
      },
    );
    if (plan.reserved || existingTaskSha === integrationSha) {
      // A failed claim may have left an unchanged branch. Never reuse an unreserved branch
      // that contains work or move its ref to make it match integration.
      taskSha = await switchToBranch(path, { branch, fromBranch: checkout.branch });
      if (!plan.reserved && taskSha !== integrationSha) {
        fail("worktree_changed", "Unreserved task branch changed during checkout.");
      }
    } else {
      taskSha = await switchToNewTaskBranch(path, {
        taskBranch: branch,
        integrationBranch,
        fromBranch: checkout.branch,
        integrationSha,
      });
    }
    const setup = await runSetup(path, {
      setup: ctx.config.setup,
      cache: ctx.config.cache,
      verify: ctx.config.verify,
    });
    const base_branch = checkout.marker.base_branch;
    const prepared: PreparedEpicClaim = {
      plan,
      worktree: {
        path,
        branch,
        base_branch,
        session_id,
        created,
        kind: "epic",
        epic_id: plan.epicId,
        integration_branch: integrationBranch,
        setup,
      },
    };
    return await run(
      {
        ...input,
        create_worktree: undefined,
        worktree: { branch, session_id, base_branch, worktree_path: path },
      },
      async () => {
        await beforeClaim?.();
        const inventory = await epicInventory(ctx);
        const matches = inventory.managed.filter(({ marker }) => marker.epic_id === plan.epicId);
        const entry = matches[0];
        if (
          matches.length !== 1 ||
          !entry?.tree.locked ||
          !samePath(entry.tree.path, path) ||
          JSON.stringify(entry.marker) !== JSON.stringify(checkout.marker) ||
          !(await ownsEpicReservation(path, common, reason))
        ) {
          fail("worktree_changed", "Epic checkout reservation changed during setup.");
        }
        if (inventory.managed.length > cap)
          fail("epic_worktree_limit", `Epic worktree limit exceeded (${cap}).`);
        await assertCleanCheckout(path, branch);
        if (localCommit(root, integrationBranch) !== integrationSha) {
          fail("integration_moved", "Integration branch moved during checkout setup.");
        }
        if (localCommit(root, branch) !== taskSha) {
          fail("worktree_changed", "Task branch moved during checkout setup.");
        }
      },
      prepared,
    );
  } catch (error) {
    if (error instanceof WorktreeError) fail("worktree_create_failed", error.message);
    throw error;
  } finally {
    if (locked && marker) {
      const checkout = await readManagedCheckout(locked);
      if (
        checkout &&
        samePath(checkout.primary, root) &&
        JSON.stringify(checkout.marker) === JSON.stringify(marker)
      ) {
        // Claim may already be committed. Never hide its lease token behind an unlock error.
        // A failed unlock remains fail-closed and requires manual inspection.
        await unlockEpicReservation(root, locked, common, reason);
      }
    }
  }
}

/**
 * Worktree-aware wrapper around the claim transaction (MCP and CLI share it).
 * - `inplace` mode: plain sequential claim on the root checkout's current branch; refuses worktree flags.
 * - `epic` mode: service-managed shared epic worktree.
 * - `create_worktree: true`: create a managed checkout + branch (same helper as
 *   `claim --create-worktree`), claim it, then write the local marker.
 * - otherwise: attach as before (the caller made the checkout) and echo it back.
 * Either way the response reports `worktree` so the caller knows where to `cd`.
 * Worktree leases never count against the single non-worktree lease slot (see claim.ts).
 */
export async function claimWithWorktree(
  ctx: ServiceContext,
  input: unknown,
  beforeClaim: (() => Promise<void>) | undefined,
  run: Run,
): Promise<ClaimOut> {
  const parsed = MCP_TOOLS.claim_task.input.safeParse(input);
  if (!parsed.success) return run(input, beforeClaim);
  const wt = parsed.data.worktree;
  const mode = parsed.data.isolation ?? resolveIsolationMode(ctx.config);
  if (mode === "inplace") {
    assertInplaceNoWorktree(mode, parsed.data);
    if (resolveInplaceEpicBranch(ctx.config)) {
      const plan = await ctx.store.read(ctx.config.project_id, (project, db) =>
        planInplaceEpicBranch(claimState(ctx, project, db), parsed.data),
      );
      if (plan) {
        return run(parsed.data, async () => {
          await beforeClaim?.();
          await ensureInplaceEpicBranch(ctx.repoRoot, plan.epicId);
        });
      }
    }
    return run(parsed.data, beforeClaim);
  }
  if (mode === "epic" || parsed.data.create_worktree) {
    const plan = await ctx.store.read(ctx.config.project_id, (project, db) =>
      planEpicClaim(claimState(ctx, project, db), parsed.data),
    );
    if (plan) return claimEpic(ctx, parsed.data, plan, beforeClaim, run);
  }
  if (!wt) return run(parsed.data, beforeClaim);
  if (wt.branch.startsWith(EPIC_BRANCH_PREFIX)) {
    fail("reserved_branch", "Epic task branches require service-managed epic checkout setup.");
  }
  if (!parsed.data.create_worktree) {
    const worktreePath = wt.worktree_path;
    if (!worktreePath) return run(parsed.data, beforeClaim);
    const out = await run(parsed.data, async () => {
      await beforeClaim?.();
      const checkout = await readManagedCheckout(resolve(ctx.repoRoot, worktreePath));
      if (checkout && "kind" in checkout.marker) {
        fail("reserved_branch", "Task-mode claims cannot attach to an epic checkout.");
      }
    });
    return withClaimBaseWarning(
      {
        ...out,
        worktree: {
          path: worktreePath,
          branch: wt.branch,
          ...(wt.base_branch ? { base_branch: wt.base_branch } : {}),
          session_id: wt.session_id,
          created: false,
        },
      },
      worktreePath,
    );
  }
  let checkout: Awaited<ReturnType<typeof createClaimWorktree>>;
  try {
    checkout = await createClaimWorktree(
      ctx.repoRoot,
      ctx.repoRoot,
      ctx.config,
      parsed.data.task_id,
      wt.session_id,
      { branch: wt.branch, base: wt.base_branch, path: wt.worktree_path },
    );
  } catch (error) {
    if (error instanceof WorktreeError) fail("worktree_create_failed", error.message);
    throw error;
  }
  const { branch, base_branch, worktree_path, session_id } = checkout.marker;
  const attached = { session_id, branch, base_branch, worktree_path };
  const mark = () =>
    checkout.mark().then(
      () => true,
      () => false,
    );
  let out: ClaimOut;
  try {
    out = await run(
      { ...parsed.data, create_worktree: undefined, worktree: attached },
      async () => {
        await checkout.validate();
        await beforeClaim?.();
      },
    );
  } catch (error) {
    // Keep the checkout (it may hold work); mark it so prune does not treat it as orphaned.
    await mark();
    if (error instanceof WorktreeError) fail("worktree_changed", error.message);
    throw error;
  }
  await mark();
  return withClaimBaseWarning(
    {
      ...out,
      worktree: { path: worktree_path, branch, base_branch, session_id, created: true },
    },
    worktree_path,
  );
}
