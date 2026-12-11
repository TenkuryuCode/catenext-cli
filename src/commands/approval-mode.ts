import { type ApprovalMode, ApprovalModeSchema } from "@catenext/shared";
import type { Command } from "commander";
import { parseDocument } from "yaml";
import {
  CONFIG_PATH,
  ConfigError,
  findProjectRoot,
  parseConfig,
  readConfig,
} from "../core/config.js";
import { LocalServiceError } from "../core/errors.js";
import { applyRepoEdits, readRepoFile } from "../init/repo-files.js";
import { type ApprovalTty, assertHumanTty, currentApprovalTty, friendly } from "./shared.js";

export interface ApprovalModeResult {
  mode: ApprovalMode;
  changed: boolean;
}

/**
 * View or update `approval.mode` in `.catenext/config.yaml`.
 * Changing the mode requires a clean human TTY (refuses agent hosts, non-TTY, and multiplexers).
 */
export async function runApprovalMode(opts: {
  root: string;
  mode?: string;
  tty?: ApprovalTty;
}): Promise<ApprovalModeResult> {
  if (opts.mode === undefined) {
    const config = await readConfig(opts.root);
    return {
      mode: config.approval?.mode ?? "terminal",
      changed: false,
    };
  }

  const parsedMode = ApprovalModeSchema.safeParse(opts.mode);
  if (!parsedMode.success) {
    throw new LocalServiceError(
      "invalid_input",
      `Invalid approval mode: "${opts.mode}". Use "terminal" or "chat".`,
    );
  }
  const targetMode = parsedMode.data;

  // Enforce human-terminal gate before mutating .catenext/config.yaml.
  assertHumanTty(opts.tty ?? currentApprovalTty());

  const before = await readRepoFile(opts.root, CONFIG_PATH);
  if (before === null) {
    throw new ConfigError("No .catenext/config.yaml found. Run `catenext init` at repo root.");
  }
  // Ensure existing config is valid and compatible before editing.
  parseConfig(before);

  const doc = parseDocument(before);
  const currentApproval = doc.get("approval", true) as { mode?: unknown } | undefined;
  const currentMode = currentApproval?.mode ?? "terminal";
  if (currentMode === targetMode && (targetMode !== "terminal" || !doc.has("approval"))) {
    return { mode: targetMode, changed: false };
  }

  if (doc.has("approval")) {
    doc.setIn(["approval", "mode"], targetMode);
  } else {
    doc.set("approval", { mode: targetMode });
  }

  const rawOut = doc.toString();
  const after = before.includes("\r\n") ? rawOut.replace(/\n/g, "\r\n") : rawOut;
  parseConfig(after);

  if (after !== before) {
    await applyRepoEdits(opts.root, [{ path: CONFIG_PATH, before, after }]);
  }
  return { mode: targetMode, changed: after !== before };
}

/** Register `catenext approval mode [terminal|chat]`. */
export function registerApprovalModeCommand(program: Command): void {
  const approval = program
    .command("approval")
    .description("Manage approval mode (terminal | chat)");

  approval
    .command("mode [mode]")
    .description("View or change approval mode (terminal | chat); changes require a human terminal")
    .option("--json", "Output JSON")
    .action((mode: string | undefined, opts: { json?: boolean }) =>
      friendly(async () => {
        const root = await findProjectRoot(undefined, { managedWorktree: true });
        if (!root) {
          throw new ConfigError(
            "No .catenext/config.yaml in this directory or parents. Run `catenext init` at repo root.",
          );
        }
        const res = await runApprovalMode({ root, mode });
        if (opts.json) {
          console.log(JSON.stringify(res));
          return;
        }
        if (mode === undefined) {
          console.log(`Current approval mode: ${res.mode}`);
        } else if (res.changed) {
          console.log(`Approval mode set to: ${res.mode}`);
        } else {
          console.log(`Approval mode is already ${res.mode}.`);
        }
      }),
    );
}
