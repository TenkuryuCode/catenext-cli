import type { CatenextConfig } from "@catenext/shared";
import { CONFIG_PATH, findProjectRoot, parseConfig } from "../core/config.js";
import {
  findUnknownFolderOwners,
  formatUnknownFolderOwners,
  readProjectPersonas,
} from "../init/answers.js";
import { readRepoFile } from "../init/repo-files.js";
import type { CheckLine } from "../verify/format.js";
import { readGitWorktreeRegistrations } from "../worktrees/git-parsers.js";
import { type Finding, finding, type Status } from "./format.js";

const ARTIFACT_OK: Record<string, string> = {
  "artifacts.master": "CATENEXT.md master prompt is present.",
  "artifacts.agents": "AGENTS.md contains the Catenext orchestrator block.",
};

const ARTIFACT_WARN: Record<string, string> = {
  "artifacts.master": "CATENEXT.md is missing or not Catenext-managed.",
  "artifacts.agents": "AGENTS.md is missing the Catenext orchestrator block.",
};

function artifactPath(label: string): string | undefined {
  const idx = label.indexOf(": ");
  return idx === -1 ? undefined : label.slice(idx + 2);
}

export function artifactFinding(line: CheckLine): Finding {
  const id = line.id ?? "artifacts";
  const path = artifactPath(line.label);
  if (id === "stubs.claude.tools") {
    return line.ok
      ? finding(id, "ok", "Claude Code stub disallowedTools frontmatter is up to date.", path)
      : finding(
          id,
          "warning",
          line.hint ??
            "Stale Claude Code stub disallowedTools frontmatter. Run catenext sync --fix.",
          path,
        );
  }
  if (line.ok) {
    const message =
      ARTIFACT_OK[id] ??
      (id.startsWith("artifacts.entry.")
        ? "Platform entry pointer is present."
        : id.includes("orchestrator")
          ? "Orchestrator stub is present."
          : "Persona stub is present.");
    return finding(id, "ok", message, path);
  }
  const message =
    ARTIFACT_WARN[id] ??
    (id.startsWith("artifacts.entry.")
      ? "Platform entry pointer is missing or not Catenext-managed."
      : id.includes("orchestrator")
        ? "Orchestrator stub is missing or not Catenext-managed."
        : "Persona stub is missing or not Catenext-managed.");
  return finding(id, "warning", message, path);
}

export function skillFinding(line: CheckLine): Finding {
  const id = line.id ?? "skills";
  const path = artifactPath(line.label);
  if (line.ok) {
    const count = line.label.replace(/^Skill lokal valid: /, "");
    return finding(id, "ok", `Local skills are valid (${count}).`, path);
  }
  return finding(id, "warning", line.hint ?? "Invalid local skill.", path);
}

function mcpFixKey(message: string): CheckLine["fixKey"] | undefined {
  if (message.includes("sync --fix")) return "sync-fix";
  if (message.includes("entry missing")) return "init";
  if (message.includes("sync --dry-run")) return "sync";
  return undefined;
}

export function collectDoctorFixLines(fixLines: CheckLine[], checks: Finding[]): CheckLine[] {
  const lines = fixLines.filter((line) => !line.ok);
  for (const { id, status, message } of checks) {
    if (
      (status !== "warning" && status !== "error") ||
      id.startsWith("artifacts.") ||
      id.startsWith("skills.")
    ) {
      continue;
    }
    const fixKey = mcpFixKey(message);
    if (fixKey) lines.push({ ok: false, label: id, fixKey });
  }
  return lines;
}

