import { lstat } from "node:fs/promises";
import { type CatenextConfig, type PlatformId, TASK_EVENT_ACTOR } from "@catenext/shared";
import { configuredPlatforms, isMissingFile, stateFilePath } from "../core/config.js";
import { entryIsStale } from "../init/maintenance.js";
import {
  adapterServerKeys,
  entryMatchesRoot,
  entryRole,
  inspectMcp,
  MCP_SERVER_KEYS,
  McpConfigError,
  selectedAdapters,
  WINDSURF_UNSUPPORTED,
} from "../init/mcp-config.js";
import { readRepoFile } from "../init/repo-files.js";
import { verifyClaudeSettings } from "../platforms/claude-code/verify.js";
import { APPROVAL_EVENTS, verifyApprovalState } from "./approval-state.js";
import { inspectLocalSkills, inspectOnboardingArtifacts } from "./artifacts.js";
import type { CheckLine } from "./format.js";

export { inspectLocalSkills, inspectOnboardingArtifacts } from "./artifacts.js";
export { type CheckLine, formatChecks, formatNextFixTips, NEXT_FIX_TIPS } from "./format.js";

/** Verify local configuration and server launch mapping without starting any process. */
export async function verifySetup(
  root: string,
  config: CatenextConfig,
  selected?: readonly PlatformId[],
): Promise<CheckLine[]> {
  const platforms = selected ?? configuredPlatforms(config);
  const lines: CheckLine[] = [{ ok: true, label: `Config lokal valid: ${config.repo_name}` }];
  const state = stateFilePath(root, config);
  // Persona stub inventory must run before any live SQLite open (approval checks create -wal/-shm).
  const artifactLines = await inspectOnboardingArtifacts(root, config, platforms);
  try {
    const stat = await lstat(state);
    const regular = stat.isFile() && stat.nlink === 1;
    const modeOk = process.platform === "win32" || (stat.mode & 0o777) === 0o600;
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
  lines.push(...(await inspectLocalSkills(root)));
  if (platforms.includes("windsurf"))
    lines.push({ ok: false, label: "Windsurf", hint: WINDSURF_UNSUPPORTED });
  for (const adapter of await selectedAdapters(root, platforms)) {
    let hint: string | undefined;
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
      }
    } catch (error) {
      if (!(error instanceof McpConfigError)) throw error;
      parseFailed = true;
      hint = error.message;
    }
    lines.push({
      ok: hint === undefined,
      label: `${adapter.label}: ${adapter.path}`,
      hint,
      fixKey,
    });

    if (!parseFailed) {
      for (const workerKey of adapterServerKeys(adapter).slice(1)) {
        let workerHint: string | undefined;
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
        }
        lines.push({
          id:
            workerKey === MCP_SERVER_KEYS.worker ? "mcp.claude.worker" : `mcp.claude.${workerKey}`,
          ok: workerHint === undefined,
          label: `${adapter.label} (${workerKey}): ${adapter.path}`,
          hint: workerHint,
          fixKey: workerFixKey,
        });
      }
    }
  }
  if (!platforms.length) lines.push({ ok: true, label: "Tidak ada platform MCP yang dipilih." });

  if (platforms.includes("claude-code")) {
    lines.push(...(await verifyClaudeSettings(root)));
  }

  lines.push(...artifactLines);

  return lines;
}
