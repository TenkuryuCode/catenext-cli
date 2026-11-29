import type { configuredPlatforms } from "../core/config.js";
import { isCmdShim } from "../core/node-command.js";
import { entryIsStale } from "../init/maintenance.js";
import {
  adapterServerKeys,
  entryMatchesRoot,
  entryRole,
  inspectMcp,
  MCP_LAUNCHER_EXAMPLE,
  MCP_SERVER_KEYS,
  selectedAdapters,
  WINDSURF_UNSUPPORTED,
} from "../init/mcp-config.js";
import { readRepoFile } from "../init/repo-files.js";
import { type Finding, finding, type Status } from "./format.js";

export async function checkMcp(
  root: string,
  platforms: ReturnType<typeof configuredPlatforms>,
  hostPlatform: NodeJS.Platform = process.platform,
): Promise<Finding[]> {
  if (!platforms.length) return [finding("mcp.config", "skipped", "No MCP platforms configured.")];
  const checks: Finding[] = [];
  for (const platform of platforms) {
    const id = `mcp.${platform}`;
    if (platform === "windsurf") {
      checks.push(finding(id, "skipped", WINDSURF_UNSUPPORTED));
      continue;
    }
    try {
      for (const adapter of await selectedAdapters(root, [platform])) {
        const check = (status: Status, message: string) =>
          finding(id, status, message, adapter.path);
        try {
          const source = await readRepoFile(root, adapter.path);
          const { count, managed, entry, compatible } = inspectMcp(source, adapter);
          if (entry && isCmdShim(entry.command, hostPlatform))
            checks.push(
              check(
                "warning",
                `MCP command "${entry.command}" is a .cmd/.bat shim that MCP clients cannot launch without a shell; catenext left it untouched. Re-run init with an absolute launcher, e.g. ${MCP_LAUNCHER_EXAMPLE}`,
              ),
            );
          if (!count)
            checks.push(
              check("warning", "Catenext MCP entry missing. Review with catenext sync --dry-run."),
            );
          else if (!managed || !entry)
            checks.push(check("warning", "Unmanaged Catenext MCP entry. Review it manually."));
          else if (
            count !== 1 ||
            !compatible ||
            !entryMatchesRoot(entry, root, adapter) ||
            entryIsStale(entry)
          ) {
            checks.push(
              check(
                "warning",
                "Duplicate, incompatible, unscoped, or stale Catenext MCP entry. Review with catenext sync --fix --dry-run.",
              ),
            );
          } else checks.push(check("ok", "Managed Catenext MCP entry matches this project."));

          for (const workerKey of adapterServerKeys(adapter).slice(1)) {
            const workerId =
              workerKey === MCP_SERVER_KEYS.worker
                ? "mcp.claude.worker"
                : `mcp.claude.${workerKey}`;
            const workerCheck = (status: Status, message: string) =>
              finding(workerId, status, message, adapter.path);
            const worker = inspectMcp(source, adapter, workerKey);
            if (!worker.count) {
              checks.push(
                workerCheck(
                  "warning",
                  `Catenext worker MCP entry (${workerKey}) missing. Review with catenext sync --fix --dry-run.`,
                ),
              );
            } else if (!worker.managed || !worker.entry) {
              checks.push(
                workerCheck("warning", `Unmanaged ${workerKey} MCP entry. Review it manually.`),
              );
            } else if (
              worker.count !== 1 ||
              !worker.compatible ||
              !entryMatchesRoot(worker.entry, root, adapter) ||
              entryIsStale(worker.entry) ||
              (workerKey === MCP_SERVER_KEYS.worker && entryRole(worker.entry) !== "worker")
            ) {
              checks.push(
                workerCheck(
                  "warning",
                  `Duplicate, incompatible, wrong-role, or stale ${workerKey} MCP entry. Review with catenext sync --fix --dry-run.`,
                ),
              );
            } else {
              checks.push(
                workerCheck(
                  "ok",
                  `Managed ${workerKey} MCP entry matches this project and worker role.`,
                ),
              );
            }
          }
        } catch {
          // Do not echo input or parser errors: configs may contain credentials.
          checks.push(
            check("error", "Cannot read or parse workspace MCP config. Review it manually."),
          );
        }
      }
    } catch {
      checks.push(
        finding(
          id,
          "error",
          "Cannot locate workspace MCP config. Review access and file types manually.",
        ),
      );
    }
  }
  return checks;
}
