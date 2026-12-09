import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  PROCESS_TABLE_UNREADABLE,
  type ProcessTableResult,
  readProcessTable,
} from "../commands/approval-host.js";
import { type ResolveBinOptions, resolveBin } from "../core/bin-resolve.js";
import { configuredPlatforms, stateFilePath } from "../core/config.js";
import type { WinAclProbe } from "../db/open.js";
import { antigravityArtifactFinding, doctorAntigravity } from "../platforms/antigravity/verify.js";
import { doctorClaudeSettings } from "../platforms/claude-code/verify.js";
import { inspectLocalSkills, inspectOnboardingArtifacts } from "../verify/artifacts.js";
import { formatNextFixTips } from "../verify/format.js";
import {
  artifactFinding,
  checkArchitectureBoundaries,
  checkCodeSize,
  checkFolderMapOwnership,
  checkFolderMapPersonas,
  checkVersion,
  checkWorktrees,
  collectDoctorFixLines,
  loadDoctorProject,
  skillFinding,
} from "./checks.js";
import { checkDeep, type DeepProbe } from "./deep.js";
import { type DoctorReport, type Finding, finding } from "./format.js";
import { checkMcp } from "./mcp.js";
import { checkSqlite } from "./sqlite.js";

export { type DeepProbe, defaultDeepProbe } from "./deep.js";
export {
  type DoctorReport,
  type Finding,
  formatDoctorReport,
  type Status,
} from "./format.js";

const run = promisify(execFile);

/** Host probes for win32 diagnostics; injectable so tests need no real Windows. */
export type PlatformProbe = {
  /** stdout of a command, or null when it cannot be run (never throws). */
  exec: (file: string, args: string[], cwd?: string) => Promise<string | null>;
  nodeVersion: string;
  /** Process-table read used by the approval gate; absent = not probed (tests). */
  processTable?: () => ProcessTableResult;
  /** PATH lookup overrides forwarded to `resolveBin` (tests simulate a Windows PATH). */
  bin?: Pick<ResolveBinOptions, "env" | "isExecutable" | "processCwd" | "realpath">;
};

const defaultProbe: PlatformProbe = {
  exec: (file, args, cwd) =>
    run(file, args, { cwd, timeout: 5000, windowsHide: true }).then(
      ({ stdout }) => stdout.trim(),
      () => null,
    ),
  nodeVersion: process.version,
  processTable: () => readProcessTable("win32"),
};

/** Windows-specific degradations; empty on other platforms. */
export async function checkWin32(
  root: string,
  platform: NodeJS.Platform = process.platform,
  probe: PlatformProbe = defaultProbe,
): Promise<Finding[]> {
  if (platform !== "win32") return [];
  const out: Finding[] = [finding("win32.node", "ok", `Node ${probe.nodeVersion}.`)];
  if (probe.processTable && probe.processTable() === PROCESS_TABLE_UNREADABLE) {
    out.push(
      finding(
        "win32.process-table",
        "warning",
        "Windows: the process table (CIM Win32_Process via PowerShell) is unreadable; approval prompts fail closed and cannot be confirmed from this shell.",
      ),
    );
  }
  // Only absolute PATH binaries are probed: a git.exe/rg.exe planted in the repo or cwd never runs.
  const binOptions: ResolveBinOptions = { ...probe.bin, platform, cwd: root, exclude: [root] };
  const git = resolveBin("git", binOptions);
  const gitVersion = git ? await probe.exec(git, ["--version"]) : null;
  out.push(
    git && gitVersion
      ? finding("win32.git", "ok", `${gitVersion} (${git})`)
      : finding(
          "win32.git",
          "error",
          git
            ? `git at ${git} did not answer --version.`
            : "git is not available on PATH (the repo and working directory are never searched).",
        ),
  );
  if (git && gitVersion) {
    const longpaths = await probe.exec(git, ["config", "--get", "core.longpaths"], root);
    out.push(
      longpaths === "true"
        ? finding("win32.longpaths", "ok", "git core.longpaths is enabled.")
        : finding(
            "win32.longpaths",
            "warning",
            "git core.longpaths is not enabled; deep worktree paths may exceed 260 characters. Run: git config --global core.longpaths true",
          ),
    );
  }
  const rg = resolveBin("rg", binOptions);
  const hasRg = rg !== null && (await probe.exec(rg, ["--version"])) !== null;
  const grep = hasRg ? null : resolveBin("grep", binOptions);
  const hasGrep = grep !== null && (await probe.exec(grep, ["--version"])) !== null;
  out.push(
    hasRg
      ? finding("win32.search", "ok", `rg found (${rg}).`)
      : finding(
          "win32.search",
          "skipped",
          hasGrep
            ? "rg not found; using grep for search (optional)."
            : "Neither rg nor grep on PATH; using the slower built-in search fallback (optional: install ripgrep).",
        ),
  );
  return out;
}

