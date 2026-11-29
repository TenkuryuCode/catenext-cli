import { toPosixPath } from "../skills/native-io.js";

export type ApplyDecision = "apply" | "declined" | "needs-yes";

/**
 * Decide whether a planned setup change may be written.
 * `--yes` applies; a TTY is asked `[y/N]`; a non-TTY without `--yes` never writes.
 */
export async function decideApply(opts: {
  yes?: boolean;
  isTTY?: boolean;
  ask: () => Promise<boolean>;
}): Promise<ApplyDecision> {
  if (opts.yes) return "apply";
  if (!(opts.isTTY ?? Boolean(process.stdin.isTTY))) return "needs-yes";
  return (await opts.ask()) ? "apply" : "declined";
}

export interface EditSummary {
  path: string;
  action: "create" | "update" | "delete";
}

export function editActions(
  edits: readonly { path: string; before: string | null; after: string | null }[],
): EditSummary[] {
  // Report paths are repo-relative and always POSIX, so `--json` output is identical on Windows.
  return edits.map(({ path, before, after }) => ({
    path: toPosixPath(path),
    action: after === null ? "delete" : before === null ? "create" : "update",
  }));
}