export async function checkWorktrees(root: string): Promise<Finding> {
  const id = "git.worktrees";
  try {
    // Full lifecycle inventory opens the live SQLite DB, which can create WAL sidecars.
    // Doctor reports Git registrations only, independent of SQLite availability or schema.
    const trees = await readGitWorktreeRegistrations(root);
    const count = trees.filter(({ prunable }) => prunable).length;
    return count > 0
      ? finding(
          id,
          "warning",
          `Git reports ${count} prunable worktree registration(s). This is separate from managed cleanup eligibility; doctor never prunes. Review with git worktree list --porcelain.`,
        )
      : finding(id, "ok", "Git reports no prunable worktree registrations.");
  } catch {
    return finding(
      id,
      "skipped",
      "Cannot list Git worktrees. Check Git availability and repository access.",
    );
  }
}

const RELEASE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function exactRelease(value: unknown): value is string {
  return typeof value === "string" && value.length <= 80 && RELEASE.test(value);
}

/** Compare the running build to a project-owned Catenext manifest or exact npm dependency. */
export async function checkVersion(root: string, version: string): Promise<Finding> {
  const id = "cli.version";
  for (const path of ["apps/cli/package.json", "package.json"]) {
    const check = (status: Status, message: string) => finding(id, status, message, path);
    try {
      const source = await readRepoFile(root, path);
      if (source === null) continue;
      const manifest: unknown = JSON.parse(source);
      if (!manifest || typeof manifest !== "object") continue;
      let expected: unknown;
      if ("name" in manifest && manifest.name === "catenext") {
        expected = "version" in manifest ? manifest.version : undefined;
        if (!exactRelease(expected))
          return check("warning", "Project Catenext manifest has no valid release version.");
      } else if (path === "package.json") {
        for (const key of ["devDependencies", "dependencies"] as const) {
          const deps: unknown = (manifest as Record<string, unknown>)[key];
          if (
            deps &&
            typeof deps === "object" &&
            "catenext" in deps &&
            exactRelease(deps.catenext)
          ) {
            expected = deps.catenext;
            break;
          }
        }
      }
      if (!exactRelease(expected)) continue;
      if (version === "0.0.0-dev" || !exactRelease(version)) {
        return check(
          "skipped",
          "Running a development CLI. Build Catenext and run doctor using the built executable to compare versions.",
        );
      }
      return version === expected
        ? check("ok", "Running CLI matches the project's declared Catenext version.")
        : check(
            "warning",
            "Running CLI differs from the project's declared Catenext version. Compare catenext --version and use the matching build.",
          );
    } catch {
      return check(
        "skipped",
        "Cannot read project package metadata. Verify package.json and the running Catenext build.",
      );
    }
  }
  return finding(
    id,
    "skipped",
    "Project does not pin a Catenext version. Compare catenext --version with the version required by your team.",
  );
}

/** folder_map owners must be registered personas (snapshot read; never opens live SQLite). */
export async function checkFolderMapPersonas(
  root: string,
  config: CatenextConfig,
): Promise<Finding> {
  const id = "config.folder_map";
  const folderMap = config.project_context?.folder_map ?? [];
  if (!folderMap.length) return finding(id, "ok", "No folder_map owners to validate.", CONFIG_PATH);
  const known = await readProjectPersonas(root, config, { snapshotOnly: true });
  if (!known?.length)
    return finding(
      id,
      "skipped",
      "Cannot read registered personas (state busy or not seeded). Run `catenext validate`.",
      CONFIG_PATH,
    );
  const unknown = findUnknownFolderOwners(folderMap, known);
  return unknown.length
    ? finding(id, "error", formatUnknownFolderOwners(unknown, known), CONFIG_PATH)
    : finding(id, "ok", "folder_map owners are registered personas.", CONFIG_PATH);
}

export {
  checkArchitectureBoundaries,
  checkCodeSize,
  checkFolderMapOwnership,
  DEFAULT_MAX_CLASS_LINES,
  DEFAULT_MAX_FILE_LINES,
} from "./guardrails.js";

export async function loadDoctorProject(cwd: string | undefined) {
  const root = await findProjectRoot(cwd);
  if (!root) return null;
  return { root, config: parseConfig((await readRepoFile(root, CONFIG_PATH)) ?? "") };
}
