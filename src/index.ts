#!/usr/bin/env node
import { Command } from "commander";
import { registerApprovalModeCommand } from "./commands/approval-mode.js";
import { registerDetectCommand } from "./commands/detect.js";
import { registerEpicCommands } from "./commands/epic.js";
import { registerExplainCommand } from "./commands/explain.js";
import { registerInitCommand } from "./commands/init.js";
import { registerInspectCommands } from "./commands/inspect.js";
import { registerOpsCommands } from "./commands/ops.js";
import { registerPersonaCommands } from "./commands/persona.js";
import { registerProjectCommands } from "./commands/project.js";
import { registerPromptCommands } from "./commands/prompt.js";
import { registerReviewCommands } from "./commands/review.js";
import { registerRunCommand } from "./commands/run.js";
import { registerSkillCommands } from "./commands/skill.js";
import { registerStartCommand } from "./commands/start.js";
import {
  registerHandoffCommands,
  registerNextClaimCommands,
  registerTaskCommands,
} from "./commands/task.js";
import { registerUiCommand } from "./commands/ui.js";
import { registerUnlockCommand } from "./commands/unlock.js";
import { registerValidateCommand } from "./commands/validate.js";
import { registerWorktreeCommands } from "./commands/worktree.js";
import { findProjectRoot, readConfig, stateFilePath } from "./core/config.js";
import { checkpointDatabaseFile, setSchemaUpgradeNotice } from "./db/open.js";

/** Set by build.mjs from package.json; "0.0.0-dev" when run via tsc/tsx. */
const VERSION = process.env.CATENEXT_BUILD_VERSION || "0.0.0-dev";

// Once per process, on stderr so --json output stays clean.
let upgradeNoticeShown = false;
setSchemaUpgradeNotice((from, to) => {
  if (upgradeNoticeShown) return;
  upgradeNoticeShown = true;
  console.error(
    `! Catenext upgraded this project's database from schema ${from} to ${to}. Older Catenext versions cannot open it anymore; restore a \`catenext backup\` copy to go back.`,
  );
});

const program = new Command();

program
  .name("catenext")
  .description("Local task & context handoff for AI coding agents")
  .version(VERSION);

registerInitCommand(program);
registerStartCommand(program);
registerDetectCommand(program);
registerPromptCommands(program);
registerEpicCommands(program);
registerTaskCommands(program);
registerPersonaCommands(program);
registerInspectCommands(program);
registerUiCommand(program);
registerProjectCommands(program);
registerNextClaimCommands(program);
registerWorktreeCommands(program);
registerRunCommand(program);
registerHandoffCommands(program);
registerReviewCommands(program);
registerApprovalModeCommand(program);
registerUnlockCommand(program);
registerSkillCommands(program);
registerOpsCommands(program, VERSION);
registerValidateCommand(program);
registerExplainCommand(program);

const READ_ONLY_OR_DAEMON_TOP_COMMANDS = new Set([
  "detect",
  "doctor",
  "watch",
  "ui",
  "mcp",
  "config",
  "verify",
  "explain",
]);

program.hook("postAction", async (_thisCommand, actionCommand) => {
  if (
    (actionCommand.parent === program &&
      actionCommand.name() === "init" &&
      (actionCommand.opts().dryRun === true || Boolean(process.exitCode))) ||
    (actionCommand.parent?.parent === program &&
      actionCommand.parent.name() === "context" &&
      ["show", "verify"].includes(actionCommand.name())) ||
    (actionCommand.parent?.parent === program && actionCommand.parent.name() === "prompt")
  )
    return;
  if (
    actionCommand.parent === program &&
    READ_ONLY_OR_DAEMON_TOP_COMMANDS.has(actionCommand.name())
  ) {
    return;
  }
  try {
    const root = await findProjectRoot(undefined, { managedWorktree: true });
    if (!root) return;
    const config = await readConfig(root);
    checkpointDatabaseFile(stateFilePath(root, config), { onlyIfSidecarExists: true });
  } catch {
    /* ignore shutdown checkpoint errors; never fail CLI exit */
  }
});

await program.parseAsync();
