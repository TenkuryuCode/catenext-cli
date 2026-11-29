import { configuredPlatforms, stateFilePath } from "../core/config.js";
import { doctorClaudeSettings } from "../platforms/claude-code/verify.js";
import { inspectLocalSkills, inspectOnboardingArtifacts } from "../verify/artifacts.js";
import { formatNextFixTips } from "../verify/format.js";
import {
  artifactFinding,
  checkVersion,
  checkWorktrees,
  collectDoctorFixLines,
  loadDoctorProject,
  skillFinding,
} from "./checks.js";
import { type DoctorReport, finding } from "./format.js";
import { checkMcp } from "./mcp.js";
import { checkSqlite } from "./sqlite.js";

export {
  type DoctorReport,
  type Finding,
  formatDoctorReport,
  type Status,
} from "./format.js";

export async function runDoctor(options: {
  cwd?: string;
  fix?: boolean;
  version: string;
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
    ...(await checkSqlite(stateFilePath(root, config), options.fix === true)),
    await checkWorktrees(root),
    ...(await checkMcp(root, platforms)),
    ...(platforms.includes("claude-code") ? await doctorClaudeSettings(root) : []),
    await checkVersion(root, options.version),
    ...skillLines.map(skillFinding),
    ...artifactLines.map(artifactFinding),
  ];
  const nextFix = formatNextFixTips(
    collectDoctorFixLines([...skillLines, ...artifactLines], checks),
  );
  return {
    ok: !checks.some(({ status }) => status === "error" || status === "warning"),
    checks,
    nextFix,
  };
}
