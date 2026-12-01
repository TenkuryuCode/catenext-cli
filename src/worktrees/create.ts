import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type CatenextConfig, ClaimTaskInput } from "@catenext/shared";
import { z } from "zod";
import { isMissingFile } from "../core/config.js";
import {
  canonical,
  contains,
  git,
  gitDir,
  line,
  readGitWorktreeRegistrations,
  samePath,
} from "./git-parsers.js";
import { type CreateWorktreeOptions, WorktreeError } from "./types.js";

const MARKER = "catenext-worktree.json";
const markerSchema = z.strictObject({
  project_id: z.uuid(),
  repo: z.string().min(1),
  ...ClaimTaskInput.shape.worktree.unwrap().required().shape,
  task_id: z.uuid(),
});

export type Marker = z.output<typeof markerSchema>;

/** Only use Git admin data belonging to this exact linked checkout, never files in its working tree. */
export async function linkedAdmin(path: string, common: string): Promise<string> {
  const [admin, checkoutCommon, top] = await Promise.all([
    gitDir(path, "--absolute-git-dir"),
    gitDir(path, "--git-common-dir"),
    git(path, "rev-parse", "--show-toplevel"),
  ]);
  if (
    !samePath(dirname(admin), join(common, "worktrees")) ||
    !samePath(common, checkoutCommon) ||
    !samePath(await realpath(line(top)), path)
  ) {
    throw new WorktreeError("Identitas worktree Git tidak cocok.");
  }
  return admin;
}

export async function readMarker(admin: string, path: string, branch: string | null) {
  try {
    const file = join(admin, MARKER);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return null;
    const result = markerSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return result.success &&
      result.data.branch === branch &&
      samePath(result.data.worktree_path, path) &&
      isAbsolute(result.data.worktree_path)
      ? result.data
      : null;
  } catch {
    return null;
  }
}

async function resolveManagedCheckout<T>(
  path: string,
  read: (admin: string, root: string, branch: string | null) => Promise<T | null>,
) {
  try {
    const root = await realpath(path);
    const [primary, ...linked] = await readGitWorktreeRegistrations(root);
    if (!primary) return null;
    const tree = linked.find((entry) => samePath(entry.path, root));
    if (!tree) return null;
    const admin = await linkedAdmin(root, await gitDir(root, "--git-common-dir"));
    const marker = await read(admin, root, tree.branch);
    return marker ? { primary: await realpath(primary.path), marker } : null;
  } catch {
    return null;
  }
}

/** Resolve only branch-matched, per-task checkouts created by `claim --create-worktree`. */
export function readManagedWorktree(path: string) {
  return resolveManagedCheckout(path, readMarker);
}

/** Resolve task or epic checkouts for shared CLI/MCP state discovery. */
export function readManagedCheckout(path: string) {
  return resolveManagedCheckout(path, async (admin, root, branch) => {
    const task = await readMarker(admin, root, branch);
    if (task) return task;
    // Epic markers describe the linked checkout, independent of its current HEAD.
    const { readEpicMarker } = await import("./epic.js");
    return readEpicMarker(admin, root);
  });
}

async function checkBranch(cwd: string, name: string, label: string) {
  // Shared claim validation limits syntax; check-ref-format also rejects malformed Git refs.
  const schema = ClaimTaskInput.shape.worktree.unwrap().shape.branch;
  if (schema.safeParse(name).success) {
    try {
      await git(cwd, "check-ref-format", `refs/heads/${name}`);
      return;
    } catch {
      // Invalid Git ref.
    }
  }
  throw new WorktreeError(`${label} tidak valid.`);
}

async function defaultBase(root: string): Promise<string> {
  const remoteHead = await git(root, "symbolic-ref", "refs/remotes/origin/HEAD").catch(() => "");
  const prefix = "refs/remotes/origin/";
  const upstream = line(remoteHead).startsWith(prefix) ? line(remoteHead).slice(prefix.length) : "";
  for (const name of new Set([upstream, "main", "master"])) {
    if (!name) continue;
    if (await git(root, "show-ref", "--verify", `refs/heads/${name}`).catch(() => null))
      return name;
  }
  throw new WorktreeError("Tidak bisa mendeteksi base branch lokal; isi --base <branch>.");
}