export async function runDoctor(options: {
  cwd?: string;
  fix?: boolean;
  /** Ping third-party MCP servers, check hooks and AGENTS.md references (bounded timeouts). */
  deep?: boolean;
  deepProbe?: DeepProbe;
  version: string;
  platform?: NodeJS.Platform;
  probe?: PlatformProbe;
  /** Injectable win32 ACL probe forwarded to the state-file checks (tests). */
  aclProbe?: WinAclProbe;
  /** Injectable home directory for global platform checks (tests never touch real `$HOME`). */
  homeDir?: string;
}): Promise<DoctorReport> {
  const id = "project.config";
  const project = await loadDoctorProject(options.cwd).catch(() => undefined);
  if (!project)
    return {
      ok: false,
      checks: [
        finding(
          id,
          "error",
          project === null
            ? "No .catenext/config.yaml found. Run doctor inside an initialized project."
            : "Cannot read or validate .catenext/config.yaml. Check access, format, and CLI compatibility.",
        ),
      ],
      nextFix: formatNextFixTips([
        { ok: false, label: id, fixKey: project === null ? "init" : undefined },
      ]),
    };
  const { root, config } = project;
  const platforms = configuredPlatforms(config);
  const skillLines = await inspectLocalSkills(root);
  // Snapshot persona reads avoid opening live SQLite (doctor must not create -shm).
  const artifactLines = await inspectOnboardingArtifacts(root, config, platforms, {
    personaStubs: "snapshot",
  });
  const checks = [
    finding(id, "ok", "Project config is readable and valid."),
    ...(config.approval?.mode === "chat"
      ? [
          finding(
            "approval.chat_mode",
            "warning",
            "Chat approval mode (MCP elicitation) is enabled; an agent running its own MCP client or bypass/auto mode can bypass interactive confirmation. Run `catenext approval mode terminal` to revert.",
          ),
        ]
      : []),
    ...(await checkSqlite(stateFilePath(root, config), options.fix === true, {
      platform: options.platform,
      aclProbe: options.aclProbe,
    })),
    await checkWorktrees(root),
    await checkFolderMapPersonas(root, config),
    await checkFolderMapOwnership(root, config),
    await checkArchitectureBoundaries(root),
    await checkCodeSize(root),
    ...(await checkMcp(root, platforms, options.platform)),
    ...(platforms.includes("claude-code") ? await doctorClaudeSettings(root) : []),
    ...(platforms.includes("antigravity")
      ? await doctorAntigravity(root, { homeDir: options.homeDir })
      : []),
    await checkVersion(root, options.version),
    ...(await checkWin32(root, options.platform, options.probe)),
    ...skillLines.map(skillFinding),
    ...artifactLines.map((line) => antigravityArtifactFinding(line) ?? artifactFinding(line)),
    ...(options.deep ? await checkDeep(root, options.deepProbe) : []),
  ].map(({ fix, ...rest }) => (options.fix && fix ? { ...rest, fix } : rest));
  const nextFix = formatNextFixTips(
    collectDoctorFixLines([...skillLines, ...artifactLines], checks),
  );
  return {
    ok: !checks.some(({ status }) => status === "error" || status === "warning"),
    checks,
    nextFix,
  };
}
