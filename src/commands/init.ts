import type { Command } from "commander";
import { readConfig } from "../core/config.js";
import { claudeTrustReminder, isClaudeSettingsPath } from "../init/claude-settings.js";
import { summarize } from "../init/maintenance.js";
import { formatInitDryRunPreview, planInitDryRunPreview } from "../init/preview.js";
import { discoverSkillCatalog, formatSkillCatalogSummary } from "../skills/index.js";
import { checkBadge, createStyler, renderCatenextBanner } from "../ui/index.js";
import { formatNextFixTips, verifySetup } from "../verify/index.js";
import { defaultMcpCommand, friendly, PLATFORM_OPT, type PlatformOptions } from "./shared.js";

/** Register the `init` command. */
export function registerInitCommand(program: Command) {
  program
    .command("init")
    .description("Siapkan orkestrasi lokal dan pasang entri MCP untuk platform pilihan")
    .option(...PLATFORM_OPT)
    .option("--project <id>", "UUID proyek yang sudah ada (opsional; default: buat ID lokal baru)")
    .option("--project-name <name>", "Nama proyek untuk konteks/ringkasan lokal (opsional)")
    .option("--repo <name>", "repo_name untuk repo ini (default: nama folder)")
    .option("--mcp-command <cmd>", 'Perintah untuk menjalankan CLI ini, mis. "catenext"')
    .option("--no-agents-md", "Jangan tulis blok Catenext di AGENTS.md")
    .option(
      "--user-skills",
      "Sertakan penemuan read-only skill global pengguna untuk platform pilihan",
    )
    .option("--dry-run", "Tampilkan diff tanpa menulis ke disk")
    .option("-y, --yes", "Lewati interview TTY; pakai rekomendasi / flag")
    .addHelpText(
      "after",
      "\nUntuk layout monorepo atau state bersama lintas repo, atur layout dan state_file di .catenext/config.yaml. Path state_file relatif terhadap root repo. State default: .catenext/catenext.sqlite.",
    )
    .action(
      (
        opts: {
          project?: string;
          projectName?: string;
          repo?: string;
          mcpCommand?: string;
          agentsMd?: boolean;
          userSkills?: boolean;
          dryRun?: boolean;
          yes?: boolean;
        } & PlatformOptions,
      ) =>
        friendly(async () => {
          const root = process.cwd();
          const styler = createStyler();
          const version = program.version() || process.env.CATENEXT_BUILD_VERSION;
          console.log(
            renderCatenextBanner({
              version,
              subtitle: "Local AI Agent Orchestration",
              styler,
            }),
          );
          console.log("");

          const { runInitInterview } = await import("../init/interview.js");
          const answers = await runInitInterview(root, {
            yes: Boolean(opts.yes || opts.dryRun),
            platforms: opts.platform,
            styler,
          });
          const custom = opts.mcpCommand?.trim().split(/\s+/).filter(Boolean);
          const mcpCommand = custom?.[0]
            ? { command: custom[0], args: custom.slice(1) }
            : defaultMcpCommand();
          const platforms = opts.platform?.length ? opts.platform : answers.platforms;
          const { applyInit, planInit, renderDiff } = await import("../init/index.js");
          const changes = await planInit({
            root,
            projectId: opts.project,
            projectName: opts.projectName,
            repoName: opts.repo,
            platforms,
            mcpCommand,
            replaceMcpCommand: Boolean(custom?.[0]),
            agentsMd: opts.agentsMd,
          });

          if (changes.length === 0) {
            console.log(
              `${checkBadge(true, styler)} Tidak ada perubahan: Catenext sudah terpasang di repo ini.`,
            );
          } else if (opts.dryRun) {
            console.log(styler.bold("Dry-Run Diff"));
            console.log(renderDiff(changes));
            const preview = await planInitDryRunPreview({
              root,
              changes,
              platforms,
              personaSeed: answers.personaSeed,
              stack: answers.stack,
              includeUserGlobalSkills: Boolean(opts.userSkills),
            });
            for (const line of formatInitDryRunPreview(preview, styler)) console.log(line);
            if (changes.some((c) => isClaudeSettingsPath(c.path)))
              console.log(`\n${styler.yellow("!")} ${claudeTrustReminder(root)}`);
            console.log("");
            console.log(
              styler.dim(`(dry-run) ${changes.length} file akan berubah. Tidak ada yang ditulis.`),
            );
            return;
          } else {
            await applyInit(root, changes);
            console.log("");
            console.log(styler.bold("Configuration & Files"));
            for (const c of changes) {
              const tag =
                c.before === null ? styler.green("+ dibuat ") : styler.yellow("~ diubah ");
              console.log(`  ${tag} ${c.path}`);
            }
            if (changes.some((c) => isClaudeSettingsPath(c.path)))
              console.log(`  ${styler.yellow("!")} ${claudeTrustReminder(root)}`);
          }
          if (opts.dryRun) return;

          const { LocalService } = await import("../service/index.js");
          const config = await readConfig(root);
          const service = new LocalService(root, config);
          await service.ensureSeed({
            platforms,
            locale: answers.locale,
            personaSeed: answers.personaSeed,
            stack: answers.stack.length ? answers.stack : (config.stack ?? []),
          });
          const { planSubagents } = await import("../agents/subagents.js");
          const personas = (await service.callTool("list_personas", {})).personas;
          const sub = await planSubagents(root, personas, platforms, {
            stack: config.stack ?? [],
            repoName: config.repo_name,
            layout: config.layout,
          });
          const agentEdits = sub.edits;
          if (agentEdits.length) {
            const { applyFileEdits } = await import("../init/maintenance.js");
            await applyFileEdits(root, agentEdits);
            console.log("");
            console.log(styler.bold("Agent Stubs"));
            for (const line of summarize(agentEdits)) {
              console.log(`  ${checkBadge(true, styler)} ${line}`);
            }
          }

          const skillCatalog = await discoverSkillCatalog(root, {
            platforms,
            includeUserGlobal: Boolean(opts.userSkills),
          });
          const skillLines = formatSkillCatalogSummary(skillCatalog);
          if (skillLines.length > 0) {
            console.log("");
            console.log(styler.bold("Skills"));
            for (const line of skillLines) console.log(`  ${line}`);
          }

          console.log("");
          console.log(styler.bold("Verification"));
          const checks = await verifySetup(root, config, platforms);
          for (const check of checks) {
            const badge = checkBadge(check.ok, styler);
            const hint = check.hint && !check.ok ? `\n    ${styler.dim("→")} ${check.hint}` : "";
            console.log(`  ${badge} ${check.label}${hint}`);
          }
          const nextFixes = formatNextFixTips(checks);
          if (nextFixes) {
            console.log("");
            console.log(nextFixes);
          }

          console.log("");
          console.log(styler.bold("Next Steps"));
          console.log(
            `  1. Restart your MCP client so the ${styler.cyan('"catenext"')} server is loaded.`,
          );
          console.log(
            `  2. Run ${styler.cyan("catenext doctor")} to verify environment & MCP health.`,
          );
          console.log(
            `  3. Run ${styler.cyan("catenext brief")} to inspect project context & start orchestrating.`,
          );
          console.log(styler.dim("  (MCP server logs: stderr `catenext mcp`)"));
        }),
    );
}
