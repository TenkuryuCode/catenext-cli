import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { type CatenextConfig, type PlatformId, TASK_EVENT_ACTOR } from "@catenext/shared";
import { configuredPlatforms, isMissingFile, stateFilePath } from "../core/config.js";
import {
  describeBroadPrincipals,
  inspectWin32Acl,
  type StateAclKind,
  type StatePermissionOptions,
  win32AclRemediation,
} from "../db/open.js";
import {
  findUnknownFolderOwners,
  formatUnknownFolderOwners,
  readProjectPersonas,
} from "../init/answers.js";
import { entryIsStale } from "../init/maintenance.js";
import {
  adapterServerKeys,
  entryMatchesRoot,
  entryPlatform,
  entryRole,
  inspectMcp,
  MCP_SERVER_KEYS,
  McpConfigError,
  selectedAdapters,
  WINDSURF_UNSUPPORTED,
} from "../init/mcp-config.js";
import { readRepoFile } from "../init/repo-files.js";
import { verifyAntigravity } from "../platforms/antigravity/verify.js";
import { verifyClaudeSettings } from "../platforms/claude-code/verify.js";
import { APPROVAL_EVENTS, verifyApprovalState } from "./approval-state.js";
import { inspectLocalSkills, inspectOnboardingArtifacts } from "./artifacts.js";
import type { CheckLine } from "./format.js";

export { inspectLocalSkills, inspectOnboardingArtifacts } from "./artifacts.js";
export { type CheckLine, formatChecks, formatNextFixTips, NEXT_FIX_TIPS } from "./format.js";

const MISSING_PLATFORM_HINT =
  "Entri tanpa --platform (konfigurasi lama). Jalankan `catenext sync --fix` untuk menambahkannya.";

/**
 * win32 stand-in for the 0600 check: warn (never fail) when the state file or its directory
 * grants access beyond the current user, SYSTEM and Administrators.
 */
function win32AclLines(state: string, perm: StatePermissionOptions): CheckLine[] {
  const targets: Array<[StateAclKind, string, string]> = [
    ["file", state, "ACL file state (Windows)"],
    ["directory", dirname(state), "ACL folder state (Windows)"],
  ];
  return targets.map(([kind, target, label]) => {
    const report = inspectWin32Acl(target, kind, perm.aclProbe);
    if (report.status === "ok") return { id: `state.acl.${kind}`, ok: true, label };
    const hint =
      report.status === "broad"
        ? `Akses lebih luas dari pemilik/SYSTEM/Administrators: ${describeBroadPrincipals(report.principals)}. Perbaiki (cmd.exe): ${win32AclRemediation(target, kind, report.user)}`
        : `ACL tidak bisa diperiksa dengan icacls. Periksa manual: icacls "${target}"`;
    return { id: `state.acl.${kind}`, ok: true, warn: true, label, hint };
  });
}

export interface VerifySetupOptions extends StatePermissionOptions {
  /** Injectable home directory for global platform checks (tests never touch real `$HOME`). */
  homeDir?: string;
}

/**
 * Verify local configuration and server launch mapping without starting any process
 * (on win32, the state ACL check runs `%SystemRoot%\System32\icacls.exe` and `whoami.exe` read-only).
 */