async function requireMissing(path: string, message: string) {
  try {
    await lstat(path);
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
  throw new WorktreeError(message);
}

/** Validate and create a new checkout without switching branches in the calling checkout. */
export async function createClaimWorktree(
  root: string,
  cwd: string,
  config: Pick<CatenextConfig, "project_id" | "repo_name">,
  taskId: string,
  sessionId: string,
  options: CreateWorktreeOptions,
) {
  const [primary, ...linked] = await readGitWorktreeRegistrations(cwd);
  if (!primary || !samePath(await realpath(primary.path), await realpath(root))) {
    throw new WorktreeError(
      "Pembuatan worktree otomatis memerlukan config di root worktree utama.",
    );
  }
  const primaryPath = await realpath(primary.path);
  const branch = options.branch ?? `catenext/${taskId}`;
  await checkBranch(primaryPath, branch, "--branch");
  if (["main", "master"].includes(branch)) throw new WorktreeError("Pilih branch kerja baru.");

  // Only use local branches as a base. Resolve to a commit so a tag or path cannot shadow the ref.
  const base = options.base ?? (await defaultBase(primaryPath));
  await checkBranch(primaryPath, base, "--base");
  let commit: string;
  try {
    commit = line(await git(primaryPath, "rev-parse", "--verify", `refs/heads/${base}^{commit}`));
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error("Invalid commit");
  } catch {
    throw new WorktreeError("--base harus menunjuk ke branch lokal dengan commit.");
  }

  const requested =
    options.path ?? join(dirname(primaryPath), `${basename(primaryPath)}-catenext-${taskId}`);
  if (!requested.trim() || Array.from(requested).some((char) => char < " " || char === "\x7f")) {
    throw new WorktreeError("--path tidak valid.");
  }
  const target = resolve(primaryPath, requested);
  let parent: string;
  try {
    parent = await realpath(dirname(target));
    if (!(await lstat(parent)).isDirectory()) throw new Error("Not a directory");
  } catch {
    throw new WorktreeError("Folder induk --path harus sudah ada.");
  }
  const path = join(parent, basename(target));
  const knownPaths = await Promise.all([primary, ...linked].map((tree) => canonical(tree.path)));
  if (knownPaths.some((known) => contains(known, path) || contains(path, known))) {
    throw new WorktreeError("--path harus di luar worktree yang sudah terdaftar.");
  }
  // Refuse destinations within other repositories (including unregistered linked checkouts).
  for (let dir = parent; ; dir = dirname(dir)) {
    await requireMissing(join(dir, ".git"), "--path harus di luar checkout Git lain.");
    if (dir === dirname(dir)) break;
  }
  await requireMissing(path, "--path harus belum ada.");
  const marker = markerSchema.safeParse({
    branch,
    base_branch: base,
    worktree_path: path,
    session_id: sessionId,
    project_id: config.project_id,
    repo: config.repo_name,
    task_id: taskId,
  });
  if (!marker.success) throw new WorktreeError("Metadata worktree tidak valid.");

  try {
    // -b, never -B: an existing branch is not moved or reused.
    await git(primaryPath, "worktree", "add", "-b", branch, "--", path, commit);
  } catch {
    throw new WorktreeError("Git gagal membuat worktree. Pastikan branch dan path belum dipakai.");
  }
  const common = await gitDir(primaryPath, "--git-common-dir");
  const admin = await linkedAdmin(path, common);
  const identity = await lstat(admin);
  const validate = async () => {
    try {
      const [, ...currentLinked] = await readGitWorktreeRegistrations(primaryPath);
      const tree = currentLinked.find((entry) => samePath(entry.path, path));
      if (tree?.branch !== branch || tree.prunable || !samePath(await realpath(path), path)) {
        throw new Error("Checkout changed");
      }
      if (!samePath(await linkedAdmin(path, common), admin)) throw new Error("Git admin changed");
      const current = await lstat(admin);
      if (current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error("Checkout replaced");
      }
    } catch {
      throw new WorktreeError("Checkout baru telah berubah atau hilang; task tidak diklaim.");
    }
  };
  return {
    marker: marker.data,
    validate,
    // Called after claim settles: prune cannot see a halfway-created worktree as eligible.
    mark: async () => {
      await validate();
      await writeFile(join(admin, MARKER), JSON.stringify(marker.data), {
        flag: "wx",
        mode: 0o600,
      });
    },
  };
}