export async function verifySetup(
  root: string,
  config: CatenextConfig,
  selected?: readonly PlatformId[],
  options: VerifySetupOptions = {},
): Promise<CheckLine[]> {
  const win32 = (options.platform ?? process.platform) === "win32";
  const platforms = selected ?? configuredPlatforms(config);
  const lines: CheckLine[] = [{ ok: true, label: `Config lokal valid: ${config.repo_name}` }];
  const state = stateFilePath(root, config);
  // Persona stub inventory must run before any live SQLite open (approval checks create -wal/-shm).
  const artifactLines = await inspectOnboardingArtifacts(root, config, platforms);
  const folderMapLine = await folderMapPersonaLine(root, config);
  try {
    const stat = await lstat(state);
    const regular = stat.isFile() && stat.nlink === 1;
    const modeOk = win32 || (stat.mode & 0o777) === 0o600;
    const hint = !regular
      ? "State harus file biasa, bukan symlink atau hardlink."
      : !modeOk
        ? `Izin file state harus 0600 (chmod 600 ${state}).`
        : undefined;
    lines.push({
      ok: hint === undefined,
      label: `File state lokal: ${state}`,
      hint,
    });
    if (regular && win32) lines.push(...win32AclLines(state, options));
    if (regular && modeOk) lines.push(...verifyApprovalState(state, config.project_id));
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    lines.push({ ok: true, label: `State belum dibuat: ${state}` });
  }
  const humanActors = APPROVAL_EVENTS.every((event) => TASK_EVENT_ACTOR[event] === "human");
  lines.push({
    ok: humanActors,
    label: "Batas aktor persetujuan: CLI manusia",
    hint: humanActors ? undefined : "approve_plan dan approve harus memakai aktor human.",
  });
  if (config.approval?.mode === "chat") {
    lines.push({
      id: "approval.chat_mode",
      ok: true,
      warn: true,
      label: "Mode persetujuan: chat (MCP elicitation)",
      hint: "Risiko residual: klien MCP/mode auto dapat melewati konfirmasi interaktif. Jalankan `catenext approval mode terminal` untuk kembali ke terminal.",
    });
  }
  lines.push(...(await inspectLocalSkills(root)));
  if (platforms.includes("windsurf"))
    lines.push({ ok: false, label: "Windsurf", hint: WINDSURF_UNSUPPORTED });
  for (const adapter of await selectedAdapters(root, platforms)) {
    let hint: string | undefined;
    let warnHint: string | undefined;
    let fixKey: CheckLine["fixKey"];
    let source: string | null = null;
    let parseFailed = false;
    try {
      source = await readRepoFile(root, adapter.path);
      const { count, entry, managed, compatible } = inspectMcp(source, adapter);
      if (!count) {
        hint = "Entri catenext belum ada. Jalankan `catenext init` atau `catenext sync`.";
        fixKey = "init";
      } else if (!managed || !entry)
        hint = "Nama catenext dipakai oleh entri yang tidak dikelola. Periksa secara manual.";
      else if (
        count !== 1 ||
        !compatible ||
        !entryMatchesRoot(entry, root, adapter) ||
        entryIsStale(entry)
      ) {
        hint = "Entri ganda, basi, atau tidak sesuai repo. Jalankan `catenext sync --fix`.";
        fixKey = "sync-fix";
      } else if (entryPlatform(entry) === null) {
        warnHint = MISSING_PLATFORM_HINT;
      }
    } catch (error) {
      if (!(error instanceof McpConfigError)) throw error;
      parseFailed = true;
      hint = error.message;
    }
    lines.push({
      ok: hint === undefined,
      ...(hint === undefined && warnHint ? { warn: true } : {}),
      label: `${adapter.label}: ${adapter.path}`,
      hint: hint ?? warnHint,
      fixKey,
    });

    if (!parseFailed) {
      for (const workerKey of adapterServerKeys(adapter).slice(1)) {
        let workerHint: string | undefined;
        let workerWarn: string | undefined;
        let workerFixKey: CheckLine["fixKey"];
        const worker = inspectMcp(source, adapter, workerKey);
        if (!worker.count) {
          workerHint = `Entri ${workerKey} belum ada. Jalankan \`catenext sync --fix\`.`;
          workerFixKey = "sync-fix";
        } else if (!worker.managed || !worker.entry) {
          workerHint = `Nama ${workerKey} dipakai oleh entri yang tidak dikelola. Periksa secara manual.`;
        } else if (
          worker.count !== 1 ||
          !worker.compatible ||
          !entryMatchesRoot(worker.entry, root, adapter) ||
          entryIsStale(worker.entry) ||
          (workerKey === MCP_SERVER_KEYS.worker && entryRole(worker.entry) !== "worker")
        ) {
          workerHint = `Entri ${workerKey} ganda, basi, atau tidak sesuai repo/role. Jalankan \`catenext sync --fix\`.`;
          workerFixKey = "sync-fix";
        } else if (entryPlatform(worker.entry) === null) {
          workerWarn = MISSING_PLATFORM_HINT;
        }
        lines.push({
          id:
            workerKey === MCP_SERVER_KEYS.worker ? "mcp.claude.worker" : `mcp.claude.${workerKey}`,
          ok: workerHint === undefined,
          ...(workerHint === undefined && workerWarn ? { warn: true } : {}),
          label: `${adapter.label} (${workerKey}): ${adapter.path}`,
          hint: workerHint ?? workerWarn,
          fixKey: workerFixKey,
        });
      }
    }
  }
  if (!platforms.length) lines.push({ ok: true, label: "Tidak ada platform MCP yang dipilih." });

  if (platforms.includes("claude-code")) {
    lines.push(...(await verifyClaudeSettings(root)));
  }

  if (platforms.includes("antigravity")) {
    lines.push(...(await verifyAntigravity(root, { homeDir: options.homeDir })));
  }

  lines.push(...artifactLines);
  if (folderMapLine) lines.push(folderMapLine);

  return lines;
}

/** Fail verify when `project_context.folder_map` names a persona that is not registered. */
export async function folderMapPersonaLine(
  root: string,
  config: CatenextConfig,
): Promise<CheckLine | undefined> {
  const folderMap = config.project_context?.folder_map ?? [];
  if (!folderMap.length) return undefined;
  const label = "Owner folder_map: persona terdaftar";
  const known = await readProjectPersonas(root, config);
  if (!known?.length)
    return {
      id: "config.folder_map",
      ok: true,
      warn: true,
      label,
      hint: "Persona belum terbaca (state belum dibuat/sibuk). Jalankan `catenext validate`.",
    };
  const unknown = findUnknownFolderOwners(folderMap, known);
  return unknown.length
    ? { id: "config.folder_map", ok: false, label, hint: formatUnknownFolderOwners(unknown, known) }
    : { id: "config.folder_map", ok: true, label };
}
